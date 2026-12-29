use crate::{
    Database, SessionProcesses,
    acp::{AcpProvider, start_acp_session_blocking},
    ensure_agent_provider_enabled,
    project_features::{
        MAX_TASK_DESCRIPTION, MAX_TASK_TITLE, ensure_project_exists, new_id,
        replace_task_attachment_paths, validate_task_mode, validate_task_model,
        validate_task_provider, validate_task_step_budget,
    },
    reset_task_after_start_failure, start_claude_code_session_blocking,
};
use chrono::{
    DateTime, Datelike, Duration as ChronoDuration, Local, LocalResult, NaiveDate, NaiveDateTime,
    NaiveTime, SecondsFormat, TimeZone, Timelike, Utc,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    sync::{Arc, Condvar, Mutex},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, State};

const MIN_INTERVAL_SECONDS: i64 = 60;
const MAX_INTERVAL_SECONDS: i64 = 365 * 24 * 60 * 60;
const MAX_PREVIEW_COUNT: u8 = 10;
const DEFAULT_PREVIEW_COUNT: u8 = 3;
const DEFAULT_RUN_HISTORY_LIMIT: u32 = 20;
const MAX_RUN_HISTORY_LIMIT: u32 = 200;
const SCHEDULER_MAX_SLEEP_SECS: u64 = 15;
const CRON_SEARCH_MAX_YEARS: i32 = 8;

fn default_true() -> bool {
    true
}

fn default_overlap_policy() -> String {
    "skip".to_owned()
}

fn default_misfire_policy() -> String {
    "skip".to_owned()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduledTask {
    pub(crate) id: String,
    pub(crate) project_id: String,
    pub(crate) project_name: String,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) provider: String,
    pub(crate) mode: String,
    pub(crate) model: String,
    pub(crate) step_budget: i64,
    pub(crate) auto_approve: bool,
    pub(crate) use_worktree: bool,
    pub(crate) enabled: bool,
    pub(crate) schedule_kind: String,
    pub(crate) schedule_expr: String,
    pub(crate) schedule_summary: String,
    pub(crate) timezone: String,
    pub(crate) overlap_policy: String,
    pub(crate) misfire_policy: String,
    pub(crate) next_run_at: Option<String>,
    pub(crate) last_run_at: Option<String>,
    pub(crate) last_status: Option<String>,
    pub(crate) last_error: String,
    pub(crate) created_at: String,
    pub(crate) updated_at: String,
    pub(crate) attachment_paths: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduledTaskInput {
    pub(crate) project_id: String,
    pub(crate) title: String,
    pub(crate) description: String,
    pub(crate) provider: String,
    pub(crate) mode: String,
    pub(crate) model: String,
    pub(crate) step_budget: i64,
    #[serde(default)]
    pub(crate) auto_approve: bool,
    #[serde(default)]
    pub(crate) use_worktree: bool,
    #[serde(default = "default_true")]
    pub(crate) enabled: bool,
    pub(crate) schedule_kind: String,
    pub(crate) schedule_expr: String,
    #[serde(default = "default_overlap_policy")]
    pub(crate) overlap_policy: String,
    #[serde(default = "default_misfire_policy")]
    pub(crate) misfire_policy: String,
    #[serde(default)]
    pub(crate) attachment_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScheduledTaskRun {
    pub(crate) id: String,
    pub(crate) scheduled_task_id: String,
    pub(crate) project_id: String,
    pub(crate) task_id: Option<String>,
    pub(crate) session_id: Option<String>,
    pub(crate) trigger_source: String,
    pub(crate) status: String,
    pub(crate) reason: String,
    pub(crate) scheduled_for: Option<String>,
    pub(crate) triggered_at: String,
    pub(crate) finished_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SchedulePreview {
    pub(crate) summary: String,
    pub(crate) timezone: String,
    pub(crate) next_runs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScheduledTasksUpdatedPayload {
    project_id: String,
    scheduled_task_id: Option<String>,
}

pub(crate) fn emit_scheduled_tasks_updated(
    app: &AppHandle,
    project_id: &str,
    scheduled_task_id: Option<&str>,
) {
    let _ = app.emit(
        "scheduled-tasks-updated",
        ScheduledTasksUpdatedPayload {
            project_id: project_id.to_owned(),
            scheduled_task_id: scheduled_task_id.map(str::to_owned),
        },
    );
}

#[derive(Default)]
struct SchedulerSignal {
    generation: u64,
    shutdown: bool,
}

#[derive(Clone, Default)]
pub(crate) struct SchedulerHandle {
    signal: Arc<(Mutex<SchedulerSignal>, Condvar)>,
}

impl SchedulerHandle {
    pub(crate) fn notify(&self) {
        let (lock, condvar) = &*self.signal;
        if let Ok(mut state) = lock.lock() {
            state.generation = state.generation.wrapping_add(1);
            condvar.notify_all();
        }
    }

    pub(crate) fn shutdown(&self) {
        let (lock, condvar) = &*self.signal;
        if let Ok(mut state) = lock.lock() {
            state.shutdown = true;
            condvar.notify_all();
        }
    }
}

pub(crate) fn initialize_schema(connection: &Connection) -> rusqlite::Result<()> {
    connection.execute_batch(
        "PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS scheduled_tasks (
           id TEXT PRIMARY KEY NOT NULL,
           project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
           title TEXT NOT NULL,
           description TEXT NOT NULL DEFAULT '',
           provider TEXT NOT NULL DEFAULT 'copilot',
           mode TEXT NOT NULL DEFAULT 'acceptEdits',
           model TEXT NOT NULL DEFAULT 'auto',
           step_budget INTEGER NOT NULL DEFAULT 30,
           auto_approve INTEGER NOT NULL DEFAULT 0,
           use_worktree INTEGER NOT NULL DEFAULT 0,
           enabled INTEGER NOT NULL DEFAULT 1,
           schedule_kind TEXT NOT NULL CHECK(schedule_kind IN ('once', 'interval', 'cron')),
           schedule_expr TEXT NOT NULL,
           timezone TEXT NOT NULL,
           overlap_policy TEXT NOT NULL DEFAULT 'skip' CHECK(overlap_policy IN ('skip', 'allow')),
           misfire_policy TEXT NOT NULL DEFAULT 'skip' CHECK(misfire_policy IN ('skip', 'run_once')),
           next_run_at TEXT,
           last_run_at TEXT,
           last_status TEXT,
           last_error TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
         );
         CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_project
           ON scheduled_tasks(project_id, updated_at DESC);
         CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due
           ON scheduled_tasks(enabled, next_run_at);
         CREATE TABLE IF NOT EXISTS scheduled_task_attachments (
           scheduled_task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
           position INTEGER NOT NULL,
           path TEXT NOT NULL,
           PRIMARY KEY(scheduled_task_id, position),
           UNIQUE(scheduled_task_id, path)
         );
         CREATE TABLE IF NOT EXISTS scheduled_task_runs (
           id TEXT PRIMARY KEY NOT NULL,
           scheduled_task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
           project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
           task_id TEXT,
           session_id TEXT,
           trigger_source TEXT NOT NULL CHECK(trigger_source IN ('schedule', 'manual')),
           status TEXT NOT NULL CHECK(status IN ('running', 'completed', 'failed', 'skipped')),
           reason TEXT NOT NULL DEFAULT '',
           scheduled_for TEXT,
           triggered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           finished_at TEXT
         );
         CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_schedule
           ON scheduled_task_runs(scheduled_task_id, triggered_at DESC);
         CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
           ON scheduled_task_runs(task_id);",
    )
}

pub(crate) fn pause_schedules_for_project(
    connection: &Connection,
    project_id: &str,
) -> Result<(), String> {
    connection
        .execute(
            "UPDATE scheduled_tasks
             SET enabled = 0, next_run_at = NULL, updated_at = CURRENT_TIMESTAMP
             WHERE project_id = ?1 AND enabled = 1",
            [project_id],
        )
        .map(|_| ())
        .map_err(|error| format!("Unable to pause project schedules: {error}"))
}

fn format_utc(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn local_timezone_label() -> String {
    let offset = Local::now().format("%:z").to_string();
    format!("Local (UTC{offset})")
}

fn parse_utc_rfc3339(value: &str) -> Result<DateTime<Utc>, String> {
    DateTime::parse_from_rfc3339(value.trim())
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|_| "Enter a valid date and time.".to_owned())
}

fn parse_once_expr(expr: &str) -> Result<DateTime<Utc>, String> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err("Choose a date and time for this one-time schedule.".to_owned());
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(dt.with_timezone(&Utc));
    }
    for fmt in ["%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return match Local.from_local_datetime(&naive) {
                LocalResult::Single(dt) => Ok(dt.with_timezone(&Utc)),
                LocalResult::Ambiguous(earliest, _) => Ok(earliest.with_timezone(&Utc)),
                LocalResult::None => Err(
                    "The chosen local time does not exist due to a daylight saving transition."
                        .to_owned(),
                ),
            };
        }
    }
    Err("Enter a valid date and time (ISO-8601 / RFC 3339).".to_owned())
}

fn parse_interval_expr(expr: &str) -> Result<i64, String> {
    let trimmed = expr.trim();
    let seconds = trimmed
        .parse::<i64>()
        .map_err(|_| "Interval must be a whole number of seconds.".to_owned())?;
    if seconds < MIN_INTERVAL_SECONDS {
        return Err(format!(
            "Interval must be at least {MIN_INTERVAL_SECONDS} seconds (1 minute)."
        ));
    }
    if seconds > MAX_INTERVAL_SECONDS {
        return Err("Interval cannot exceed 365 days.".to_owned());
    }
    Ok(seconds)
}

#[derive(Debug, Clone)]
struct CronField {
    values: Vec<u32>,
    is_wildcard: bool,
}

impl CronField {
    fn contains(&self, value: u32) -> bool {
        self.values.binary_search(&value).is_ok()
    }
}

#[derive(Debug, Clone)]
struct CronSchedule {
    minutes: CronField,
    hours: CronField,
    dom: CronField,
    months: CronField,
    dow: CronField,
}

fn parse_cron_atom(token: &str, min: u32, max: u32, names: &[(&str, u32)]) -> Result<u32, String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err("Cron field contains an empty value.".to_owned());
    }
    let upper = trimmed.to_ascii_uppercase();
    for (name, value) in names {
        if upper == *name {
            return Ok(*value);
        }
    }
    let number = trimmed
        .parse::<u32>()
        .map_err(|_| format!("Invalid cron value '{trimmed}'."))?;
    if number < min || number > max {
        return Err(format!(
            "Cron value '{trimmed}' is out of range ({min}-{max})."
        ));
    }
    Ok(number)
}

