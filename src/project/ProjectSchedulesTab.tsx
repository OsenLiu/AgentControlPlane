import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AttachmentPicker } from "../AttachmentPicker";
import { SlashCommand, SlashCommandMenu, useSlashCommandAutocomplete } from "../SlashCommandMenu";
import {
  AgentProvider,
  AgentProviderSettings,
  ANTHROPIC_MODEL_IDS,
  isProviderEnabled,
  ProjectReference,
  TASK_PROVIDER_META,
  TaskSettingHelp,
} from "./ProjectFeatureTabs";

export type ScheduleKind = "once" | "interval" | "cron";
export type OverlapPolicy = "skip" | "allow";
export type MisfirePolicy = "skip" | "run_once";
export type ScheduledRunStatus = "running" | "completed" | "failed" | "skipped";

export type ScheduledTask = {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  description: string;
  provider: AgentProvider;
  mode: "acceptEdits" | "auto";
  model: string;
  stepBudget: number;
  autoApprove: boolean;
  useWorktree: boolean;
  enabled: boolean;
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  scheduleSummary: string;
  timezone: string;
  overlapPolicy: OverlapPolicy;
  misfirePolicy: MisfirePolicy;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: ScheduledRunStatus | null;
  lastError: string;
  createdAt: string;
  updatedAt: string;
  attachmentPaths: string[];
};

export type ScheduledTaskRun = {
  id: string;
  scheduledTaskId: string;
  projectId: string;
  taskId: string | null;
  sessionId: string | null;
  triggerSource: "schedule" | "manual";
  status: ScheduledRunStatus;
  reason: string;
  scheduledFor: string | null;
  triggeredAt: string;
  finishedAt: string | null;
};

export type SchedulePreview = {
  summary: string;
  timezone: string;
  nextRuns: string[];
};

type ScheduledTaskInput = {
  projectId: string;
  title: string;
  description: string;
  provider: AgentProvider;
  mode: "acceptEdits" | "auto";
  model: string;
  stepBudget: number;
  autoApprove: boolean;
  useWorktree: boolean;
  enabled: boolean;
  scheduleKind: ScheduleKind;
  scheduleExpr: string;
  overlapPolicy: OverlapPolicy;
  misfirePolicy: MisfirePolicy;
  attachmentPaths: string[];
};

type IntervalUnit = "minutes" | "hours" | "days";

const CRON_PRESETS = [
  { label: "Daily 09:00", expr: "0 9 * * *" },
  { label: "Weekdays 09:00", expr: "0 9 * * 1-5" },
  { label: "Hourly", expr: "0 * * * *" },
  { label: "Weekly Mon 09:00", expr: "0 9 * * 1" },
] as const;

const RUN_STATUS_LABELS: Record<ScheduledRunStatus, string> = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  skipped: "Skipped",
};

