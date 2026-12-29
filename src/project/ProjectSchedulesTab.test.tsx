import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { ProjectSchedulesTab, ScheduledTask, ScheduledTaskRun } from "./ProjectSchedulesTab";

const eventHandlers = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    eventHandlers.handlers.set(name, handler);
    return () => eventHandlers.handlers.delete(name);
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);

const project = { id: "/work/demo", name: "demo" };
const providerSettings = {
  copilotEnabled: true,
  claudeCodeEnabled: true,
  antigravityEnabled: false,
  defaultProvider: "claudeCode" as const,
  jiraConfigured: false,
};

function makeSchedule(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "sched-1",
    projectId: project.id,
    projectName: project.name,
    title: "Weekday morning audit",
    description: "Run tests and report regressions.",
    provider: "claudeCode",
    mode: "acceptEdits",
    model: "auto",
    stepBudget: 30,
    autoApprove: false,
    useWorktree: true,
    enabled: true,
    scheduleKind: "cron",
    scheduleExpr: "0 9 * * 1-5",
    scheduleSummary: "Every weekday at 09:00",
    timezone: "Local (UTC+08:00)",
    overlapPolicy: "skip",
    misfirePolicy: "skip",
    nextRunAt: "2026-12-30T01:00:00Z",
    lastRunAt: "2026-12-29T01:00:00Z",
    lastStatus: "completed",
    lastError: "",
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-29T01:00:00Z",
    attachmentPaths: [],
    ...overrides,
  };
}

beforeEach(() => {
  eventHandlers.handlers.clear();
  invokeMock.mockReset();
});