fn parse_cron_field(
    raw: &str,
    min: u32,
    max: u32,
    names: &[(&str, u32)],
    map_seven_to_zero: bool,
) -> Result<CronField, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Cron expression cannot have empty fields.".to_owned());
    }
    let is_wildcard = trimmed == "*";
    let mut values = Vec::new();
    for part in trimmed.split(',') {
        let part = part.trim();
        if part.is_empty() {
            return Err(format!("Invalid empty item in cron field '{raw}'."));
        }
        let (range_part, step) = if let Some((left, right)) = part.split_once('/') {
            let step = right
                .trim()
                .parse::<u32>()
                .map_err(|_| format!("Invalid cron step '{right}' in '{raw}'."))?;
            if step == 0 {
                return Err(format!("Cron step must be at least 1 in '{raw}'."));
            }
            (left.trim(), Some(step))
        } else {
            (part, None)
        };

        let (start, end) = if range_part == "*" {
            (min, max)
        } else if let Some((start_str, end_str)) = range_part.split_once('-') {
            let start = parse_cron_atom(start_str, min, max, names)?;
            let end = parse_cron_atom(end_str, min, max, names)?;
            if start > end {
                return Err(format!(
                    "Cron range '{range_part}' has start greater than end."
                ));
            }
            (start, end)
        } else {
            let value = parse_cron_atom(range_part, min, max, names)?;
            if step.is_some() {
                (value, max)
            } else {
                (value, value)
            }
        };

        let step = step.unwrap_or(1);
        let mut current = start;
        while current <= end {
            let normalized = if map_seven_to_zero && current == 7 {
                0
            } else {
                current
            };
            values.push(normalized);
            match current.checked_add(step) {
                Some(next) => current = next,
                None => break,
            }
        }
    }
    values.sort_unstable();
    values.dedup();
    if values.is_empty() {
        return Err(format!("Cron field '{raw}' matched no valid values."));
    }
    Ok(CronField {
        values,
        is_wildcard,
    })
}

const MONTH_NAMES: &[(&str, u32)] = &[
    ("JAN", 1),
    ("FEB", 2),
    ("MAR", 3),
    ("APR", 4),
    ("MAY", 5),
    ("JUN", 6),
    ("JUL", 7),
    ("AUG", 8),
    ("SEP", 9),
    ("OCT", 10),
    ("NOV", 11),
    ("DEC", 12),
];

const DOW_NAMES: &[(&str, u32)] = &[
    ("SUN", 0),
    ("MON", 1),
    ("TUE", 2),
    ("WED", 3),
    ("THU", 4),
    ("FRI", 5),
    ("SAT", 6),
];

fn parse_cron_expr(expr: &str) -> Result<CronSchedule, String> {
    let fields = expr.split_whitespace().collect::<Vec<_>>();
    if fields.len() != 5 {
        return Err(
            "Cron expression must have exactly 5 fields: minute hour day-of-month month day-of-week."
                .to_owned(),
        );
    }
    let minutes = parse_cron_field(fields[0], 0, 59, &[], false)?;
    let hours = parse_cron_field(fields[1], 0, 23, &[], false)?;
    let dom = parse_cron_field(fields[2], 1, 31, &[], false)?;
    let months = parse_cron_field(fields[3], 1, 12, MONTH_NAMES, false)?;
    let dow = parse_cron_field(fields[4], 0, 7, DOW_NAMES, true)?;
    Ok(CronSchedule {
        minutes,
        hours,
        dom,
        months,
        dow,
    })
}

impl CronSchedule {
    fn day_matches(&self, date: NaiveDate) -> bool {
        let dom_match = self.dom.contains(date.day());
        let dow_num = date.weekday().num_days_from_sunday();
        let dow_match = self.dow.contains(dow_num);
        match (self.dom.is_wildcard, self.dow.is_wildcard) {
            (true, true) => true,
            (false, true) => dom_match,
            (true, false) => dow_match,
            (false, false) => dom_match || dow_match,
        }
    }

    fn next_after_in_tz<Tz: TimeZone>(&self, after_utc: DateTime<Utc>, tz: &Tz) -> Result<DateTime<Utc>, String> {
        let after_local = after_utc.with_timezone(tz);
        let max_year = after_local.year() + CRON_SEARCH_MAX_YEARS;

        // Start from the next whole minute in local time.
        let base_naive = after_local
            .naive_local()
            .with_second(0)
            .and_then(|dt| dt.with_nanosecond(0))
            .unwrap_or_else(|| after_local.naive_local())
            + ChronoDuration::minutes(1);

        let mut year = base_naive.year();
        let mut month = base_naive.month();
        let mut day = base_naive.day();
        let mut hour = base_naive.hour();
        let mut minute = base_naive.minute();

        while year <= max_year {
            if !self.months.contains(month) {
                if let Some(&next_month) = self.months.values.iter().find(|&&m| m > month) {
                    month = next_month;
                } else {
                    year += 1;
                    month = self.months.values[0];
                }
                day = 1;
                hour = 0;
                minute = 0;
                continue;
            }

            let Some(date) = NaiveDate::from_ymd_opt(year, month, day) else {
                // Past end of month; jump to next month.
                if month == 12 {
                    year += 1;
                    month = 1;
                } else {
                    month += 1;
                }
                day = 1;
                hour = 0;
                minute = 0;
                continue;
            };

            if !self.day_matches(date) {
                if let Some(next_date) = date.succ_opt() {
                    year = next_date.year();
                    month = next_date.month();
                    day = next_date.day();
                    hour = 0;
                    minute = 0;
                    continue;
                } else {
                    break;
                }
            }

            if !self.hours.contains(hour) {
                if let Some(&next_hour) = self.hours.values.iter().find(|&&h| h > hour) {
                    hour = next_hour;
                    minute = 0;
                } else if let Some(next_date) = date.succ_opt() {
                    year = next_date.year();
                    month = next_date.month();
                    day = next_date.day();
                    hour = 0;
                    minute = 0;
                } else {
                    break;
                }
                continue;
            }

            if !self.minutes.contains(minute) {
                if let Some(&next_min) = self.minutes.values.iter().find(|&&m| m > minute) {
                    minute = next_min;
                } else if hour < 23 {
                    hour += 1;
                    minute = 0;
                } else if let Some(next_date) = date.succ_opt() {
                    year = next_date.year();
                    month = next_date.month();
                    day = next_date.day();
                    hour = 0;
                    minute = 0;
                } else {
                    break;
                }
                continue;
            }

            if let Some(time) = NaiveTime::from_hms_opt(hour, minute, 0) {
                let candidate_naive = NaiveDateTime::new(date, time);
                let resolved_utc = match tz.from_local_datetime(&candidate_naive) {
                    LocalResult::Single(dt) => {
                        let utc = dt.with_timezone(&Utc);
                        (utc > after_utc).then_some(utc)
                    }
                    LocalResult::Ambiguous(earliest, latest) => {
                        let e_utc = earliest.with_timezone(&Utc);
                        let l_utc = latest.with_timezone(&Utc);
                        if e_utc > after_utc {
                            Some(e_utc)
                        } else if l_utc > after_utc {
                            Some(l_utc)
                        } else {
                            None
                        }
                    }
                    LocalResult::None => None,
                };
                if let Some(utc) = resolved_utc {
                    return Ok(utc);
                }
            }

            // Advance by 1 minute (handles non-existent DST local times or already-passed ambiguous slots).
            let next_naive = NaiveDateTime::new(
                date,
                NaiveTime::from_hms_opt(hour, minute, 0).unwrap_or_default(),
            ) + ChronoDuration::minutes(1);
            year = next_naive.year();
            month = next_naive.month();
            day = next_naive.day();
            hour = next_naive.hour();
            minute = next_naive.minute();
        }

        Err("No matching execution date found for this cron expression.".to_owned())
    }
}

pub(crate) fn summarize_schedule(schedule_kind: &str, schedule_expr: &str) -> String {
    match schedule_kind {
        "once" => {
            if let Ok(dt) = parse_once_expr(schedule_expr) {
                let local = dt.with_timezone(&Local);
                format!("Once on {}", local.format("%Y-%m-%d %H:%M"))
            } else {
                format!("Once ({schedule_expr})")
            }
        }
        "interval" => {
            if let Ok(seconds) = parse_interval_expr(schedule_expr) {
                if seconds % 86_400 == 0 {
                    let days = seconds / 86_400;
                    if days == 1 {
                        "Every day".to_owned()
                    } else {
                        format!("Every {days} days")
                    }
                } else if seconds % 3_600 == 0 {
                    let hours = seconds / 3_600;
                    if hours == 1 {
                        "Every hour".to_owned()
                    } else {
                        format!("Every {hours} hours")
                    }
                } else if seconds % 60 == 0 {
                    let minutes = seconds / 60;
                    if minutes == 1 {
                        "Every minute".to_owned()
                    } else {
                        format!("Every {minutes} minutes")
                    }
                } else {
                    format!("Every {seconds} seconds")
                }
            } else {
                format!("Interval ({schedule_expr})")
            }
        }
        "cron" => {
            let fields = schedule_expr.split_whitespace().collect::<Vec<_>>();
            if fields.len() == 5 {
                let (min, hour, dom, month, dow) =
                    (fields[0], fields[1], fields[2], fields[3], fields[4]);
                if dom == "*" && month == "*" {
                    if let Some(step) = min.strip_prefix("*/") {
                        if hour == "*" && dow == "*" {
                            if let Ok(n) = step.parse::<u32>() {
                                return if n == 1 {
                                    "Every minute".to_owned()
                                } else {
                                    format!("Every {n} minutes")
                                };
                            }
                        }
                    }
                    if let (Ok(m), true) = (min.parse::<u32>(), hour == "*" && dow == "*") {
                        return format!("Every hour at :{m:02}");
                    }
                    if let (Ok(m), Ok(h)) = (min.parse::<u32>(), hour.parse::<u32>()) {
                        let time_str = format!("{h:02}:{m:02}");
                        return match dow {
                            "*" => format!("Every day at {time_str}"),
                            "1-5" | "MON-FRI" | "mon-fri" => {
                                format!("Every weekday at {time_str}")
                            }
                            "0,6" | "6,0" | "SAT,SUN" | "SUN,SAT" => {
                                format!("Every weekend at {time_str}")
                            }
                            "0" | "7" | "SUN" | "sun" => format!("Every Sunday at {time_str}"),
                            "1" | "MON" | "mon" => format!("Every Monday at {time_str}"),
                            "2" | "TUE" | "tue" => format!("Every Tuesday at {time_str}"),
                            "3" | "WED" | "wed" => format!("Every Wednesday at {time_str}"),
                            "4" | "THU" | "thu" => format!("Every Thursday at {time_str}"),
                            "5" | "FRI" | "fri" => format!("Every Friday at {time_str}"),
                            "6" | "SAT" | "sat" => format!("Every Saturday at {time_str}"),
                            _ => format!("Cron: {}", schedule_expr.trim()),
                        };
                    }
                }
            }
            format!("Cron: {}", schedule_expr.trim())
        }
        _ => schedule_expr.trim().to_owned(),
    }
}

fn validate_schedule_kind(kind: &str) -> Result<&str, String> {
    match kind {
        "once" | "interval" | "cron" => Ok(kind),
        _ => Err("Schedule type must be once, interval, or cron.".to_owned()),
    }
}

fn validate_overlap_policy(policy: &str) -> Result<&str, String> {
    match policy {
        "skip" | "allow" => Ok(policy),
        _ => Err("Overlap policy must be skip or allow.".to_owned()),
    }
}

fn validate_misfire_policy(policy: &str) -> Result<&str, String> {
    match policy {
        "skip" | "run_once" => Ok(policy),
        _ => Err("Misfire policy must be skip or run_once.".to_owned()),
    }
}