function messageFromError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function formatLocalDateTime(value: string | null) {
  if (!value) return "—";
  const normalized = value.includes("T") || value.endsWith("Z")
    ? value
    : `${value.replace(" ", "T")}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function toDatetimeLocalValue(isoOrNow: string | null): string {
  const date = isoOrNow ? new Date(isoOrNow) : new Date(Date.now() + 60 * 60 * 1000);
  if (Number.isNaN(date.getTime())) {
    return toDatetimeLocalValue(null);
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function datetimeLocalToRfc3339(localValue: string): string {
  if (!localValue.trim()) return "";
  const parsed = new Date(localValue);
  if (Number.isNaN(parsed.getTime())) return localValue.trim();
  return parsed.toISOString();
}

function parseIntervalToUi(secondsExpr: string): { value: number; unit: IntervalUnit } {
  const seconds = Number.parseInt(secondsExpr, 10);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return { value: 30, unit: "minutes" };
  }
  if (seconds % 86_400 === 0) {
    return { value: seconds / 86_400, unit: "days" };
  }
  if (seconds % 3_600 === 0) {
    return { value: seconds / 3_600, unit: "hours" };
  }
  return { value: Math.max(1, Math.round(seconds / 60)), unit: "minutes" };
}

function intervalUiToSecondsExpr(value: number, unit: IntervalUnit): string {
  if (!Number.isFinite(value)) return "";
  const multiplier = unit === "days" ? 86_400 : unit === "hours" ? 3_600 : 60;
  return String(Math.round(value * multiplier));
}

export function ProjectSchedulesTab({
  project,
  providerSettings,
  onOpenTask,
  onOpenSession,
}: {
  project: ProjectReference;
  providerSettings: AgentProviderSettings;
  onOpenTask: (taskId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const [schedules, setSchedules] = useState<ScheduledTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [dialogTarget, setDialogTarget] = useState<ScheduledTask | "new" | null>(null);
  const [saving, setSaving] = useState(false);
  const [dialogError, setDialogError] = useState("");
  const [togglingId, setTogglingId] = useState("");
  const [runningNowId, setRunningNowId] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState("");
  const [deletingId, setDeletingId] = useState("");
  const [historyScheduleId, setHistoryScheduleId] = useState("");
  const [runs, setRuns] = useState<ScheduledTaskRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [runsError, setRunsError] = useState("");

  const loadSchedules = useCallback(async () => {
    setError("");
    try {
      const loaded = await invoke<ScheduledTask[]>("list_scheduled_tasks", {
        projectId: project.id,
      });
      setSchedules(loaded);
      setHistoryScheduleId((current) =>
        current && loaded.some((item) => item.id === current) ? current : "",
      );
    } catch (reason) {
      setError(messageFromError(reason));
    } finally {
      setLoading(false);
    }
  }, [project.id]);

  const loadRuns = useCallback(async (scheduledTaskId: string) => {
    setLoadingRuns(true);
    setRunsError("");
    try {
      const loaded = await invoke<ScheduledTaskRun[]>("list_scheduled_task_runs", {
        scheduledTaskId,
        limit: 20,
      });
      setRuns(loaded);
    } catch (reason) {
      setRunsError(messageFromError(reason));
    } finally {
      setLoadingRuns(false);
    }
  }, []);

  useEffect(() => {
    void loadSchedules();
  }, [loadSchedules]);

  useEffect(() => {
    if (!historyScheduleId) {
      setRuns([]);
      setRunsError("");
      return;
    }
    void loadRuns(historyScheduleId);
  }, [historyScheduleId, loadRuns]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<{ projectId?: string; scheduledTaskId?: string }>(
      "scheduled-tasks-updated",
      (event) => {
        if (disposed) return;
        if (event.payload?.projectId && event.payload.projectId !== project.id) return;
        void loadSchedules();
        if (historyScheduleId && (!event.payload?.scheduledTaskId || event.payload.scheduledTaskId === historyScheduleId)) {
          void loadRuns(historyScheduleId);
        }
      },
    )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((reason) => {
        if (!disposed) setError(messageFromError(reason));
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [historyScheduleId, loadRuns, loadSchedules, project.id]);

  async function saveSchedule(input: ScheduledTaskInput) {
    if (!dialogTarget) return;
    setSaving(true);
    setDialogError("");
    try {
      if (dialogTarget === "new") {
        await invoke<ScheduledTask>("create_scheduled_task", { input });
      } else {
        await invoke<ScheduledTask>("update_scheduled_task", {
          id: dialogTarget.id,
          input,
        });
      }
      setDialogTarget(null);
      await loadSchedules();
    } catch (reason) {
      setDialogError(messageFromError(reason));
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(schedule: ScheduledTask, enabled: boolean) {
    setTogglingId(schedule.id);
    setError("");
    try {
      await invoke<ScheduledTask>("set_scheduled_task_enabled", {
        id: schedule.id,
        enabled,
      });
      await loadSchedules();
    } catch (reason) {
      setError(messageFromError(reason));
    } finally {
      setTogglingId("");
    }
  }

  async function runNow(schedule: ScheduledTask) {
    setRunningNowId(schedule.id);
    setError("");
    try {
      await invoke<ScheduledTaskRun>("run_scheduled_task_now", { id: schedule.id });
      await loadSchedules();
      if (historyScheduleId === schedule.id) {
        await loadRuns(schedule.id);
      }
    } catch (reason) {
      setError(messageFromError(reason));
    } finally {
      setRunningNowId("");
    }
  }

  async function deleteSchedule(schedule: ScheduledTask) {
    setDeletingId(schedule.id);
    setError("");
    try {
      await invoke("delete_scheduled_task", { id: schedule.id });
      setConfirmDeleteId("");
      if (historyScheduleId === schedule.id) {
        setHistoryScheduleId("");
      }
      await loadSchedules();
    } catch (reason) {
      setError(messageFromError(reason));
    } finally {
      setDeletingId("");
    }
  }

  const enabledCount = schedules.filter((item) => item.enabled).length;
  const pausedCount = schedules.length - enabledCount;
  const historySchedule = schedules.find((item) => item.id === historyScheduleId) ?? null;

  return (
    <section className="project-feature project-schedules-feature" aria-label="Scheduled tasks">
      <header className="schedules-toolbar">
        <div className="schedules-toolbar-copy">
          <div className="schedules-title-row">
            <h2>Scheduled tasks</h2>
            <span className="schedules-stats" aria-label="Schedule counts">
              {enabledCount} active · {pausedCount} paused
            </span>
          </div>
          <p className="schedules-runtime-note">
            Schedules run locally while Agent Control Plane is open. Generated tasks and sessions stay in project history.
          </p>
        </div>
        <button
          className="project-feature-primary"
          type="button"
          onClick={() => {
            setDialogError("");
            setDialogTarget("new");
          }}
        >
          + New schedule
        </button>
      </header>

      {error && <p className="project-feature-error" role="alert">{error}</p>}

      {loading && schedules.length === 0 ? (
        <p className="project-feature-state" role="status">Loading scheduled tasks…</p>
      ) : schedules.length === 0 ? (
        <div className="schedules-empty-state">
          <span className="project-task-detail-mark" aria-hidden="true">◷</span>
          <h3>No scheduled tasks yet</h3>
          <p>
            Automate recurring reviews, dependency audits, or one-time follow-ups for {project.name}.
            Each run creates a tracked task and agent session.
          </p>
          <button
            className="project-feature-primary"
            type="button"
            onClick={() => {
              setDialogError("");
              setDialogTarget("new");
            }}
          >
            Create schedule
          </button>
        </div>
      ) : (
        <div className="schedules-list" role="list">
          {schedules.map((schedule) => {
            const providerMeta = TASK_PROVIDER_META[schedule.provider] ?? TASK_PROVIDER_META.copilot;
            const isHistoryOpen = historyScheduleId === schedule.id;
            return (
              <article
                className={`schedule-card ${schedule.enabled ? "" : "paused"} ${isHistoryOpen ? "history-selected" : ""}`}
                key={schedule.id}
                role="listitem"
              >
                <div className="schedule-card-main">
                  <label className="toggle schedule-toggle" title={schedule.enabled ? "Pause schedule" : "Enable schedule"}>
                    <input
                      type="checkbox"
                      aria-label={`Enable ${schedule.title}`}
                      checked={schedule.enabled}
                      disabled={togglingId === schedule.id}
                      onChange={(event) => void toggleEnabled(schedule, event.target.checked)}
                    />
                    <span />
                  </label>

                  <div className="schedule-card-copy">
                    <div className="schedule-card-title-row">
                      <h3>{schedule.title}</h3>
                      <span className={`schedule-state-pill ${schedule.enabled ? "enabled" : "paused"}`}>
                        {schedule.enabled ? "Active" : "Paused"}
                      </span>
                    </div>
                    <p className="schedule-card-summary">
                      <strong>{schedule.scheduleSummary}</strong>
                      <span className="schedule-card-tz">{schedule.timezone}</span>
                    </p>
                    <div className="schedule-card-tags">
                      <span className="schedule-tag">{providerMeta.shortLabel}</span>
                      <span className="schedule-tag">{schedule.model === "auto" ? "Auto model" : schedule.model}</span>
                      <span className="schedule-tag">{schedule.mode === "auto" ? "Auto permissions" : "Accept edits"}</span>
                      {schedule.useWorktree && <span className="schedule-tag accent">Worktree</span>}
                      {schedule.autoApprove && <span className="schedule-tag accent">Auto-approve</span>}
                    </div>
                  </div>

                  <div className="schedule-card-timing">
                    <div>
                      <span className="schedule-meta-label">Next run</span>
                      <strong className="schedule-meta-value">
                        {schedule.nextRunAt
                          ? formatLocalDateTime(schedule.nextRunAt)
                          : schedule.enabled
                            ? "Not scheduled"
                            : "Paused"}
                      </strong>
                    </div>
                    <div>
                      <span className="schedule-meta-label">Last run</span>
                      <div className="schedule-last-run-row">
                        <strong className="schedule-meta-value">
                          {schedule.lastRunAt ? formatLocalDateTime(schedule.lastRunAt) : "Never"}
                        </strong>
                        {schedule.lastStatus && (
                          <span className={`schedule-run-badge status-${schedule.lastStatus}`}>
                            {RUN_STATUS_LABELS[schedule.lastStatus]}
                          </span>
                        )}
                      </div>
                      {schedule.lastError && (
                        <p className="schedule-last-error" title={schedule.lastError}>
                          {schedule.lastError}
                        </p>
                      )}
                    </div>
                  </div>
                </div>

                <div className="schedule-card-actions">
                  <button
                    className="project-feature-button"
                    type="button"
                    disabled={runningNowId === schedule.id}
                    onClick={() => void runNow(schedule)}
                  >
                    {runningNowId === schedule.id ? "Starting…" : "Run now"}
                  </button>
                  <button
                    className="project-feature-button"
                    type="button"
                    onClick={() => {
                      setDialogError("");
                      setDialogTarget(schedule);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    className={`project-feature-button ${isHistoryOpen ? "active" : ""}`}
                    type="button"
                    aria-expanded={isHistoryOpen}
                    onClick={() => setHistoryScheduleId(isHistoryOpen ? "" : schedule.id)}
                  >
                    History
                  </button>
                  {confirmDeleteId === schedule.id ? (
                    <div className="project-task-confirm">
                      <span>Delete schedule?</span>
                      <button
                        className="project-feature-danger"
                        type="button"
                        disabled={deletingId === schedule.id}
                        onClick={() => void deleteSchedule(schedule)}
                      >
                        {deletingId === schedule.id ? "Deleting…" : "Confirm delete"}
                      </button>
                      <button
                        className="project-feature-button"
                        type="button"
                        disabled={deletingId === schedule.id}
                        onClick={() => setConfirmDeleteId("")}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      className="project-feature-quiet"
                      type="button"
                      onClick={() => setConfirmDeleteId(schedule.id)}
                    >
                      Delete
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {historySchedule && (
        <section className="schedule-history-panel" aria-label={`Run history for ${historySchedule.title}`}>
          <header className="schedule-history-header">
            <div>
              <p className="project-feature-eyebrow">RUN HISTORY</p>
              <h3>{historySchedule.title}</h3>
            </div>
            <div className="schedule-history-header-actions">
              <button
                className="project-feature-button"
                type="button"
                disabled={loadingRuns}
                onClick={() => void loadRuns(historySchedule.id)}
              >
                {loadingRuns ? "Refreshing…" : "Refresh"}
              </button>
              <button
                className="project-feature-quiet"
                type="button"
                onClick={() => setHistoryScheduleId("")}
              >
                Close
              </button>
            </div>
          </header>

          {runsError && <p className="project-feature-error" role="alert">{runsError}</p>}

          {loadingRuns && runs.length === 0 ? (
            <p className="project-feature-state" role="status">Loading run history…</p>
          ) : runs.length === 0 ? (
            <p className="schedule-history-empty">
              No runs recorded yet. Use <strong>Run now</strong> to verify this schedule immediately.
            </p>
          ) : (
            <div className="schedule-runs-list">
              {runs.map((run) => (
                <div className="schedule-run-row" key={run.id}>
                  <div className="schedule-run-copy">
                    <div className="schedule-run-badges">
                      <span className={`schedule-run-badge status-${run.status}`}>
                        {RUN_STATUS_LABELS[run.status]}
                      </span>
                      <span className="schedule-trigger-badge">
                        {run.triggerSource === "manual" ? "Manual" : "Schedule"}
                      </span>
                      <time>{formatLocalDateTime(run.triggeredAt)}</time>
                    </div>
                    {run.reason && <p className="schedule-run-reason">{run.reason}</p>}
                  </div>
                  <div className="schedule-run-links">
                    {run.taskId && (
                      <button
                        className="project-feature-button"
                        type="button"
                        onClick={() => onOpenTask(run.taskId!)}
                      >
                        Open task
                      </button>
                    )}
                    {run.sessionId && (
                      <button
                        className="project-feature-button"
                        type="button"
                        onClick={() => onOpenSession(run.sessionId!)}
                      >
                        Open session
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {dialogTarget && (
        <ScheduleDialog
          initial={dialogTarget === "new" ? null : dialogTarget}
          projectId={project.id}
          providerSettings={providerSettings}
          saving={saving}
          error={dialogError}
          onClose={() => {
            setDialogTarget(null);
            setDialogError("");
          }}
          onSave={(input) => void saveSchedule(input)}
        />
      )}
    </section>
  );
}

function ScheduleDialog({
  initial,
  projectId,
  providerSettings,
  saving,
  error,
  onClose,
  onSave,
}: {
  initial: ScheduledTask | null;
  projectId: string;
  providerSettings: AgentProviderSettings;
  saving: boolean;
  error: string;
  onClose: () => void;
  onSave: (input: ScheduledTaskInput) => void;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const briefRef = useRef<HTMLTextAreaElement | null>(null);
  const [title, setTitle] = useState(initial?.title ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [provider, setProvider] = useState<AgentProvider>(
    initial?.provider ?? providerSettings.defaultProvider,
  );
  const [mode, setMode] = useState<"acceptEdits" | "auto">(initial?.mode ?? "acceptEdits");
  const initialModel = initial?.model ?? "auto";
  const initialModelChoice = initialModel === "auto"
    ? "auto"
    : provider === "claudeCode" && !ANTHROPIC_MODEL_IDS.has(initialModel) && /^(gpt-|gemini-|mai-|grok-|kimi-)/i.test(initialModel)
      ? "auto"
      : TASK_PROVIDER_META[provider].modelIds.has(initialModel) || (provider === "claudeCode" && initialModel.startsWith("claude-"))
        ? initialModel
        : "custom";
  const [modelChoice, setModelChoice] = useState(initialModelChoice);
  const [customModel, setCustomModel] = useState(initialModelChoice === "custom" ? initialModel : "");
  const [stepBudget, setStepBudget] = useState(initial?.stepBudget ?? 30);
  const [autoApprove, setAutoApprove] = useState(initial?.autoApprove ?? false);
  const [useWorktree, setUseWorktree] = useState(initial?.useWorktree ?? false);
  const [attachmentPaths, setAttachmentPaths] = useState(initial?.attachmentPaths ?? []);
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);

  const [scheduleKind, setScheduleKind] = useState<ScheduleKind>(initial?.scheduleKind ?? "cron");
  const [onceLocalInput, setOnceLocalInput] = useState(() =>
    initial?.scheduleKind === "once"
      ? toDatetimeLocalValue(initial.scheduleExpr)
      : toDatetimeLocalValue(null),
  );
  const initialInterval = parseIntervalToUi(
    initial?.scheduleKind === "interval" ? initial.scheduleExpr : "1800",
  );
  const [intervalValue, setIntervalValue] = useState(initialInterval.value);
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>(initialInterval.unit);
  const [cronExpr, setCronExpr] = useState(
    initial?.scheduleKind === "cron" ? initial.scheduleExpr : "0 9 * * 1-5",
  );
  const [overlapPolicy, setOverlapPolicy] = useState<OverlapPolicy>(initial?.overlapPolicy ?? "skip");
  const [misfirePolicy, setMisfirePolicy] = useState<MisfirePolicy>(initial?.misfirePolicy ?? "skip");

  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [providerSlashCommands, setProviderSlashCommands] = useState<SlashCommand[]>([]);

  const scheduleExpr = scheduleKind === "once"
    ? datetimeLocalToRfc3339(onceLocalInput)
    : scheduleKind === "interval"
      ? intervalUiToSecondsExpr(intervalValue, intervalUnit)
      : cronExpr.trim();

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && !saving) onClose();
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose, saving]);

  useEffect(() => {
    void invoke<SlashCommand[]>("get_provider_slash_commands", { provider })
      .then((loaded) => setProviderSlashCommands(Array.isArray(loaded) ? loaded : []))
      .catch(() => setProviderSlashCommands([]));
  }, [provider]);

  useEffect(() => {
    if (!scheduleExpr) {
      setPreview(null);
      setPreviewError("Enter a valid schedule.");
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      void invoke<SchedulePreview>("preview_schedule_runs", {
        scheduleKind,
        scheduleExpr,
        count: 3,
      })
        .then((result) => {
          if (cancelled) return;
          setPreview(result);
          setPreviewError("");
        })
        .catch((reason) => {
          if (cancelled) return;
          setPreview(null);
          setPreviewError(messageFromError(reason));
        })
        .finally(() => {
          if (!cancelled) setPreviewLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scheduleKind, scheduleExpr]);

  const briefSlash = useSlashCommandAutocomplete({
    commands: providerSlashCommands,
    value: description,
    onChange: setDescription,
    disabled: saving,
    inputRef: briefRef,
  });

  function chooseProvider(nextProvider: AgentProvider) {
    setProvider(nextProvider);
    if (
      modelChoice !== "auto" &&
      modelChoice !== "custom" &&
      !TASK_PROVIDER_META[nextProvider].modelIds.has(modelChoice)
    ) {
      setModelChoice("auto");
      setCustomModel("");
    }
  }

  const model = modelChoice === "custom" ? customModel.trim() : modelChoice;
  const providerMeta = TASK_PROVIDER_META[provider];
  const valid =
    title.trim().length > 0 &&
    description.trim().length > 0 &&
    model.length > 0 &&
    model.length <= 120 &&
    Number.isSafeInteger(stepBudget) &&
    stepBudget >= 1 &&
    scheduleExpr.length > 0 &&
    (!enabled || !previewError);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid) return;
    onSave({
      projectId,
      title,
      description,
      provider,
      mode,
      model,
      stepBudget,
      autoApprove,
      useWorktree,
      enabled,
      scheduleKind,
      scheduleExpr,
      overlapPolicy,
      misfirePolicy,
      attachmentPaths,
    });
  }

  return (
    <div
      className="task-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="task-dialog schedule-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="schedule-dialog-title"
      >
        <header className="task-dialog-header">
          <h2 id="schedule-dialog-title">{initial ? "Edit schedule" : "New schedule"}</h2>
          <button className="project-feature-quiet" type="button" disabled={saving} onClick={onClose}>
            Close
          </button>
        </header>

        <form onSubmit={submit}>
          <fieldset className="task-agent-picker">
            <legend>Agent</legend>
            <div className="task-agent-options">
              {([
                { id: "copilot", title: "GitHub Copilot", subtitle: "Copilot CLI", enabled: providerSettings.copilotEnabled },
                { id: "claudeCode", title: "Claude Code", subtitle: "Claude Code CLI", enabled: providerSettings.claudeCodeEnabled },
                { id: "antigravity", title: "Antigravity", subtitle: "Antigravity CLI", enabled: Boolean(providerSettings.antigravityEnabled) },
              ] as const).map((agent) => (
                <label
                  className={`task-agent-option ${provider === agent.id ? "selected" : ""}`}
                  key={agent.id}
                >
                  <input
                    type="radio"
                    name="schedule-task-provider"
                    value={agent.id}
                    checked={provider === agent.id}
                    onChange={() => chooseProvider(agent.id)}
                  />
                  <span className={`task-agent-mark ${agent.id}`} aria-hidden="true">
                    {TASK_PROVIDER_META[agent.id].mark}
                  </span>
                  <span className="task-agent-copy">
                    <strong>{agent.title}</strong>
                    <small>{agent.subtitle}</small>
                  </span>
                  {agent.id === providerSettings.defaultProvider && (
                    <span className="task-agent-default">Default</span>
                  )}
                  <span className={`task-agent-availability ${agent.enabled ? "enabled" : ""}`}>
                    {agent.enabled ? "Enabled" : "Not enabled"}
                  </span>
                </label>
              ))}
            </div>
            <p className="task-agent-help" role="note">
              {isProviderEnabled(provider, providerSettings)
                ? `Each run will use ${providerMeta.cliLabel}.`
                : `${providerMeta.cliLabel} is currently disabled in Settings → Integrations. Enable it before this schedule runs.`}
            </p>
          </fieldset>

          <label className="task-dialog-field">
            <span>Schedule title</span>
            <input
              autoFocus
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="e.g. Daily dependency audit"
            />
          </label>

          <label className="task-dialog-field">
            <span>Task prompt</span>
            <div className="slash-command-anchor">
              <SlashCommandMenu
                isOpen={briefSlash.isOpen}
                commands={briefSlash.filteredCommands}
                activeIndex={briefSlash.activeIndex}
                onSelect={briefSlash.selectCommand}
                onHover={briefSlash.setActiveIndex}
              />
              <textarea
                ref={briefRef}
                required
                maxLength={20_000}
                rows={4}
                value={description}
                onChange={(event) => briefSlash.handleChange(event.currentTarget.value)}
                onKeyDown={briefSlash.handleKeyDown}
                placeholder="What should the agent do each time this schedule runs?"
              />
            </div>
          </label>

          <div className="task-dialog-field">
            <span>Attachments</span>
            <AttachmentPicker
              paths={attachmentPaths}
              onChange={setAttachmentPaths}
              disabled={saving}
            />
          </div>

          <section className="schedule-config-box" aria-label="Schedule timing">
            <div className="schedule-kind-tabs" role="radiogroup" aria-label="Schedule type">
              {([
                { id: "once", label: "One-time" },
                { id: "interval", label: "Interval" },
                { id: "cron", label: "Cron" },
              ] as const).map((option) => (
                <label
                  key={option.id}
                  className={`schedule-kind-option ${scheduleKind === option.id ? "active" : ""}`}
                >
                  <input
                    type="radio"
                    name="schedule-kind"
                    value={option.id}
                    checked={scheduleKind === option.id}
                    onChange={() => setScheduleKind(option.id)}
                  />
                  <span>{option.label}</span>
                </label>
              ))}
            </div>

            {scheduleKind === "once" && (
              <label className="task-dialog-field">
                <span>Run date and time (local time)</span>
                <input
                  type="datetime-local"
                  required
                  value={onceLocalInput}
                  onChange={(event) => setOnceLocalInput(event.target.value)}
                />
              </label>
            )}

            {scheduleKind === "interval" && (
              <div className="schedule-interval-row">
                <label className="task-dialog-field">
                  <span>Every</span>
                  <input
                    type="number"
                    min={1}
                    step={1}
                    required
                    value={intervalValue}
                    onChange={(event) => setIntervalValue(Number(event.target.value))}
                    aria-label="Interval value"
                  />
                </label>
                <label className="task-dialog-field">
                  <span>Unit</span>
                  <select
                    value={intervalUnit}
                    onChange={(event) => setIntervalUnit(event.target.value as IntervalUnit)}
                    aria-label="Interval unit"
                  >
                    <option value="minutes">Minutes</option>
                    <option value="hours">Hours</option>
                    <option value="days">Days</option>
                  </select>
                </label>
              </div>
            )}

            {scheduleKind === "cron" && (
              <div className="schedule-cron-section">
                <div className="schedule-cron-presets" aria-label="Cron presets">
                  {CRON_PRESETS.map((preset) => (
                    <button
                      key={preset.expr}
                      type="button"
                      className={`schedule-preset-btn ${cronExpr.trim() === preset.expr ? "active" : ""}`}
                      onClick={() => setCronExpr(preset.expr)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <label className="task-dialog-field">
                  <span>Cron expression (min hour dom month dow)</span>
                  <input
                    type="text"
                    required
                    value={cronExpr}
                    onChange={(event) => setCronExpr(event.target.value)}
                    placeholder="0 9 * * 1-5"
                    aria-label="Cron expression"
                  />
                </label>
              </div>
            )}

            <div className="schedule-preview-box" aria-live="polite">
              <div className="schedule-preview-header">
                <strong>Upcoming runs</strong>
                {preview && <span>{preview.timezone}</span>}
              </div>
              {previewLoading && !preview && !previewError ? (
                <p className="schedule-preview-status">Validating schedule…</p>
              ) : previewError ? (
                <p className="project-feature-error" role="alert">{previewError}</p>
              ) : preview ? (
                <>
                  <p className="schedule-preview-summary">{preview.summary}</p>
                  <ol className="schedule-preview-list">
                    {preview.nextRuns.map((runTime) => (
                      <li key={runTime}>{formatLocalDateTime(runTime)}</li>
                    ))}
                  </ol>
                </>
              ) : null}
            </div>
          </section>

          <div className="task-dialog-setting">
            <label htmlFor="schedule-mode">Mode</label>
            <TaskSettingHelp
              label="Mode"
              text="Accept edits approves file edits automatically while asking before other tools run. Auto approves all tool permissions."
            />
            <select
              id="schedule-mode"
              value={mode}
              onChange={(event) => setMode(event.target.value as "acceptEdits" | "auto")}
            >
              <option value="acceptEdits">Accept edits</option>
              <option value="auto">Auto</option>
            </select>
          </div>

          <div className="task-dialog-setting">
            <label htmlFor="schedule-model">Model</label>
            <TaskSettingHelp label="Model" text={providerMeta.modelHelp} />
            <select
              id="schedule-model"
              value={modelChoice}
              onChange={(event) => setModelChoice(event.target.value)}
            >
              <option value="auto">Auto (default)</option>
              {providerMeta.modelGroups.map(({ provider: groupProvider, models }) => (
                <optgroup key={groupProvider} label={groupProvider}>
                  {models.map(({ id, label }) => (
                    <option key={id} value={id}>{label}</option>
                  ))}
                </optgroup>
              ))}
              <option value="custom">Custom model ID…</option>
            </select>
            {modelChoice === "custom" && (
              <input
                className="task-dialog-custom-model"
                required
                maxLength={120}
                value={customModel}
                onChange={(event) => setCustomModel(event.target.value)}
                placeholder={providerMeta.customModelPlaceholder}
                aria-label={providerMeta.customModelAriaLabel}
              />
            )}
          </div>

          <div className="task-dialog-setting">
            <label htmlFor="schedule-step-budget">Step budget</label>
            <TaskSettingHelp
              label="Step budget"
              text="Maximum number of agent replies per triggered task session."
            />
            <input
              id="schedule-step-budget"
              type="number"
              min={1}
              step={1}
              required
              value={stepBudget}
              onChange={(event) => setStepBudget(Number(event.target.value))}
            />
          </div>

          <div className="task-dialog-setting task-dialog-checkbox-setting">
            <label htmlFor="schedule-auto-approve">Auto-approve</label>
            <TaskSettingHelp
              label="Auto-approve"
              text="Automatically mark each triggered task done when the agent reports completion and checks pass."
            />
            <input
              id="schedule-auto-approve"
              type="checkbox"
              checked={autoApprove}
              onChange={(event) => setAutoApprove(event.target.checked)}
            />
          </div>

          <div className="task-dialog-setting task-dialog-checkbox-setting">
            <label htmlFor="schedule-use-worktree">Run in a new Git worktree</label>
            <TaskSettingHelp
              label="Git worktree"
              text="Creates an isolated Git worktree for each triggered run so scheduled work does not conflict with your working tree."
            />
            <input
              id="schedule-use-worktree"
              type="checkbox"
              checked={useWorktree}
              onChange={(event) => setUseWorktree(event.target.checked)}
            />
          </div>

          <div className="task-dialog-setting">
            <label htmlFor="schedule-overlap-policy">Overlap policy</label>
            <TaskSettingHelp
              label="Overlap policy"
              text="Controls what happens if the previous scheduled run is still active when the next run is due."
            />
            <select
              id="schedule-overlap-policy"
              value={overlapPolicy}
              onChange={(event) => setOverlapPolicy(event.target.value as OverlapPolicy)}
            >
              <option value="skip">Skip if previous run is still active</option>
              <option value="allow">Allow overlapping runs</option>
            </select>
          </div>

          {overlapPolicy === "allow" && !useWorktree && (
            <p className="schedule-warning-note" role="note">
              Warning: Allowing overlapping runs without a Git worktree can cause file and Git conflicts in the same workspace.
            </p>
          )}

          <div className="task-dialog-setting">
            <label htmlFor="schedule-misfire-policy">Missed run policy</label>
            <TaskSettingHelp
              label="Missed run policy"
              text="Controls what happens when Agent Control Plane reopens after a scheduled run time was missed."
            />
            <select
              id="schedule-misfire-policy"
              value={misfirePolicy}
              onChange={(event) => setMisfirePolicy(event.target.value as MisfirePolicy)}
            >
              <option value="skip">Skip missed runs while app was closed</option>
              <option value="run_once">Run once on restart if missed</option>
            </select>
          </div>

          <div className="task-dialog-setting task-dialog-checkbox-setting">
            <label htmlFor="schedule-enabled">Schedule enabled</label>
            <span />
            <input
              id="schedule-enabled"
              type="checkbox"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
          </div>

          {error && <p className="project-feature-error" role="alert">{error}</p>}

          <footer className="task-dialog-actions">
            <button className="project-feature-button" type="button" disabled={saving} onClick={onClose}>
              Cancel
            </button>
            <button className="project-feature-primary" type="submit" disabled={saving || !valid}>
              {saving ? "Saving…" : initial ? "Save schedule" : "Create schedule"}
            </button>
          </footer>
        </form>
      </section>
    </div>
  );
}