describe("ProjectSchedulesTab", () => {
  it("renders empty state and creates a schedule with mode switching and live preview", async () => {
    const created = makeSchedule({ id: "sched-new", title: "Hourly check", scheduleKind: "interval", scheduleExpr: "3600", scheduleSummary: "Every hour" });
    let schedules: ScheduledTask[] = [];

    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_scheduled_tasks") return schedules;
      if (command === "get_provider_slash_commands") return [];
      if (command === "preview_schedule_runs") {
        const { scheduleKind, scheduleExpr } = args as { scheduleKind: string; scheduleExpr: string };
        if (scheduleKind === "cron" && scheduleExpr === "bad cron") {
          throw new Error("Cron expression must have exactly 5 fields.");
        }
        return {
          summary: scheduleKind === "interval" ? "Every 2 hours" : "Every weekday at 09:00",
          timezone: "Local (UTC+08:00)",
          nextRuns: [
            "2026-12-30T01:00:00Z",
            "2026-12-31T01:00:00Z",
            "2027-01-01T01:00:00Z",
          ],
        };
      }
      if (command === "create_scheduled_task") {
        schedules = [created];
        return created;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    render(
      <ProjectSchedulesTab
        project={project}
        providerSettings={providerSettings}
        onOpenTask={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );

    expect(await screen.findByText("No scheduled tasks yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create schedule" }));

    const dialog = screen.getByRole("dialog", { name: "New schedule" });
    fireEvent.change(within(dialog).getByLabelText("Schedule title"), {
      target: { value: "Hourly check" },
    });
    fireEvent.change(within(dialog).getByLabelText("Task prompt"), {
      target: { value: "Verify build health." },
    });

    // Invalid cron shows validation error from preview_schedule_runs
    fireEvent.change(within(dialog).getByLabelText("Cron expression"), {
      target: { value: "bad cron" },
    });
    expect(await within(dialog).findByText("Cron expression must have exactly 5 fields.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Create schedule" })).toBeDisabled();

    // Switch to One-time and then Interval
    fireEvent.click(within(dialog).getByLabelText("One-time"));
    expect(within(dialog).getByLabelText("Run date and time (local time)")).toBeTruthy();

    fireEvent.click(within(dialog).getByLabelText("Interval"));
    fireEvent.change(within(dialog).getByLabelText("Interval value"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Interval unit"), { target: { value: "hours" } });

    await waitFor(() => {
      expect(within(dialog).getByText("Every 2 hours")).toBeTruthy();
    });

    // Overlap allow without worktree displays warning
    fireEvent.change(within(dialog).getByLabelText("Overlap policy"), { target: { value: "allow" } });
    expect(within(dialog).getByText(/without a Git worktree can cause file and Git conflicts/i)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Create schedule" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "create_scheduled_task",
        expect.objectContaining({
          input: expect.objectContaining({
            projectId: project.id,
            title: "Hourly check",
            description: "Verify build health.",
            scheduleKind: "interval",
            scheduleExpr: "7200",
            overlapPolicy: "allow",
          }),
        }),
      );
    });

    expect(await screen.findByText("Hourly check")).toBeTruthy();
  });

  it("supports toggle, edit, run now, history navigation, delete, and live event refresh", async () => {
    let schedules = [makeSchedule()];
    const runs: ScheduledTaskRun[] = [
      {
        id: "srun-1",
        scheduledTaskId: "sched-1",
        projectId: project.id,
        taskId: "task-99",
        sessionId: "sess-42",
        triggerSource: "manual",
        status: "completed",
        reason: "All checks passed.",
        scheduledFor: null,
        triggeredAt: "2026-12-29T10:00:00Z",
        finishedAt: "2026-12-29T10:05:00Z",
      },
    ];

    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_scheduled_tasks") return schedules;
      if (command === "get_provider_slash_commands") return [];
      if (command === "preview_schedule_runs") {
        return {
          summary: "Every day at 09:00",
          timezone: "Local (UTC+08:00)",
          nextRuns: ["2026-12-30T01:00:00Z"],
        };
      }
      if (command === "set_scheduled_task_enabled") {
        const { enabled } = args as { id: string; enabled: boolean };
        schedules = [makeSchedule({ enabled, nextRunAt: enabled ? "2026-12-30T01:00:00Z" : null })];
        return schedules[0];
      }
      if (command === "update_scheduled_task") {
        const { input } = args as { id: string; input: { title: string } };
        schedules = [makeSchedule({ title: input.title })];
        return schedules[0];
      }
      if (command === "run_scheduled_task_now") return runs[0];
      if (command === "list_scheduled_task_runs") return runs;
      if (command === "delete_scheduled_task") {
        schedules = [];
        return undefined;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    const onOpenTask = vi.fn();
    const onOpenSession = vi.fn();

    render(
      <ProjectSchedulesTab
        project={project}
        providerSettings={providerSettings}
        onOpenTask={onOpenTask}
        onOpenSession={onOpenSession}
      />,
    );

    expect(await screen.findByText("Weekday morning audit")).toBeTruthy();
    expect(screen.getByText("1 active · 0 paused")).toBeTruthy();

    // Toggle pause
    fireEvent.click(screen.getByRole("checkbox", { name: "Enable Weekday morning audit" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("set_scheduled_task_enabled", {
        id: "sched-1",
        enabled: false,
      });
    });
    expect(await screen.findByText("0 active · 1 paused")).toBeTruthy();

    // Edit schedule
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const editDialog = screen.getByRole("dialog", { name: "Edit schedule" });
    fireEvent.change(within(editDialog).getByLabelText("Schedule title"), {
      target: { value: "Daily morning audit" },
    });
    fireEvent.click(within(editDialog).getByRole("button", { name: "Daily 09:00" }));
    await waitFor(() => {
      expect(within(editDialog).getByText("Every day at 09:00")).toBeTruthy();
    });
    fireEvent.click(within(editDialog).getByRole("button", { name: "Save schedule" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "update_scheduled_task",
        expect.objectContaining({ id: "sched-1" }),
      );
    });
    expect(await screen.findByText("Daily morning audit")).toBeTruthy();

    // Run now
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("run_scheduled_task_now", { id: "sched-1" });
    });

    // History panel & Open task / Open session
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(await screen.findByText("All checks passed.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open task" }));
    expect(onOpenTask).toHaveBeenCalledWith("task-99");
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-42");

    // Event-driven refresh
    schedules = [makeSchedule({ title: "Refreshed by event" })];
    const handler = eventHandlers.handlers.get("scheduled-tasks-updated");
    expect(handler).toBeDefined();
    await act(async () => {
      handler?.({ payload: { projectId: project.id, scheduledTaskId: "sched-1" } });
    });
    expect(await screen.findAllByText("Refreshed by event")).toHaveLength(2);

    // Delete with confirmation
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("delete_scheduled_task", { id: "sched-1" });
    });
    expect(await screen.findByText("No scheduled tasks yet")).toBeTruthy();
  });
});