fn normalize_and_compute_next_run(
    schedule_kind: &str,
    schedule_expr: &str,
    require_future_once: bool,
    now_utc: DateTime<Utc>,
) -> Result<(String, Option<DateTime<Utc>>), String> {
    match validate_schedule_kind(schedule_kind)? {
        "once" => {
            let target = parse_once_expr(schedule_expr)?;
            let normalized = format_utc(target);
            if require_future_once && target <= now_utc {
                return Err("One-time schedule must be set to a future date and time.".to_owned());
            }
            let next = if target > now_utc { Some(target) } else { None };
            Ok((normalized, next))
        }
        "interval" => {
            let seconds = parse_interval_expr(schedule_expr)?;
            let next = now_utc + ChronoDuration::seconds(seconds);
            Ok((seconds.to_string(), Some(next)))
        }
        "cron" => {
            let trimmed = schedule_expr
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            let parsed = parse_cron_expr(&trimmed)?;
            let next = parsed.next_after_in_tz(now_utc, &Local)?;
            Ok((trimmed, Some(next)))
        }
        _ => unreachable!(),
    }
}

fn compute_preview_runs(
    schedule_kind: &str,
    schedule_expr: &str,
    count: u8,
    now_utc: DateTime<Utc>,
) -> Result<SchedulePreview, String> {
    let count = count.clamp(1, MAX_PREVIEW_COUNT);
    let kind = validate_schedule_kind(schedule_kind)?;
    let (normalized, first) = normalize_and_compute_next_run(kind, schedule_expr, true, now_utc)?;
    let mut runs = Vec::new();
    match kind {
        "once" => {
            if let Some(dt) = first {
                runs.push(format_utc(dt));
            }
        }
        "interval" => {
            let seconds = parse_interval_expr(&normalized)?;
            let mut cursor = now_utc;
            for _ in 0..count {
                cursor += ChronoDuration::seconds(seconds);
                runs.push(format_utc(cursor));
            }
        }
        "cron" => {
            let parsed = parse_cron_expr(&normalized)?;
            let mut cursor = now_utc;
            for _ in 0..count {
                let next = parsed.next_after_in_tz(cursor, &Local)?;
                runs.push(format_utc(next));
                cursor = next;
            }
        }
        _ => unreachable!(),
    }
    Ok(SchedulePreview {
        summary: summarize_schedule(kind, &normalized),
        timezone: local_timezone_label(),
        next_runs: runs,
    })
}

fn scheduled_task_attachment_paths(
    connection: &Connection,
    scheduled_task_id: &str,
) -> rusqlite::Result<Vec<String>> {
    let mut statement = connection.prepare(
        "SELECT path FROM scheduled_task_attachments
         WHERE scheduled_task_id = ?1
         ORDER BY position",
    )?;
    statement
        .query_map([scheduled_task_id], |row| row.get(0))?
        .collect()
}

fn replace_scheduled_task_attachment_paths(
    connection: &Connection,
    scheduled_task_id: &str,
    paths: &[String],
) -> rusqlite::Result<()> {
    connection.execute(
        "DELETE FROM scheduled_task_attachments WHERE scheduled_task_id = ?1",
        [scheduled_task_id],
    )?;
    let mut seen = HashSet::new();
    for (position, path) in paths
        .iter()
        .filter(|path| seen.insert(path.as_str()))
        .enumerate()
    {
        connection.execute(
            "INSERT INTO scheduled_task_attachments (scheduled_task_id, position, path)
             VALUES (?1, ?2, ?3)",
            params![scheduled_task_id, position as i64, path],
        )?;
    }
    Ok(())
}

fn scheduled_task_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduledTask> {
    let schedule_kind: String = row.get(12)?;
    let schedule_expr: String = row.get(13)?;
    let schedule_summary = summarize_schedule(&schedule_kind, &schedule_expr);
    Ok(ScheduledTask {
        id: row.get(0)?,
        project_id: row.get(1)?,
        project_name: row.get(2)?,
        title: row.get(3)?,
        description: row.get(4)?,
        provider: row.get(5)?,
        mode: row.get(6)?,
        model: row.get(7)?,
        step_budget: row.get(8)?,
        auto_approve: row.get::<_, i64>(9)? != 0,
        use_worktree: row.get::<_, i64>(10)? != 0,
        enabled: row.get::<_, i64>(11)? != 0,
        schedule_kind,
        schedule_expr,
        schedule_summary,
        timezone: row.get(14)?,
        overlap_policy: row.get(15)?,
        misfire_policy: row.get(16)?,
        next_run_at: row.get(17)?,
        last_run_at: row.get(18)?,
        last_status: row.get(19)?,
        last_error: row.get(20)?,
        created_at: row.get(21)?,
        updated_at: row.get(22)?,
        attachment_paths: Vec::new(),
    })
}

fn scheduled_task_run_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ScheduledTaskRun> {
    Ok(ScheduledTaskRun {
        id: row.get(0)?,
        scheduled_task_id: row.get(1)?,
        project_id: row.get(2)?,
        task_id: row.get(3)?,
        session_id: row.get(4)?,
        trigger_source: row.get(5)?,
        status: row.get(6)?,
        reason: row.get(7)?,
        scheduled_for: row.get(8)?,
        triggered_at: row.get(9)?,
        finished_at: row.get(10)?,
    })
}

fn read_scheduled_task_by_id(
    connection: &Connection,
    id: &str,
) -> Result<ScheduledTask, String> {
    let mut task = connection
        .query_row(
            "SELECT s.id, s.project_id, p.name, s.title, s.description, s.provider, s.mode,
                    s.model, s.step_budget, s.auto_approve, s.use_worktree, s.enabled,
                    s.schedule_kind, s.schedule_expr, s.timezone, s.overlap_policy,
                    s.misfire_policy, s.next_run_at, s.last_run_at, s.last_status,
                    s.last_error, s.created_at, s.updated_at
             FROM scheduled_tasks s
             JOIN projects p ON p.id = s.project_id
             WHERE s.id = ?1",
            [id],
            scheduled_task_from_row,
        )
        .optional()
        .map_err(|error| format!("Unable to read scheduled task: {error}"))?
        .ok_or_else(|| "The scheduled task was not found.".to_owned())?;
    task.attachment_paths = scheduled_task_attachment_paths(connection, &task.id)
        .map_err(|error| format!("Unable to read scheduled task attachments: {error}"))?;
    Ok(task)
}

pub(crate) fn list_scheduled_tasks_from_connection(
    connection: &Connection,
    project_id: Option<&str>,
) -> Result<Vec<ScheduledTask>, String> {
    if let Some(pid) = project_id {
        ensure_project_exists(connection, pid)?;
    }
    let mut statement = connection
        .prepare(
            "SELECT s.id, s.project_id, p.name, s.title, s.description, s.provider, s.mode,
                    s.model, s.step_budget, s.auto_approve, s.use_worktree, s.enabled,
                    s.schedule_kind, s.schedule_expr, s.timezone, s.overlap_policy,
                    s.misfire_policy, s.next_run_at, s.last_run_at, s.last_status,
                    s.last_error, s.created_at, s.updated_at
             FROM scheduled_tasks s
             JOIN projects p ON p.id = s.project_id
             WHERE p.connected = 1 AND (?1 IS NULL OR s.project_id = ?1)
             ORDER BY s.enabled DESC,
                      CASE WHEN s.next_run_at IS NULL THEN 1 ELSE 0 END ASC,
                      s.next_run_at ASC,
                      s.updated_at DESC",
        )
        .map_err(|error| format!("Unable to read scheduled tasks: {error}"))?;
    let mut items = statement
        .query_map([project_id], scheduled_task_from_row)
        .map_err(|error| format!("Unable to read scheduled tasks: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Unable to decode scheduled tasks: {error}"))?;
    drop(statement);
    for item in &mut items {
        item.attachment_paths = scheduled_task_attachment_paths(connection, &item.id)
            .map_err(|error| format!("Unable to read scheduled task attachments: {error}"))?;
    }
    Ok(items)
}

fn validate_scheduled_task_fields(input: &ScheduledTaskInput) -> Result<(&str, &str, &str, &str, &str, &str), String> {
    let title = input.title.trim();
    if title.is_empty() || title.chars().count() > MAX_TASK_TITLE {
        return Err(format!(
            "Schedule title must be between 1 and {MAX_TASK_TITLE} characters."
        ));
    }
    let description = input.description.trim();
    if description.is_empty() || description.chars().count() > MAX_TASK_DESCRIPTION {
        return Err(format!(
            "Schedule prompt must be between 1 and {MAX_TASK_DESCRIPTION} characters."
        ));
    }
    let provider = validate_task_provider(&input.provider)?;
    let mode = validate_task_mode(&input.mode)?;
    let model = validate_task_model(&input.model)?;
    validate_task_step_budget(input.step_budget)?;
    let overlap_policy = validate_overlap_policy(&input.overlap_policy)?;
    let misfire_policy = validate_misfire_policy(&input.misfire_policy)?;
    let _ = validate_schedule_kind(&input.schedule_kind)?;
    Ok((title, description, provider, mode, model, overlap_policy))
        .map(|(t, d, p, m, mo, _)| (t, d, p, m, mo, overlap_policy))
        .and_then(|res| {
            let _ = misfire_policy;
            Ok(res)
        })
}

fn create_scheduled_task_in_connection(
    connection: &mut Connection,
    input: &ScheduledTaskInput,
    now_utc: DateTime<Utc>,
) -> Result<ScheduledTask, String> {
    let (title, description, provider, mode, model, overlap_policy) =
        validate_scheduled_task_fields(input)?;
    let misfire_policy = validate_misfire_policy(&input.misfire_policy)?;
    let schedule_kind = validate_schedule_kind(&input.schedule_kind)?;
    let (normalized_expr, computed_next) =
        normalize_and_compute_next_run(schedule_kind, &input.schedule_expr, input.enabled, now_utc)?;
    let next_run_at = if input.enabled {
        computed_next.map(format_utc)
    } else {
        None
    };

    ensure_project_exists(connection, &input.project_id)?;
    let connected: i64 = connection
        .query_row(
            "SELECT connected FROM projects WHERE id = ?1",
            [&input.project_id],
            |row| row.get(0),
        )
        .map_err(|error| format!("Unable to verify project connection: {error}"))?;
    if connected == 0 {
        return Err("The selected project is disconnected.".to_owned());
    }

    let id = new_id("sched");
    let timezone = local_timezone_label();
    let now_str = format_utc(now_utc);
    let transaction = connection
        .transaction()
        .map_err(|error| format!("Unable to start scheduled task transaction: {error}"))?;
    transaction
        .execute(
            "INSERT INTO scheduled_tasks (
               id, project_id, title, description, provider, mode, model, step_budget,
               auto_approve, use_worktree, enabled, schedule_kind, schedule_expr,
               timezone, overlap_policy, misfire_policy, next_run_at,
               created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18)",
            params![
                id,
                input.project_id,
                title,
                description,
                provider,
                mode,
                model,
                input.step_budget,
                input.auto_approve,
                input.use_worktree,
                input.enabled,
                schedule_kind,
                normalized_expr,
                timezone,
                overlap_policy,
                misfire_policy,
                next_run_at,
                now_str
            ],
        )
        .map_err(|error| format!("Unable to create scheduled task: {error}"))?;
    replace_scheduled_task_attachment_paths(&transaction, &id, &input.attachment_paths)
        .map_err(|error| format!("Unable to save scheduled task attachments: {error}"))?;
    transaction
        .commit()
        .map_err(|error| format!("Unable to save scheduled task: {error}"))?;
    read_scheduled_task_by_id(connection, &id)
}

fn update_scheduled_task_in_connection(
    connection: &mut Connection,
    id: &str,
    input: &ScheduledTaskInput,
    now_utc: DateTime<Utc>,
) -> Result<ScheduledTask, String> {
    let (title, description, provider, mode, model, overlap_policy) =
        validate_scheduled_task_fields(input)?;
    let misfire_policy = validate_misfire_policy(&input.misfire_policy)?;
    let schedule_kind = validate_schedule_kind(&input.schedule_kind)?;
    let (normalized_expr, computed_next) =
        normalize_and_compute_next_run(schedule_kind, &input.schedule_expr, input.enabled, now_utc)?;
    let next_run_at = if input.enabled {
        computed_next.map(format_utc)
    } else {
        None
    };

    let timezone = local_timezone_label();
    let now_str = format_utc(now_utc);
    let transaction = connection
        .transaction()
        .map_err(|error| format!("Unable to start scheduled task update transaction: {error}"))?;
    let changed = transaction
        .execute(
            "UPDATE scheduled_tasks
             SET title = ?1, description = ?2, provider = ?3, mode = ?4, model = ?5,
                 step_budget = ?6, auto_approve = ?7, use_worktree = ?8, enabled = ?9,
                 schedule_kind = ?10, schedule_expr = ?11, timezone = ?12,
                 overlap_policy = ?13, misfire_policy = ?14, next_run_at = ?15,
                 updated_at = ?16
             WHERE id = ?17",
            params![
                title,
                description,
                provider,
                mode,
                model,
                input.step_budget,
                input.auto_approve,
                input.use_worktree,
                input.enabled,
                schedule_kind,
                normalized_expr,
                timezone,
                overlap_policy,
                misfire_policy,
                next_run_at,
                now_str,
                id
            ],
        )
        .map_err(|error| format!("Unable to update scheduled task: {error}"))?;
    if changed == 0 {
        return Err("The scheduled task was not found.".to_owned());
    }
    replace_scheduled_task_attachment_paths(&transaction, id, &input.attachment_paths)
        .map_err(|error| format!("Unable to save scheduled task attachments: {error}"))?;
    transaction
        .commit()
        .map_err(|error| format!("Unable to save scheduled task update: {error}"))?;
    read_scheduled_task_by_id(connection, id)
}

fn set_scheduled_task_enabled_in_connection(
    connection: &Connection,
    id: &str,
    enabled: bool,
    now_utc: DateTime<Utc>,
) -> Result<ScheduledTask, String> {
    let existing = read_scheduled_task_by_id(connection, id)?;
    let next_run_at = if enabled {
        let (_, computed_next) = normalize_and_compute_next_run(
            &existing.schedule_kind,
            &existing.schedule_expr,
            true,
            now_utc,
        )?;
        computed_next.map(format_utc)
    } else {
        None
    };
    let now_str = format_utc(now_utc);
    let timezone = local_timezone_label();
    connection
        .execute(
            "UPDATE scheduled_tasks
             SET enabled = ?1, next_run_at = ?2, timezone = ?3, updated_at = ?4
             WHERE id = ?5",
            params![enabled, next_run_at, timezone, now_str, id],
        )
        .map_err(|error| format!("Unable to update scheduled task state: {error}"))?;
    read_scheduled_task_by_id(connection, id)
}

fn delete_scheduled_task_in_connection(
    connection: &mut Connection,
    id: &str,
) -> Result<String, String> {
    let existing = read_scheduled_task_by_id(connection, id)?;
    let transaction = connection
        .transaction()
        .map_err(|error| format!("Unable to start delete scheduled task transaction: {error}"))?;
    transaction
        .execute(
            "UPDATE project_tasks SET scheduled_task_id = NULL WHERE scheduled_task_id = ?1",
            [id],
        )
        .map_err(|error| format!("Unable to detach tasks from schedule: {error}"))?;
    let changed = transaction
        .execute("DELETE FROM scheduled_tasks WHERE id = ?1", [id])
        .map_err(|error| format!("Unable to delete scheduled task: {error}"))?;
    if changed == 0 {
        return Err("The scheduled task was not found.".to_owned());
    }
    transaction
        .commit()
        .map_err(|error| format!("Unable to commit schedule deletion: {error}"))?;
    Ok(existing.project_id)
}

fn list_scheduled_task_runs_in_connection(
    connection: &Connection,
    scheduled_task_id: &str,
    limit: u32,
) -> Result<Vec<ScheduledTaskRun>, String> {
    let exists = connection
        .query_row(
            "SELECT 1 FROM scheduled_tasks WHERE id = ?1",
            [scheduled_task_id],
            |_| Ok(()),
        )
        .optional()
        .map_err(|error| format!("Unable to verify scheduled task: {error}"))?
        .is_some();
    if !exists {
        return Err("The scheduled task was not found.".to_owned());
    }
    let limit = limit.clamp(1, MAX_RUN_HISTORY_LIMIT);
    let mut statement = connection
        .prepare(
            "SELECT id, scheduled_task_id, project_id, task_id, session_id,
                    trigger_source, status, reason, scheduled_for, triggered_at, finished_at
             FROM scheduled_task_runs
             WHERE scheduled_task_id = ?1
             ORDER BY triggered_at DESC, rowid DESC
             LIMIT ?2",
        )
        .map_err(|error| format!("Unable to read scheduled task runs: {error}"))?;
    statement
        .query_map(params![scheduled_task_id, limit], scheduled_task_run_from_row)
        .map_err(|error| format!("Unable to read scheduled task runs: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Unable to decode scheduled task runs: {error}"))
}

#[derive(Debug)]
struct ClaimedScheduledRun {
    run: ScheduledTaskRun,
    project_id: String,
    scheduled_task_id: String,
    task_id: String,
    title: String,
    description: String,
    provider: String,
}

#[derive(Debug)]
enum ClaimOutcome {
    NotDue,
    RecordedWithoutLaunch(ScheduledTaskRun),
    ReadyToLaunch(ClaimedScheduledRun),
}

fn compute_advancement_after_trigger(
    schedule_kind: &str,
    schedule_expr: &str,
    now_utc: DateTime<Utc>,
) -> (bool, Option<String>) {
    match schedule_kind {
        "once" => (false, None),
        "interval" | "cron" => {
            match normalize_and_compute_next_run(schedule_kind, schedule_expr, false, now_utc) {
                Ok((_, Some(next))) => (true, Some(format_utc(next))),
                _ => (false, None),
            }
        }
        _ => (false, None),
    }
}

fn claim_schedule_trigger(
    connection: &mut Connection,
    scheduled_task_id: &str,
    trigger_source: &str,
    expected_scheduled_for: Option<&str>,
    now_utc: DateTime<Utc>,
) -> Result<ClaimOutcome, String> {
    let now_str = format_utc(now_utc);
    let transaction = connection
        .transaction()
        .map_err(|error| format!("Unable to start schedule trigger transaction: {error}"))?;

    let row = transaction
        .query_row(
            "SELECT s.project_id, p.connected, s.title, s.description, s.provider, s.mode,
                    s.model, s.step_budget, s.auto_approve, s.use_worktree, s.enabled,
                    s.schedule_kind, s.schedule_expr, s.overlap_policy, s.next_run_at
             FROM scheduled_tasks s
             LEFT JOIN projects p ON p.id = s.project_id
             WHERE s.id = ?1",
            [scheduled_task_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<i64>>(1)?.unwrap_or(0) != 0,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, i64>(8)? != 0,
                    row.get::<_, i64>(9)? != 0,
                    row.get::<_, i64>(10)? != 0,
                    row.get::<_, String>(11)?,
                    row.get::<_, String>(12)?,
                    row.get::<_, String>(13)?,
                    row.get::<_, Option<String>>(14)?,
                ))
            },
        )
        .optional()
        .map_err(|error| format!("Unable to read scheduled task for trigger: {error}"))?;

    let Some((
        project_id,
        project_connected,
        title,
        description,
        provider,
        mode,
        model,
        step_budget,
        auto_approve,
        use_worktree,
        enabled,
        schedule_kind,
        schedule_expr,
        overlap_policy,
        current_next_run_at,
    )) = row
    else {
        return if trigger_source == "manual" {
            Err("The scheduled task was not found.".to_owned())
        } else {
            Ok(ClaimOutcome::NotDue)
        };
    };

    let (next_enabled, next_run_at, scheduled_for) = if trigger_source == "schedule" {
        if !enabled {
            return Ok(ClaimOutcome::NotDue);
        }
        let Some(due_at) = current_next_run_at.as_deref() else {
            return Ok(ClaimOutcome::NotDue);
        };
        if let Some(expected) = expected_scheduled_for {
            if due_at != expected {
                return Ok(ClaimOutcome::NotDue);
            }
        }
        if due_at > now_str.as_str() {
            return Ok(ClaimOutcome::NotDue);
        }
        let (adv_enabled, adv_next) =
            compute_advancement_after_trigger(&schedule_kind, &schedule_expr, now_utc);
        (adv_enabled, adv_next, Some(due_at.to_owned()))
    } else {
        (enabled, current_next_run_at.clone(), None)
    };

    let run_id = new_id("srun");

    if !project_connected {
        let reason = "Project is disconnected or unavailable.".to_owned();
        transaction
            .execute(
                "INSERT INTO scheduled_task_runs (
                   id, scheduled_task_id, project_id, task_id, session_id,
                   trigger_source, status, reason, scheduled_for, triggered_at, finished_at
                 ) VALUES (?1, ?2, ?3, NULL, NULL, ?4, 'failed', ?5, ?6, ?7, ?7)",
                params![
                    run_id,
                    scheduled_task_id,
                    project_id,
                    trigger_source,
                    reason,
                    scheduled_for,
                    now_str
                ],
            )
            .map_err(|error| format!("Unable to record failed schedule run: {error}"))?;
        transaction
            .execute(
                "UPDATE scheduled_tasks
                 SET enabled = ?1, next_run_at = ?2, last_run_at = ?3,
                     last_status = 'failed', last_error = ?4, updated_at = ?3
                 WHERE id = ?5",
                params![next_enabled, next_run_at, now_str, reason, scheduled_task_id],
            )
            .map_err(|error| format!("Unable to update scheduled task after failure: {error}"))?;
        transaction
            .commit()
            .map_err(|error| format!("Unable to commit failed schedule run: {error}"))?;
        return Ok(ClaimOutcome::RecordedWithoutLaunch(ScheduledTaskRun {
            id: run_id,
            scheduled_task_id: scheduled_task_id.to_owned(),
            project_id,
            task_id: None,
            session_id: None,
            trigger_source: trigger_source.to_owned(),
            status: "failed".to_owned(),
            reason,
            scheduled_for,
            triggered_at: now_str.clone(),
            finished_at: Some(now_str),
        }));
    }

    let has_running: bool = transaction
        .query_row(
            "SELECT EXISTS(
               SELECT 1 FROM scheduled_task_runs
               WHERE scheduled_task_id = ?1 AND status = 'running'
             )",
            [scheduled_task_id],
            |row| row.get(0),
        )
        .map_err(|error| format!("Unable to check active schedule runs: {error}"))?;

    if has_running && overlap_policy == "skip" {
        let reason = "Skipped because a previous run is still active.".to_owned();
        transaction
            .execute(
                "INSERT INTO scheduled_task_runs (
                   id, scheduled_task_id, project_id, task_id, session_id,
                   trigger_source, status, reason, scheduled_for, triggered_at, finished_at
                 ) VALUES (?1, ?2, ?3, NULL, NULL, ?4, 'skipped', ?5, ?6, ?7, ?7)",
                params![
                    run_id,
                    scheduled_task_id,
                    project_id,
                    trigger_source,
                    reason,
                    scheduled_for,
                    now_str
                ],
            )
            .map_err(|error| format!("Unable to record skipped schedule run: {error}"))?;
        transaction
            .execute(
                "UPDATE scheduled_tasks
                 SET enabled = ?1, next_run_at = ?2, last_run_at = ?3,
                     last_status = 'skipped', last_error = ?4, updated_at = ?3
                 WHERE id = ?5",
                params![next_enabled, next_run_at, now_str, reason, scheduled_task_id],
            )
            .map_err(|error| format!("Unable to update scheduled task after skip: {error}"))?;
        transaction
            .commit()
            .map_err(|error| format!("Unable to commit skipped schedule run: {error}"))?;
        return Ok(ClaimOutcome::RecordedWithoutLaunch(ScheduledTaskRun {
            id: run_id,
            scheduled_task_id: scheduled_task_id.to_owned(),
            project_id,
            task_id: None,
            session_id: None,
            trigger_source: trigger_source.to_owned(),
            status: "skipped".to_owned(),
            reason,
            scheduled_for,
            triggered_at: now_str.clone(),
            finished_at: Some(now_str),
        }));
    }

    let task_id = new_id("task");
    transaction
        .execute(
            "INSERT INTO project_tasks (
               id, project_id, title, description, provider, mode, model, step_budget,
               auto_approve, use_worktree, status, loop_enabled, origin, scheduled_task_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'backlog', 0, 'schedule', ?11)",
            params![
                task_id,
                project_id,
                title,
                description,
                provider,
                mode,
                model,
                step_budget,
                auto_approve,
                use_worktree,
                scheduled_task_id
            ],
        )
        .map_err(|error| format!("Unable to create project task for schedule: {error}"))?;

    let attachments = scheduled_task_attachment_paths(&transaction, scheduled_task_id)
        .map_err(|error| format!("Unable to read schedule attachments: {error}"))?;
    replace_task_attachment_paths(&transaction, &task_id, &attachments)
        .map_err(|error| format!("Unable to copy schedule attachments: {error}"))?;

    transaction
        .execute(
            "INSERT INTO scheduled_task_runs (
               id, scheduled_task_id, project_id, task_id, session_id,
               trigger_source, status, reason, scheduled_for, triggered_at, finished_at
             ) VALUES (?1, ?2, ?3, ?4, NULL, ?5, 'running', '', ?6, ?7, NULL)",
            params![
                run_id,
                scheduled_task_id,
                project_id,
                task_id,
                trigger_source,
                scheduled_for,
                now_str
            ],
        )
        .map_err(|error| format!("Unable to record running schedule run: {error}"))?;

    transaction
        .execute(
            "UPDATE scheduled_tasks
             SET enabled = ?1, next_run_at = ?2, last_run_at = ?3,
                 last_status = 'running', last_error = '', updated_at = ?3
             WHERE id = ?4",
            params![next_enabled, next_run_at, now_str, scheduled_task_id],
        )
        .map_err(|error| format!("Unable to update scheduled task next run: {error}"))?;

    transaction
        .commit()
        .map_err(|error| format!("Unable to commit schedule trigger: {error}"))?;

    Ok(ClaimOutcome::ReadyToLaunch(ClaimedScheduledRun {
        run: ScheduledTaskRun {
            id: run_id,
            scheduled_task_id: scheduled_task_id.to_owned(),
            project_id: project_id.clone(),
            task_id: Some(task_id.clone()),
            session_id: None,
            trigger_source: trigger_source.to_owned(),
            status: "running".to_owned(),
            reason: String::new(),
            scheduled_for,
            triggered_at: now_str,
            finished_at: None,
        },
        project_id,
        scheduled_task_id: scheduled_task_id.to_owned(),
        task_id,
        title,
        description,
        provider,
    }))
}

fn mark_claimed_run_failed(
    database: &Database,
    claimed: &ClaimedScheduledRun,
    error: &str,
) -> ScheduledTaskRun {
    let now_str = format_utc(Utc::now());
    let _ = reset_task_after_start_failure(database, Some(&claimed.task_id));
    let mut updated_run = claimed.run.clone();
    updated_run.status = "failed".to_owned();
    updated_run.reason = error.to_owned();
    updated_run.finished_at = Some(now_str.clone());

    if let Ok(connection) = database.0.lock() {
        let linked_session_id: Option<String> = connection
            .query_row(
                "SELECT session_id FROM project_tasks WHERE id = ?1",
                [&claimed.task_id],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten();
        updated_run.session_id = linked_session_id.clone();
        let _ = connection.execute(
            "UPDATE scheduled_task_runs
             SET status = 'failed', reason = ?1, finished_at = ?2,
                 session_id = COALESCE(session_id, ?3)
             WHERE id = ?4",
            params![error, now_str, linked_session_id, claimed.run.id],
        );
        let _ = connection.execute(
            "UPDATE scheduled_tasks
             SET last_status = 'failed', last_error = ?1, updated_at = ?2
             WHERE id = ?3",
            params![error, now_str, claimed.scheduled_task_id],
        );
    }
    updated_run
}

fn launch_claimed_run(
    claimed: ClaimedScheduledRun,
    database: Database,
    processes: SessionProcesses,
    app: AppHandle,
) -> ScheduledTaskRun {
    let task_prompt = format!("{}\n\n{}", claimed.title, claimed.description)
        .trim()
        .to_owned();
    let start_result = ensure_agent_provider_enabled(&database, &claimed.provider).and_then(|_| {
        match claimed.provider.as_str() {
            "copilot" => start_acp_session_blocking(
                AcpProvider::Copilot,
                Some(claimed.project_id.clone()),
                task_prompt,
                None,
                Some(claimed.task_id.clone()),
                false,
                database.clone(),
                processes,
                app.clone(),
            ),
            "antigravity" => start_acp_session_blocking(
                AcpProvider::Antigravity,
                Some(claimed.project_id.clone()),
                task_prompt,
                None,
                Some(claimed.task_id.clone()),
                false,
                database.clone(),
                processes,
                app.clone(),
            ),
            "claudeCode" => start_claude_code_session_blocking(
                Some(claimed.project_id.clone()),
                task_prompt,
                None,
                Some(claimed.task_id.clone()),
                false,
                database.clone(),
                processes,
                app.clone(),
            ),
            provider => Err(format!("Unsupported agent provider: {provider}")),
        }
    });

    match start_result {
        Ok(session) => {
            let mut updated_run = claimed.run.clone();
            updated_run.session_id = Some(session.id.clone());
            if let Ok(connection) = database.0.lock() {
                let _ = connection.execute(
                    "UPDATE scheduled_task_runs SET session_id = ?1 WHERE id = ?2",
                    params![session.id, claimed.run.id],
                );
            }
            emit_scheduled_tasks_updated(&app, &claimed.project_id, Some(&claimed.scheduled_task_id));
            updated_run
        }
        Err(error) => {
            let failed_run = mark_claimed_run_failed(&database, &claimed, &error);
            emit_scheduled_tasks_updated(&app, &claimed.project_id, Some(&claimed.scheduled_task_id));
            failed_run
        }
    }
}

pub(crate) fn sync_run_for_session(
    connection: &Connection,
    session_id: &str,
    status: &str,
    reason: &str,
) -> Result<Option<(String, String)>, String> {
    let run_row: Option<(String, String, String)> = connection
        .query_row(
            "SELECT r.id, r.project_id, r.scheduled_task_id
             FROM scheduled_task_runs r
             LEFT JOIN project_tasks t ON t.id = r.task_id
             WHERE r.status = 'running'
               AND (r.session_id = ?1 OR t.session_id = ?1)
             ORDER BY r.triggered_at DESC
             LIMIT 1",
            [session_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| format!("Unable to find scheduled run for session: {error}"))?;

    let Some((run_id, project_id, scheduled_task_id)) = run_row else {
        return Ok(None);
    };

    let now_str = format_utc(Utc::now());
    let last_error = if status == "completed" { "" } else { reason };
    connection
        .execute(
            "UPDATE scheduled_task_runs
             SET status = ?1, reason = ?2, finished_at = ?3,
                 session_id = COALESCE(session_id, ?4)
             WHERE id = ?5",
            params![status, reason, now_str, session_id, run_id],
        )
        .map_err(|error| format!("Unable to update scheduled run status: {error}"))?;
    connection
        .execute(
            "UPDATE scheduled_tasks
             SET last_status = ?1, last_error = ?2, updated_at = ?3
             WHERE id = ?4",
            params![status, last_error, now_str, scheduled_task_id],
        )
        .map_err(|error| format!("Unable to update scheduled task last status: {error}"))?;

    Ok(Some((project_id, scheduled_task_id)))
}

pub(crate) fn sync_run_for_task(
    connection: &Connection,
    task_id: &str,
    status: &str,
    reason: &str,
) -> Result<Option<(String, String)>, String> {
    let run_row: Option<(String, String, String)> = connection
        .query_row(
            "SELECT id, project_id, scheduled_task_id
             FROM scheduled_task_runs
             WHERE task_id = ?1 AND status = 'running'
             ORDER BY triggered_at DESC
             LIMIT 1",
            [task_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|error| format!("Unable to find scheduled run for task: {error}"))?;

    let Some((run_id, project_id, scheduled_task_id)) = run_row else {
        return Ok(None);
    };

    let now_str = format_utc(Utc::now());
    let last_error = if status == "completed" { "" } else { reason };
    connection
        .execute(
            "UPDATE scheduled_task_runs
             SET status = ?1, reason = ?2, finished_at = ?3
             WHERE id = ?4",
            params![status, reason, now_str, run_id],
        )
        .map_err(|error| format!("Unable to update scheduled run status: {error}"))?;
    connection
        .execute(
            "UPDATE scheduled_tasks
             SET last_status = ?1, last_error = ?2, updated_at = ?3
             WHERE id = ?4",
            params![status, last_error, now_str, scheduled_task_id],
        )
        .map_err(|error| format!("Unable to update scheduled task last status: {error}"))?;

    Ok(Some((project_id, scheduled_task_id)))
}

fn reconcile_running_runs_in_connection(
    connection: &mut Connection,
    now_utc: DateTime<Utc>,
) -> Result<Vec<(String, String)>, String> {
    let now_str = format_utc(now_utc);
    let mut statement = connection
        .prepare(
            "SELECT r.id, r.project_id, r.scheduled_task_id, s.status
             FROM scheduled_task_runs r
             LEFT JOIN agent_sessions s ON s.id = r.session_id
             WHERE r.status = 'running'",
        )
        .map_err(|error| format!("Unable to inspect running schedule runs: {error}"))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })
        .map_err(|error| format!("Unable to read running schedule runs: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Unable to decode running schedule runs: {error}"))?;
    drop(statement);

    let mut updated = Vec::new();
    for (run_id, project_id, sched_id, session_status) in rows {
        let (new_status, reason) = match session_status.as_deref() {
            Some("completed") => ("completed", "Completed before restart."),
            Some("failed") => ("failed", "Session failed before restart."),
            Some("orphaned") | None => (
                "failed",
                "Agent Control Plane restarted while this scheduled run was active.",
            ),
            // If session is still somehow marked active (shouldn't happen after lib.rs init), leave alone.
            _ => continue,
        };
        let last_error = if new_status == "completed" { "" } else { reason };
        connection
            .execute(
                "UPDATE scheduled_task_runs
                 SET status = ?1, reason = ?2, finished_at = ?3
                 WHERE id = ?4",
                params![new_status, reason, now_str, run_id],
            )
            .map_err(|error| format!("Unable to reconcile scheduled run: {error}"))?;
        connection
            .execute(
                "UPDATE scheduled_tasks
                 SET last_status = ?1, last_error = ?2, updated_at = ?3
                 WHERE id = ?4",
                params![new_status, last_error, now_str, sched_id],
            )
            .map_err(|error| format!("Unable to reconcile scheduled task status: {error}"))?;
        updated.push((project_id, sched_id));
    }
    Ok(updated)
}

fn reconcile_missed_schedules_in_connection(
    connection: &mut Connection,
    now_utc: DateTime<Utc>,
) -> Result<(Vec<ClaimedScheduledRun>, Vec<(String, String)>), String> {
    let now_str = format_utc(now_utc);
    let mut statement = connection
        .prepare(
            "SELECT s.id, s.project_id, s.schedule_kind, s.schedule_expr, s.misfire_policy, s.next_run_at
             FROM scheduled_tasks s
             JOIN projects p ON p.id = s.project_id
             WHERE p.connected = 1 AND s.enabled = 1
               AND s.next_run_at IS NOT NULL AND s.next_run_at < ?1
             ORDER BY s.next_run_at ASC",
        )
        .map_err(|error| format!("Unable to query missed schedules: {error}"))?;
    let missed = statement
        .query_map([&now_str], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })
        .map_err(|error| format!("Unable to read missed schedules: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Unable to decode missed schedules: {error}"))?;
    drop(statement);

    let mut to_launch = Vec::new();
    let mut updated = Vec::new();
    for (sched_id, project_id, schedule_kind, schedule_expr, misfire_policy, missed_for) in missed {
        if misfire_policy == "run_once" {
            match claim_schedule_trigger(
                connection,
                &sched_id,
                "schedule",
                Some(&missed_for),
                now_utc,
            )? {
                ClaimOutcome::ReadyToLaunch(claimed) => {
                    updated.push((claimed.project_id.clone(), claimed.scheduled_task_id.clone()));
                    to_launch.push(claimed);
                }
                ClaimOutcome::RecordedWithoutLaunch(run) => {
                    updated.push((run.project_id, run.scheduled_task_id));
                }
                ClaimOutcome::NotDue => {}
            }
        } else {
            let (new_enabled, new_next_run_at) =
                compute_advancement_after_trigger(&schedule_kind, &schedule_expr, now_utc);
            let run_id = new_id("srun");
            let reason = "Skipped because Agent Control Plane was closed at the scheduled time.";
            let transaction = connection
                .transaction()
                .map_err(|error| format!("Unable to start misfire skip transaction: {error}"))?;
            transaction
                .execute(
                    "INSERT INTO scheduled_task_runs (
                       id, scheduled_task_id, project_id, task_id, session_id,
                       trigger_source, status, reason, scheduled_for, triggered_at, finished_at
                     ) VALUES (?1, ?2, ?3, NULL, NULL, 'schedule', 'skipped', ?4, ?5, ?6, ?6)",
                    params![run_id, sched_id, project_id, reason, missed_for, now_str],
                )
                .map_err(|error| format!("Unable to record misfire skip run: {error}"))?;
            transaction
                .execute(
                    "UPDATE scheduled_tasks
                     SET enabled = ?1, next_run_at = ?2, last_run_at = ?3,
                         last_status = 'skipped', last_error = ?4, updated_at = ?3
                     WHERE id = ?5",
                    params![new_enabled, new_next_run_at, now_str, reason, sched_id],
                )
                .map_err(|error| format!("Unable to advance missed schedule: {error}"))?;
            transaction
                .commit()
                .map_err(|error| format!("Unable to commit misfire skip: {error}"))?;
            updated.push((project_id, sched_id));
        }
    }
    Ok((to_launch, updated))
}

fn collect_due_schedule_claims(
    connection: &mut Connection,
    now_utc: DateTime<Utc>,
) -> Result<(Vec<ClaimedScheduledRun>, Vec<(String, String)>), String> {
    let now_str = format_utc(now_utc);
    let mut statement = connection
        .prepare(
            "SELECT s.id, s.next_run_at
             FROM scheduled_tasks s
             JOIN projects p ON p.id = s.project_id
             WHERE p.connected = 1 AND s.enabled = 1
               AND s.next_run_at IS NOT NULL AND s.next_run_at <= ?1
             ORDER BY s.next_run_at ASC",
        )
        .map_err(|error| format!("Unable to query due schedules: {error}"))?;
    let due_items = statement
        .query_map([&now_str], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| format!("Unable to read due schedules: {error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Unable to decode due schedules: {error}"))?;
    drop(statement);

    let mut to_launch = Vec::new();
    let mut updated = Vec::new();
    for (sched_id, due_at) in due_items {
        match claim_schedule_trigger(connection, &sched_id, "schedule", Some(&due_at), now_utc)? {
            ClaimOutcome::ReadyToLaunch(claimed) => {
                updated.push((claimed.project_id.clone(), claimed.scheduled_task_id.clone()));
                to_launch.push(claimed);
            }
            ClaimOutcome::RecordedWithoutLaunch(run) => {
                updated.push((run.project_id, run.scheduled_task_id));
            }
            ClaimOutcome::NotDue => {}
        }
    }
    Ok((to_launch, updated))
}

fn next_sleep_duration(connection: &Connection, now_utc: DateTime<Utc>) -> Duration {
    let max_sleep = Duration::from_secs(SCHEDULER_MAX_SLEEP_SECS);
    let earliest: Option<String> = connection
        .query_row(
            "SELECT MIN(s.next_run_at)
             FROM scheduled_tasks s
             JOIN projects p ON p.id = s.project_id
             WHERE p.connected = 1 AND s.enabled = 1 AND s.next_run_at IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten();

    let Some(earliest_str) = earliest else {
        return max_sleep;
    };
    let Ok(earliest_dt) = parse_utc_rfc3339(&earliest_str) else {
        return max_sleep;
    };
    let delta = earliest_dt.signed_duration_since(now_utc);
    if delta <= ChronoDuration::zero() {
        return Duration::from_millis(100);
    }
    let secs = delta.num_seconds().max(0) as u64;
    let subsec_nanos = (delta.num_milliseconds().max(0) % 1000) as u32 * 1_000_000;
    let computed = Duration::new(secs, subsec_nanos);
    computed.min(max_sleep)
}

fn spawn_claimed_launches(
    claimed_runs: Vec<ClaimedScheduledRun>,
    database: &Database,
    processes: &SessionProcesses,
    app: &AppHandle,
) {
    for claimed in claimed_runs {
        let db = database.clone();
        let procs = SessionProcesses(processes.0.clone());
        let handle = app.clone();
        thread::spawn(move || {
            let _ = launch_claimed_run(claimed, db, procs, handle);
        });
    }
}

pub(crate) fn start_background_scheduler(
    handle: SchedulerHandle,
    database: Database,
    processes: SessionProcesses,
    app: AppHandle,
) {
    thread::spawn(move || {
        // 1. Startup reconciliation.
        let startup_now = Utc::now();
        let startup_work = database
            .0
            .lock()
            .ok()
            .and_then(|mut connection| {
                let mut updated = reconcile_running_runs_in_connection(&mut connection, startup_now)
                    .unwrap_or_default();
                let (to_launch, missed_updated) =
                    reconcile_missed_schedules_in_connection(&mut connection, startup_now)
                        .unwrap_or_default();
                updated.extend(missed_updated);
                Some((to_launch, updated))
            });
        if let Some((to_launch, updated)) = startup_work {
            for (project_id, sched_id) in updated {
                emit_scheduled_tasks_updated(&app, &project_id, Some(&sched_id));
            }
            spawn_claimed_launches(to_launch, &database, &processes, &app);
        }

        // 2. Main scheduling loop.
        loop {
            let now_utc = Utc::now();
            let tick_result = database.0.lock().ok().map(|mut connection| {
                let due = collect_due_schedule_claims(&mut connection, now_utc).unwrap_or_default();
                let sleep_for = next_sleep_duration(&connection, Utc::now());
                (due, sleep_for)
            });

            let sleep_for = if let Some(((to_launch, updated), sleep_for)) = tick_result {
                for (project_id, sched_id) in updated {
                    emit_scheduled_tasks_updated(&app, &project_id, Some(&sched_id));
                }
                spawn_claimed_launches(to_launch, &database, &processes, &app);
                sleep_for
            } else {
                Duration::from_secs(SCHEDULER_MAX_SLEEP_SECS)
            };

            let (lock, condvar) = &*handle.signal;
            let Ok(guard) = lock.lock() else {
                break;
            };
            if guard.shutdown {
                break;
            }
            let generation = guard.generation;
            let wait_result = condvar.wait_timeout_while(guard, sleep_for, |state| {
                !state.shutdown && state.generation == generation
            });
            match wait_result {
                Ok((guard, _)) if guard.shutdown => break,
                Ok(_) => {}
                Err(_) => break,
            }
        }
    });
}

#[tauri::command]
pub(crate) fn list_scheduled_tasks(
    project_id: Option<String>,
    database: State<'_, Database>,
) -> Result<Vec<ScheduledTask>, String> {
    let connection = database
        .0
        .lock()
        .map_err(|_| "Project database is unavailable.".to_owned())?;
    list_scheduled_tasks_from_connection(&connection, project_id.as_deref())
}

#[tauri::command]
pub(crate) fn create_scheduled_task(
    input: ScheduledTaskInput,
    database: State<'_, Database>,
    scheduler: State<'_, SchedulerHandle>,
    app: AppHandle,
) -> Result<ScheduledTask, String> {
    let created = {
        let mut connection = database
            .0
            .lock()
            .map_err(|_| "Project database is unavailable.".to_owned())?;
        create_scheduled_task_in_connection(&mut connection, &input, Utc::now())?
    };
    scheduler.notify();
    emit_scheduled_tasks_updated(&app, &created.project_id, Some(&created.id));
    Ok(created)
}

#[tauri::command]
pub(crate) fn update_scheduled_task(
    id: String,
    input: ScheduledTaskInput,
    database: State<'_, Database>,
    scheduler: State<'_, SchedulerHandle>,
    app: AppHandle,
) -> Result<ScheduledTask, String> {
    let updated = {
        let mut connection = database
            .0
            .lock()
            .map_err(|_| "Project database is unavailable.".to_owned())?;
        update_scheduled_task_in_connection(&mut connection, &id, &input, Utc::now())?
    };
    scheduler.notify();
    emit_scheduled_tasks_updated(&app, &updated.project_id, Some(&updated.id));
    Ok(updated)
}

#[tauri::command]
pub(crate) fn set_scheduled_task_enabled(
    id: String,
    enabled: bool,
    database: State<'_, Database>,
    scheduler: State<'_, SchedulerHandle>,
    app: AppHandle,
) -> Result<ScheduledTask, String> {
    let updated = {
        let connection = database
            .0
            .lock()
            .map_err(|_| "Project database is unavailable.".to_owned())?;
        set_scheduled_task_enabled_in_connection(&connection, &id, enabled, Utc::now())?
    };
    scheduler.notify();
    emit_scheduled_tasks_updated(&app, &updated.project_id, Some(&updated.id));
    Ok(updated)
}

#[tauri::command]
pub(crate) fn delete_scheduled_task(
    id: String,
    database: State<'_, Database>,
    scheduler: State<'_, SchedulerHandle>,
    app: AppHandle,
) -> Result<(), String> {
    let project_id = {
        let mut connection = database
            .0
            .lock()
            .map_err(|_| "Project database is unavailable.".to_owned())?;
        delete_scheduled_task_in_connection(&mut connection, &id)?
    };
    scheduler.notify();
    emit_scheduled_tasks_updated(&app, &project_id, Some(&id));
    Ok(())
}

#[tauri::command]
pub(crate) async fn run_scheduled_task_now(
    id: String,
    database: State<'_, Database>,
    processes: State<'_, SessionProcesses>,
    app: AppHandle,
) -> Result<ScheduledTaskRun, String> {
    let database = Database(database.0.clone());
    let processes = SessionProcesses(processes.0.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let claim = {
            let mut connection = database
                .0
                .lock()
                .map_err(|_| "Project database is unavailable.".to_owned())?;
            claim_schedule_trigger(&mut connection, &id, "manual", None, Utc::now())?
        };
        match claim {
            ClaimOutcome::NotDue => Err("The scheduled task was not found.".to_owned()),
            ClaimOutcome::RecordedWithoutLaunch(run) => {
                emit_scheduled_tasks_updated(&app, &run.project_id, Some(&run.scheduled_task_id));
                Ok(run)
            }
            ClaimOutcome::ReadyToLaunch(claimed) => {
                emit_scheduled_tasks_updated(
                    &app,
                    &claimed.project_id,
                    Some(&claimed.scheduled_task_id),
                );
                Ok(launch_claimed_run(claimed, database, processes, app))
            }
        }
    })
    .await
    .map_err(|error| format!("Unable to run scheduled task: {error}"))?
}

#[tauri::command]
pub(crate) fn list_scheduled_task_runs(
    scheduled_task_id: String,
    limit: Option<u32>,
    database: State<'_, Database>,
) -> Result<Vec<ScheduledTaskRun>, String> {
    let connection = database
        .0
        .lock()
        .map_err(|_| "Project database is unavailable.".to_owned())?;
    list_scheduled_task_runs_in_connection(
        &connection,
        &scheduled_task_id,
        limit.unwrap_or(DEFAULT_RUN_HISTORY_LIMIT),
    )
}

#[tauri::command]
pub(crate) fn preview_schedule_runs(
    schedule_kind: String,
    schedule_expr: String,
    count: Option<u8>,
) -> Result<SchedulePreview, String> {
    compute_preview_runs(
        &schedule_kind,
        &schedule_expr,
        count.unwrap_or(DEFAULT_PREVIEW_COUNT),
        Utc::now(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::initialize_schema as initialize_root_schema;

    fn setup_db() -> Connection {
        let connection = Connection::open_in_memory().expect("in-memory sqlite");
        initialize_root_schema(&connection).expect("initialize schema");
        connection
            .execute(
                "INSERT INTO projects (id, name, path, branch, current_commit, git_state, connected)
                 VALUES ('proj-1', 'demo', '/tmp/demo', 'main', 'abc123', 'clean', 1)",
                [],
            )
            .expect("insert project");
        connection
    }

    fn base_input(schedule_kind: &str, schedule_expr: &str) -> ScheduledTaskInput {
        ScheduledTaskInput {
            project_id: "proj-1".to_owned(),
            title: "Nightly audit".to_owned(),
            description: "Run checks and summarize findings.".to_owned(),
            provider: "claudeCode".to_owned(),
            mode: "acceptEdits".to_owned(),
            model: "auto".to_owned(),
            step_budget: 20,
            auto_approve: false,
            use_worktree: true,
            enabled: true,
            schedule_kind: schedule_kind.to_owned(),
            schedule_expr: schedule_expr.to_owned(),
            overlap_policy: "skip".to_owned(),
            misfire_policy: "skip".to_owned(),
            attachment_paths: vec!["/tmp/a.txt".to_owned()],
        }
    }

    #[test]
    fn schema_initialization_and_legacy_migration_are_idempotent() {
        let connection = Connection::open_in_memory().expect("in-memory sqlite");
        // Simulate legacy schema before scheduled_task_id or scheduled_tasks existed.
        connection
            .execute_batch(
                "CREATE TABLE projects (
                   id TEXT PRIMARY KEY NOT NULL,
                   name TEXT NOT NULL,
                   path TEXT NOT NULL,
                   branch TEXT NOT NULL,
                   current_commit TEXT NOT NULL,
                   git_state TEXT NOT NULL,
                   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                 );
                 CREATE TABLE project_tasks (
                   id TEXT PRIMARY KEY NOT NULL,
                   project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                   title TEXT NOT NULL,
                   description TEXT NOT NULL DEFAULT '',
                   status TEXT NOT NULL DEFAULT 'backlog',
                   session_id TEXT,
                   created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                   updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                 );",
            )
            .expect("legacy schema");

        initialize_root_schema(&connection).expect("first migration");
        initialize_root_schema(&connection).expect("second migration idempotent");

        let has_col: bool = connection
            .prepare("PRAGMA table_info(project_tasks)")
            .expect("pragma")
            .query_map([], |row| row.get::<_, String>(1))
            .expect("query")
            .filter_map(Result::ok)
            .any(|name| name == "scheduled_task_id");
        assert!(has_col, "project_tasks.scheduled_task_id must exist");

        for table in [
            "scheduled_tasks",
            "scheduled_task_attachments",
            "scheduled_task_runs",
        ] {
            let exists: bool = connection
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                    [table],
                    |row| row.get(0),
                )
                .expect("table check");
            assert!(exists, "table {table} must exist");
        }
    }

    #[test]
    fn once_schedule_validates_future_and_disables_after_trigger() {
        let mut connection = setup_db();
        let now = DateTime::parse_from_rfc3339("2026-12-29T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        // Past time rejected when enabled
        let past = base_input("once", "2026-12-29T09:59:00Z");
        let err = create_scheduled_task_in_connection(&mut connection, &past, now)
            .expect_err("past once schedule must fail");
        assert!(err.contains("future"), "{err}");

        // Future time succeeds
        let future = base_input("once", "2026-12-29T10:30:00Z");
        let created = create_scheduled_task_in_connection(&mut connection, &future, now)
            .expect("create once schedule");
        assert!(created.enabled);
        assert_eq!(created.next_run_at.as_deref(), Some("2026-12-29T10:30:00Z"));

        // Trigger at due time disables schedule and clears next_run_at
        let due_now = DateTime::parse_from_rfc3339("2026-12-29T10:30:05Z")
            .unwrap()
            .with_timezone(&Utc);
        let outcome = claim_schedule_trigger(
            &mut connection,
            &created.id,
            "schedule",
            Some("2026-12-29T10:30:00Z"),
            due_now,
        )
        .expect("claim once trigger");
        assert!(matches!(outcome, ClaimOutcome::ReadyToLaunch(_)));

        let reloaded = read_scheduled_task_by_id(&connection, &created.id).expect("reload");
        assert!(!reloaded.enabled);
        assert_eq!(reloaded.next_run_at, None);

        // Re-enabling a past once schedule is rejected
        let reenable_err =
            set_scheduled_task_enabled_in_connection(&connection, &created.id, true, due_now)
                .expect_err("re-enabling past once schedule must fail");
        assert!(reenable_err.contains("future"), "{reenable_err}");
    }

    #[test]
    fn interval_schedule_validation_and_preview() {
        let now = DateTime::parse_from_rfc3339("2026-12-29T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        assert!(compute_preview_runs("interval", "59", 3, now).is_err());
        assert!(compute_preview_runs("interval", "0", 3, now).is_err());
        assert!(compute_preview_runs("interval", "-60", 3, now).is_err());
        assert!(compute_preview_runs("interval", "abc", 3, now).is_err());
        assert!(compute_preview_runs("interval", "99999999", 3, now).is_err());

        let preview = compute_preview_runs("interval", "1800", 3, now).expect("valid interval");
        assert_eq!(preview.summary, "Every 30 minutes");
        assert_eq!(
            preview.next_runs,
            vec![
                "2026-12-29T10:30:00Z",
                "2026-12-29T11:00:00Z",
                "2026-12-29T11:30:00Z",
            ]
        );
    }

    #[test]
    fn cron_parsing_and_next_run_calculation() {
        let utc = Utc;
        // Standard expressions and step/range/list
        let every_15 = parse_cron_expr("*/15 * * * *").expect("every 15");
        let t0 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 5, 30).unwrap();
        assert_eq!(
            every_15.next_after_in_tz(t0, &utc).unwrap(),
            Utc.with_ymd_and_hms(2026, 12, 29, 10, 15, 0).unwrap()
        );

        // Weekdays at 09:00 across weekend (2026-12-25 is Fri, 2026-12-28 is Mon)
        let weekdays = parse_cron_expr("0 9 * * 1-5").expect("weekdays");
        let fri_after = Utc.with_ymd_and_hms(2026, 12, 25, 9, 0, 0).unwrap();
        assert_eq!(
            weekdays.next_after_in_tz(fri_after, &utc).unwrap(),
            Utc.with_ymd_and_hms(2026, 12, 28, 9, 0, 0).unwrap()
        );
        assert_eq!(summarize_schedule("cron", "0 9 * * 1-5"), "Every weekday at 09:00");

        // Cross-year boundary (Dec 31 23:55 -> Jan 1 00:00)
        let new_year = parse_cron_expr("0 0 1 1 *").expect("new year");
        let dec31 = Utc.with_ymd_and_hms(2026, 12, 31, 23, 55, 0).unwrap();
        assert_eq!(
            new_year.next_after_in_tz(dec31, &utc).unwrap(),
            Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap()
        );

        // Comma lists and month/dow names
        let listed = parse_cron_expr("10,40 8,18 * JAN,DEC SUN").expect("listed");
        let start = Utc.with_ymd_and_hms(2026, 12, 29, 0, 0, 0).unwrap();
        let next = listed.next_after_in_tz(start, &utc).unwrap();
        assert_eq!(next.hour(), 8);
        assert_eq!(next.minute(), 10);

        // Leap day (2028-02-29)
        let leap = parse_cron_expr("0 12 29 2 *").expect("leap day");
        let in_2026 = Utc.with_ymd_and_hms(2026, 3, 1, 0, 0, 0).unwrap();
        assert_eq!(
            leap.next_after_in_tz(in_2026, &utc).unwrap(),
            Utc.with_ymd_and_hms(2028, 2, 29, 12, 0, 0).unwrap()
        );

        // Invalid syntax rejections
        assert!(parse_cron_expr("* * * *").is_err());
        assert!(parse_cron_expr("* * * * * *").is_err());
        assert!(parse_cron_expr("60 * * * *").is_err());
        assert!(parse_cron_expr("0 24 * * *").is_err());
        assert!(parse_cron_expr("*/0 * * * *").is_err());
        assert!(parse_cron_expr("5-2 * * * *").is_err());
        assert!(parse_cron_expr("abc * * * *").is_err());

        // Impossible date (Feb 31) terminates with error
        let feb31 = parse_cron_expr("0 0 31 2 *").expect("syntax valid");
        assert!(feb31.next_after_in_tz(in_2026, &utc).is_err());
    }

    #[test]
    fn overlap_policy_skip_records_skipped_without_creating_task() {
        let mut connection = setup_db();
        let t0 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 0, 0).unwrap();
        let sched = create_scheduled_task_in_connection(
            &mut connection,
            &base_input("interval", "60"),
            t0,
        )
        .expect("create schedule");

        // First trigger creates task and running run
        let t1 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 1, 0).unwrap();
        let first = claim_schedule_trigger(
            &mut connection,
            &sched.id,
            "schedule",
            Some("2026-12-29T10:01:00Z"),
            t1,
        )
        .expect("first claim");
        assert!(matches!(first, ClaimOutcome::ReadyToLaunch(_)));

        // Second trigger while first is still running skips
        let t2 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 2, 0).unwrap();
        let second = claim_schedule_trigger(
            &mut connection,
            &sched.id,
            "schedule",
            Some("2026-12-29T10:02:00Z"),
            t2,
        )
        .expect("second claim");
        match second {
            ClaimOutcome::RecordedWithoutLaunch(run) => {
                assert_eq!(run.status, "skipped");
                assert!(run.task_id.is_none());
            }
            other => panic!("expected skipped run, got {other:?}"),
        }

        let task_count: i64 = connection
            .query_row("SELECT COUNT(*) FROM project_tasks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(task_count, 1);

        let runs = list_scheduled_task_runs_in_connection(&connection, &sched.id, 10).unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].status, "skipped");
        assert_eq!(runs[1].status, "running");
    }

    #[test]
    fn misfire_policies_skip_and_run_once_on_reconciliation() {
        let mut connection = setup_db();
        let t0 = Utc.with_ymd_and_hms(2026, 12, 29, 8, 0, 0).unwrap();

        let mut skip_input = base_input("interval", "300");
        skip_input.title = "Skip missed".to_owned();
        skip_input.misfire_policy = "skip".to_owned();
        let skip_sched = create_scheduled_task_in_connection(&mut connection, &skip_input, t0)
            .expect("create skip schedule");

        let mut run_once_input = base_input("interval", "300");
        run_once_input.title = "Catch up once".to_owned();
        run_once_input.misfire_policy = "run_once".to_owned();
        let run_once_sched =
            create_scheduled_task_in_connection(&mut connection, &run_once_input, t0)
                .expect("create run_once schedule");

        // Simulate app reopening 2 hours later (missed ~24 intervals)
        let restart_now = Utc.with_ymd_and_hms(2026, 12, 29, 10, 0, 0).unwrap();
        let (to_launch, updated) =
            reconcile_missed_schedules_in_connection(&mut connection, restart_now)
                .expect("reconcile missed");

        assert_eq!(updated.len(), 2);
        assert_eq!(to_launch.len(), 1);
        assert_eq!(to_launch[0].scheduled_task_id, run_once_sched.id);

        // Skip schedule recorded skipped run and moved next_run_at to future
        let skip_reloaded = read_scheduled_task_by_id(&connection, &skip_sched.id).unwrap();
        assert_eq!(skip_reloaded.last_status.as_deref(), Some("skipped"));
        assert_eq!(
            skip_reloaded.next_run_at.as_deref(),
            Some("2026-12-29T10:05:00Z")
        );

        // Run-once schedule triggered exactly once and moved next_run_at to future
        let run_once_reloaded =
            read_scheduled_task_by_id(&connection, &run_once_sched.id).unwrap();
        assert_eq!(run_once_reloaded.last_status.as_deref(), Some("running"));
        assert_eq!(
            run_once_reloaded.next_run_at.as_deref(),
            Some("2026-12-29T10:05:00Z")
        );
    }

    #[test]
    fn atomic_trigger_is_idempotent_and_prevents_duplicates() {
        let mut connection = setup_db();
        let t0 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 0, 0).unwrap();
        let sched = create_scheduled_task_in_connection(
            &mut connection,
            &base_input("interval", "60"),
            t0,
        )
        .expect("create schedule");

        let due_now = Utc.with_ymd_and_hms(2026, 12, 29, 10, 1, 0).unwrap();
        let (first_batch, _) =
            collect_due_schedule_claims(&mut connection, due_now).expect("first poll");
        let (second_batch, _) =
            collect_due_schedule_claims(&mut connection, due_now).expect("second poll");

        assert_eq!(first_batch.len(), 1);
        assert!(second_batch.is_empty());

        // Also claiming with the stale expected_scheduled_for returns NotDue
        let stale = claim_schedule_trigger(
            &mut connection,
            &sched.id,
            "schedule",
            Some("2026-12-29T10:01:00Z"),
            due_now,
        )
        .expect("stale claim");
        assert!(matches!(stale, ClaimOutcome::NotDue));
    }

    #[test]
    fn manual_trigger_preserves_next_run_and_copies_attachments() {
        let mut connection = setup_db();
        let t0 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 0, 0).unwrap();
        let sched = create_scheduled_task_in_connection(
            &mut connection,
            &base_input("interval", "3600"),
            t0,
        )
        .expect("create schedule");
        let original_next = sched.next_run_at.clone();

        let claim = claim_schedule_trigger(
            &mut connection,
            &sched.id,
            "manual",
            None,
            Utc.with_ymd_and_hms(2026, 12, 29, 10, 5, 0).unwrap(),
        )
        .expect("manual claim");
        let claimed = match claim {
            ClaimOutcome::ReadyToLaunch(c) => c,
            other => panic!("expected ReadyToLaunch, got {other:?}"),
        };
        assert_eq!(claimed.run.trigger_source, "manual");
        assert_eq!(claimed.run.scheduled_for, None);

        let reloaded = read_scheduled_task_by_id(&connection, &sched.id).unwrap();
        assert_eq!(reloaded.next_run_at, original_next);

        let task_origin: (String, Option<String>) = connection
            .query_row(
                "SELECT origin, scheduled_task_id FROM project_tasks WHERE id = ?1",
                [&claimed.task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(task_origin.0, "schedule");
        assert_eq!(task_origin.1.as_deref(), Some(sched.id.as_str()));

        let copied_attachments =
            crate::project_features::project_task_attachment_paths(&connection, &claimed.task_id)
                .unwrap();
        assert_eq!(copied_attachments, vec!["/tmp/a.txt".to_owned()]);
    }

    #[test]
    fn deleting_schedule_preserves_generated_tasks_and_sessions() {
        let mut connection = setup_db();
        let t0 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 0, 0).unwrap();
        let sched = create_scheduled_task_in_connection(
            &mut connection,
            &base_input("interval", "60"),
            t0,
        )
        .expect("create schedule");
        let claim = claim_schedule_trigger(
            &mut connection,
            &sched.id,
            "manual",
            None,
            t0,
        )
        .expect("claim");
        let claimed = match claim {
            ClaimOutcome::ReadyToLaunch(c) => c,
            other => panic!("expected ReadyToLaunch, got {other:?}"),
        };

        connection
            .execute(
                "INSERT INTO agent_sessions (id, project_id, provider, task, status)
                 VALUES ('sess-1', 'proj-1', 'claudeCode', 'Nightly audit', 'completed')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE project_tasks SET session_id = 'sess-1', status = 'done' WHERE id = ?1",
                [&claimed.task_id],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE scheduled_task_runs SET session_id = 'sess-1' WHERE id = ?1",
                [&claimed.run.id],
            )
            .unwrap();

        sync_run_for_session(&connection, "sess-1", "completed", "All checks passed.")
            .expect("sync completion");
        let runs_before =
            list_scheduled_task_runs_in_connection(&connection, &sched.id, 10).unwrap();
        assert_eq!(runs_before[0].status, "completed");

        delete_scheduled_task_in_connection(&mut connection, &sched.id).expect("delete schedule");

        // Generated task and session remain intact; scheduled_task_id is cleared
        let (task_exists, detached_sched_id): (i64, Option<String>) = connection
            .query_row(
                "SELECT COUNT(*), MAX(scheduled_task_id) FROM project_tasks WHERE id = ?1",
                [&claimed.task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(task_exists, 1);
        assert_eq!(detached_sched_id, None);

        let session_exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM agent_sessions WHERE id = 'sess-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(session_exists, 1);

        let run_count: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM scheduled_task_runs WHERE scheduled_task_id = ?1",
                [&sched.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(run_count, 0);
    }

    #[test]
    fn reconcile_running_runs_and_disconnected_project_handling() {
        let mut connection = setup_db();
        let t0 = Utc.with_ymd_and_hms(2026, 12, 29, 10, 0, 0).unwrap();
        let sched = create_scheduled_task_in_connection(
            &mut connection,
            &base_input("interval", "60"),
            t0,
        )
        .expect("create schedule");
        let claim = claim_schedule_trigger(&mut connection, &sched.id, "manual", None, t0)
            .expect("claim");
        let claimed = match claim {
            ClaimOutcome::ReadyToLaunch(c) => c,
            other => panic!("expected ReadyToLaunch, got {other:?}"),
        };

        connection
            .execute(
                "INSERT INTO agent_sessions (id, project_id, provider, task, status)
                 VALUES ('sess-orph', 'proj-1', 'claudeCode', 'Nightly audit', 'orphaned')",
                [],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE scheduled_task_runs SET session_id = 'sess-orph' WHERE id = ?1",
                [&claimed.run.id],
            )
            .unwrap();

        let reconciled = reconcile_running_runs_in_connection(
            &mut connection,
            Utc.with_ymd_and_hms(2026, 12, 29, 10, 5, 0).unwrap(),
        )
        .expect("reconcile running");
        assert_eq!(reconciled.len(), 1);
        let runs = list_scheduled_task_runs_in_connection(&connection, &sched.id, 10).unwrap();
        assert_eq!(runs[0].status, "failed");
        assert!(runs[0].reason.contains("restarted"));

        // Disconnect project pauses schedule
        pause_schedules_for_project(&connection, "proj-1").expect("pause");
        let paused = read_scheduled_task_by_id(&connection, &sched.id).unwrap();
        assert!(!paused.enabled);
        assert_eq!(paused.next_run_at, None);

        // Triggering on disconnected project records failed run
        connection
            .execute("UPDATE projects SET connected = 0 WHERE id = 'proj-1'", [])
            .unwrap();
        let disconnected_claim = claim_schedule_trigger(
            &mut connection,
            &sched.id,
            "manual",
            None,
            Utc.with_ymd_and_hms(2026, 12, 29, 10, 6, 0).unwrap(),
        )
        .expect("disconnected claim");
        match disconnected_claim {
            ClaimOutcome::RecordedWithoutLaunch(run) => {
                assert_eq!(run.status, "failed");
                assert!(run.reason.contains("disconnected"));
            }
            other => panic!("expected failed run for disconnected project, got {other:?}"),
        }
    }
}
