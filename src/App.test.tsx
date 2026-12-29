import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, requestPermission } from "@tauri-apps/plugin-notification";
import App, { getGreetingForLocalTime } from "./App";
import { ProjectDiffsTab, ProjectTasksTab } from "./project/ProjectFeatureTabs";
import { OpenTaskInVSCodeButton } from "./project/OpenTaskInVSCodeButton";

const testNotificationEvents = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
  actionHandlers: [] as Array<(event: {
    actionId: string;
    notification: { extra: Record<string, unknown> } | null;
  }) => void>,
  windowShow: vi.fn(async () => undefined),
  windowSetFocus: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    testNotificationEvents.handlers.set(name, handler);
    return () => testNotificationEvents.handlers.delete(name);
  }),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    show: testNotificationEvents.windowShow,
    setFocus: testNotificationEvents.windowSetFocus,
  }),
}));

vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => "granted"),
  onAction: vi.fn(async (handler: (event: {
    actionId: string;
    notification: { extra: Record<string, unknown> } | null;
  }) => void) => {
    testNotificationEvents.actionHandlers.push(handler);
    return { unregister: vi.fn() };
  }),
}));

const invokeMock = vi.mocked(invoke);

const settings = {
  copilot: { enabled: false },
  gemini: { enabled: false },
  claudeCode: { enabled: true },
  antigravity: { enabled: false },
  githubUsername: "",
  githubAuthMethod: "token" as const,
  githubTokenConfigured: false,
  jiraEmail: "",
  jiraTokenConfigured: false,
  defaultProvider: "claudeCode" as const,
  transcriptFontSize: 16,
  uiFontScale: 100,
  notificationsEnabled: true,
  attentionNotificationsEnabled: true,
  taskCompletionNotificationsEnabled: true,
};

beforeEach(() => {
  vi.mocked(open).mockReset();
  vi.mocked(isPermissionGranted).mockReset().mockResolvedValue(true);
  vi.mocked(requestPermission).mockReset().mockResolvedValue("granted");
  testNotificationEvents.windowShow.mockReset().mockResolvedValue(undefined);
  testNotificationEvents.windowSetFocus.mockReset().mockResolvedValue(undefined);
  testNotificationEvents.handlers.clear();
  testNotificationEvents.actionHandlers.length = 0;
  invokeMock.mockImplementation(async (command) => {
    if (command === "get_current_username") return "Test User";
    if (command === "list_projects") return [];
    if (command === "list_agent_sessions") return [];
    if (command === "get_pending_session_permission") return null;
    if (command === "load_settings") return settings;
    if (command === "send_system_notification") return undefined;
    if (command === "send_test_notification") return undefined;
    if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
    if (command === "get_project_diff") return { branch: "main", changedFiles: [], diff: "", truncated: false };
    if (command === "list_project_terminals") return [];
    if (command === "get_project_pipelines") return {
      repository: null,
      configured: false,
      error: "GitHub Actions are available for projects with a GitHub origin remote.",
      runs: [],
    };
    if (command === "get_project_dependencies") return { manifests: [], dependencies: [], errors: [] };
    if (command === "list_project_skills") return { global: [], project: [], errors: [] };
    throw new Error(`Unexpected command: ${command}`);
  });

});

describe("App", () => {
  it.each([
    [4, "Good evening"],
    [5, "Good morning"],
    [11, "Good morning"],
    [12, "Good afternoon"],
    [16, "Good afternoon"],
    [17, "Good evening"],
    [23, "Good evening"],
  ])("uses the local hour %i for the greeting", (hour, expected) => {
    expect(getGreetingForLocalTime(new Date(2026, 10, 12, hour))).toBe(expected);
  });

  it("loads the empty dashboard state", async () => {
    render(<App />);

    expect(await screen.findByText("No projects connected yet. Add a local folder to get started.")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: /Good (morning|afternoon|evening), Test User/ })).toBeTruthy();
    expect(screen.getByText(/^v\d+\.\d+\.\d+$/)).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("list_projects");
    expect(invokeMock).toHaveBeenCalledWith("load_settings");
    expect(invokeMock).toHaveBeenCalledWith("get_current_username");
  });

  it("confirms removing a project from the app without deleting its files", async () => {
    const project = {
      id: "/work/website", name: "website", path: "/work/website", branch: "main",
      currentCommit: "abcdef0", gitState: "clean", looping: false, agentTaskCreation: false,
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_projects") return [project];
      if (command === "remove_project") return undefined;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Projects" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove website from app" }));
    expect(screen.getByText(/files.*will not be deleted/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(invokeMock).not.toHaveBeenCalledWith("remove_project", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "Remove website from app" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove project" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("remove_project", { projectId: project.id }));
    expect(await screen.findByText("No projects connected yet")).toBeTruthy();
  });

  it("keeps the project and confirmation visible when removal fails", async () => {
    const project = {
      id: "/work/website", name: "website", path: "/work/website", branch: "main",
      currentCommit: "abcdef0", gitState: "clean", looping: false, agentTaskCreation: false,
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_projects") return [project];
      if (command === "remove_project") throw new Error("Stop active sessions first.");
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Projects" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove website from app" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove project" }));
    const dialog = screen.getByRole("dialog", { name: "Remove website?" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Stop active sessions first.");
    expect(screen.getByRole("button", { name: "Remove website from app", hidden: true })).toBeTruthy();
  });

  it("omits the username from the greeting when it is unavailable", async () => {
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "get_current_username") return null;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);

    expect(await screen.findByRole("heading", { name: /^Good (morning|afternoon|evening)\s*✦$/ })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("get_current_username");
  });

  it("calculates dashboard pipeline health from recent completed workflow runs", async () => {
    const project = {
      id: "/work/website",
      name: "website",
      path: "/work/website",
      branch: "main",
      currentCommit: "abcdef0",
      gitState: "clean" as const,
      looping: false,
      agentTaskCreation: false,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [project];
      if (command === "list_agent_sessions") return [];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return settings;
      if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
      if (command === "get_project_pipelines") return {
        repository: "owner/website",
        configured: true,
        error: null,
        runs: [
          { id: "1", name: "CI", status: "completed", conclusion: "success", branch: "main", url: "", createdAt: "2026-07-01T00:00:00Z", updatedAt: "2026-07-01T00:01:00Z" },
          { id: "2", name: "CI", status: "completed", conclusion: "failure", branch: "main", url: "", createdAt: "2026-07-02T00:00:00Z", updatedAt: "2026-07-02T00:01:00Z" },
          { id: "3", name: "CI", status: "completed", conclusion: "success", branch: "main", url: "", createdAt: "2026-07-03T00:00:00Z", updatedAt: "2026-07-03T00:01:00Z" },
          { id: "4", name: "CI", status: "completed", conclusion: "cancelled", branch: "main", url: "", createdAt: "2026-07-04T00:00:00Z", updatedAt: "2026-07-04T00:01:00Z" },
          { id: "5", name: "CI", status: "queued", conclusion: null, branch: "main", url: "", createdAt: "2026-07-05T00:00:00Z", updatedAt: "2026-07-05T00:01:00Z" },
        ],
      };
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);

    expect(await screen.findByText("2 of 3 recent runs succeeded")).toBeTruthy();
    expect(screen.getByText("67")).toBeTruthy();
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(screen.queryByText("92")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh pipeline health" }));
    await waitFor(() => expect(invokeMock.mock.calls.filter(([command]) => command === "get_project_pipelines")).toHaveLength(2));
  });

  it("counts active backlog tasks across all projects", async () => {
    const projects = [
      {
        id: "/work/alpha",
        name: "alpha",
        path: "/work/alpha",
        branch: "main",
        currentCommit: "abcdef0",
        gitState: "clean" as const,
        looping: false,
        agentTaskCreation: false,
      },
      {
        id: "/work/beta",
        name: "beta",
        path: "/work/beta",
        branch: "main",
        currentCommit: "1234567",
        gitState: "clean" as const,
        looping: false,
        agentTaskCreation: false,
      },
    ];
    const task = (status: "backlog" | "in_progress" | "done", archived = false) => ({ status, archived });
    invokeMock.mockImplementation(async (command, args) => {
      const projectId = (args as { projectId?: string } | undefined)?.projectId;
      if (command === "list_projects") return projects;
      if (command === "list_agent_sessions") return [];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return settings;
      if (command === "list_project_tasks") {
        return projectId === "/work/alpha"
          ? [task("backlog"), task("in_progress"), task("backlog", true)]
          : [task("backlog"), task("done")];
      }
      if (command === "get_project_pipelines") return {
        repository: null,
        configured: false,
        error: "No GitHub pipeline is configured.",
        runs: [],
      };
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);

    const backlogCard = await screen.findByRole("article", { name: "Ready backlog summary" });
    expect(await within(backlogCard).findByText("Ready to start across 2 projects")).toBeTruthy();
    expect(within(backlogCard).getByText("2", { exact: true })).toBeTruthy();
    expect(within(backlogCard).queryByText("Tasks arrive in Phase 1")).toBeNull();

    fireEvent.click(within(backlogCard).getByRole("button", { name: "Refresh ready backlog" }));
    await waitFor(() => expect(invokeMock.mock.calls.filter(([command]) => command === "list_project_tasks")).toHaveLength(4));
  });

  it("opens the most recent session transcript from dashboard live activity", async () => {
    const latestSession = {
      id: "latest-session",
      externalSessionId: null,
      project: "website",
      task: "Most recent work",
      branch: "main",
      provider: "copilot",
      status: "completed",
      step: "Finished",
      elapsed: "2026-11-12 10:00:00",
      tokens: "100",
      permissionMode: "Plan",
      managed: false,
      lastEvent: "Completed",
      archived: false,
      statusReason: "",
      updatedAt: "2026-11-12 10:00:00",
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "list_agent_sessions") return [latestSession];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return settings;
      if (command === "get_session_transcript") return [{
        role: "assistant",
        content: "Transcript entry from the latest session",
        timestamp: "2026-11-12 10:00:00",
      }];
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /View transcript/ }));

    expect(await screen.findByRole("heading", { name: "Agent sessions" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Most recent work" })).toBeTruthy();
    expect(await screen.findByText("Transcript entry from the latest session")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", { sessionId: "latest-session" });
  });

  it("shows running and completed sessions in dashboard live activity", async () => {
    const sessions = [
      {
        id: "running-session",
        project: "website",
        task: "Implement live updates",
        branch: "feature/activity",
        provider: "copilot",
        status: "running",
        step: "Writing regression test",
        elapsed: "2026-11-12 10:00:00",
        tokens: "100",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Updating App.test.tsx",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-12 10:02:00",
      },
      {
        id: "completed-session",
        project: "website",
        task: "Finish cleanup",
        branch: "main",
        provider: "claudeCode",
        status: "completed",
        step: "Finished",
        elapsed: "2026-11-12 09:00:00",
        tokens: "100",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Task complete",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-12 09:30:00",
      },
    ];
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return sessions;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);

    const activityCard = await screen.findByText("Implement live updates");
    expect(activityCard).toBeTruthy();
    expect(screen.getByText(/Writing regression test/)).toBeTruthy();
    expect(screen.getByText("Finish cleanup")).toBeTruthy();
    expect(screen.getByText("Task complete")).toBeTruthy();

    const runningItem = activityCard.closest("button");
    const completedItem = screen.getByText("Finish cleanup").closest("button");
    expect(runningItem?.querySelector('[data-status-icon="running"]')).toHaveAttribute("data-animated", "true");
    expect(runningItem?.querySelector('[data-session-status="running"]')?.textContent).toBe("Running");
    expect(completedItem?.querySelector('[data-status-icon="completed"]')).toHaveAttribute("data-animated", "false");
    expect(completedItem?.querySelector('[data-session-status="completed"]')?.textContent).toBe("Completed");
  });

  it("shows loading icons in dashboard live activity while sessions load", async () => {
    let resolveSessions!: (value: Array<Record<string, unknown>>) => void;
    const pendingSessions = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveSessions = resolve;
    });
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return pendingSessions;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);

    const activitySection = (await screen.findByRole("heading", { name: "Live activity" })).closest("section");
    expect(activitySection).toBeTruthy();
    expect(activitySection?.querySelector(".live-caption-spinner[data-loading-icon='true']")).toBeTruthy();
    expect(activitySection?.querySelector(".activity-loading-spinner[data-loading-icon='true']")).toBeTruthy();
    expect(within(activitySection!).getByText("Loading recent activity…")).toBeTruthy();

    resolveSessions([
      {
        id: "starting-session",
        project: "website",
        task: "Boot agent worker",
        branch: "main",
        provider: "copilot",
        status: "starting",
        step: "Launching runtime",
        elapsed: "2026-11-12 10:00:00",
        tokens: "0",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Connecting",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-12 10:02:00",
      },
    ]);

    expect(await screen.findByText("Boot agent worker")).toBeTruthy();
    expect(activitySection?.querySelector(".activity-loading-spinner")).toBeNull();
    expect(within(activitySection!).getByText("Streaming now")).toBeTruthy();
    expect(activitySection?.querySelector('[data-status-icon="starting"]')).toHaveAttribute("data-animated", "true");
  });

  it("renders redesigned animated status icons across live activity and agent session list", async () => {
    const allStatusSessions = [
      { id: "s-starting", status: "starting", task: "Booting task", label: "Starting", animated: "true" },
      { id: "s-running", status: "running", task: "Running task", label: "Running", animated: "true" },
      { id: "s-waiting", status: "waiting", task: "Waiting task", label: "Waiting for you", animated: "true" },
      { id: "s-idle", status: "idle", task: "Ready task", label: "Ready", animated: "true" },
      { id: "s-paused", status: "paused", task: "Paused task", label: "Paused", animated: "false" },
      { id: "s-completed", status: "completed", task: "Completed task", label: "Completed", animated: "false" },
      { id: "s-failed", status: "failed", task: "Failed task", label: "Failed", animated: "false" },
      { id: "s-orphaned", status: "orphaned", task: "Orphaned task", label: "Orphaned", animated: "false" },
      { id: "s-unknown", status: "unknown", task: "Unknown task", label: "Unknown", animated: "false" },
    ].map((entry, index) => ({
      id: entry.id,
      externalSessionId: null,
      project: "website",
      task: entry.task,
      branch: "main",
      provider: "copilot",
      status: entry.status,
      step: entry.label,
      elapsed: `2026-11-12 10:0${index}:00`,
      tokens: "100",
      permissionMode: "Plan",
      managed: true,
      lastEvent: entry.label,
      archived: false,
      statusReason: "",
      updatedAt: `2026-11-12 10:0${index}:00`,
    }));

    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return allStatusSessions;
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return [];
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);

    // Dashboard live activity shows the first 5 sessions with animated status icons
    expect(await screen.findByText("Booting task")).toBeTruthy();
    const activitySection = screen.getByRole("heading", { name: "Live activity" }).closest("section");
    expect(activitySection?.querySelector('[data-status-icon="starting"]')).toHaveAttribute("data-animated", "true");
    expect(activitySection?.querySelector('[data-status-icon="running"]')).toHaveAttribute("data-animated", "true");
    expect(activitySection?.querySelector('[data-status-icon="waiting"]')).toHaveAttribute("data-animated", "true");
    expect(activitySection?.querySelector('[data-status-icon="idle"]')).toHaveAttribute("data-animated", "true");
    expect(activitySection?.querySelector('[data-status-icon="paused"]')).toHaveAttribute("data-animated", "false");

    // Navigate to Agent sessions and verify every status icon in the session list
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const sessionListPanel = await screen.findByRole("region", { name: "Agent session list" });
    await waitFor(() => {
      expect(within(sessionListPanel).getByText("Unknown task")).toBeTruthy();
    });

    const expectedStatuses = [
      ["starting", "Starting", "true"],
      ["running", "Running", "true"],
      ["waiting", "Waiting for you", "true"],
      ["idle", "Ready", "true"],
      ["paused", "Paused", "false"],
      ["completed", "Completed", "false"],
      ["failed", "Failed", "false"],
      ["orphaned", "Orphaned", "false"],
      ["unknown", "Unknown", "false"],
    ] as const;

    for (const [status, label, animated] of expectedStatuses) {
      const badge = sessionListPanel.querySelector(`[data-session-status="${status}"]`);
      expect(badge, `Missing badge for ${status}`).toBeTruthy();
      expect(badge?.textContent).toBe(label);
      const icon = badge?.querySelector(`[data-status-icon="${status}"]`);
      expect(icon, `Missing icon for ${status}`).toBeTruthy();
      expect(icon).toHaveAttribute("data-animated", animated);
    }
  });

  it("hides Gemini CLI from the agent provider settings", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));

    expect(screen.queryByText("Gemini CLI")).toBeNull();
    expect(screen.getByRole("radio", { name: /GitHub Copilot CLI/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Claude Code CLI/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Antigravity CLI/ })).toBeTruthy();
  });

  it("enables Antigravity CLI, persists it as default, and launches or resumes Antigravity sessions", async () => {
    const project = {
      id: "/work/website",
      name: "website",
      path: "/work/website",
      branch: "main",
      currentCommit: "abcdef0",
      gitState: "clean" as const,
      looping: false,
      agentTaskCreation: false,
    };
    const antigravitySettings = {
      ...settings,
      antigravity: { enabled: true },
      defaultProvider: "antigravity" as const,
    };
    let sessions: Array<Record<string, unknown>> = [];
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_projects") return [project];
      if (command === "list_agent_sessions") return sessions;
      if (command === "save_settings") return antigravitySettings;
      if (command === "start_agent_session") {
        const payload = args as { provider: string; task: string; resumeSessionId?: string };
        sessions = [{
          id: payload.resumeSessionId ?? "antigravity-1",
          externalSessionId: "agy-ext-1",
          project: "website",
          task: payload.task || "Build Antigravity integration",
          branch: "main",
          provider: payload.provider,
          status: payload.resumeSessionId ? "idle" : "completed",
          step: payload.resumeSessionId ? "Ready for your message" : "Done",
          elapsed: "2026-11-28 15:00:00",
          tokens: "6.4k",
          contextTokens: 6400,
          contextWindowSize: 200000,
          permissionMode: "Plan",
          managed: true,
          lastEvent: "Completed",
          archived: false,
          statusReason: "",
          updatedAt: "2026-11-28 15:00:00",
          taskDone: false,
          taskArchived: false,
        }];
        return sessions[0];
      }
      if (command === "get_session_transcript") return [];
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const antigravityCard = screen.getByRole("heading", { name: "Antigravity CLI" }).closest("article");
    expect(antigravityCard).toBeTruthy();
    fireEvent.click(within(antigravityCard as HTMLElement).getByRole("checkbox"));
    fireEvent.click(screen.getByRole("radio", { name: /Antigravity CLI/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith(
      "save_settings",
      {
        input: expect.objectContaining({
          antigravity: { enabled: true },
          defaultProvider: "antigravity",
        }),
      },
    ));

    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const providerSelect = await screen.findByLabelText("AGENT PROVIDER");
    expect(providerSelect).toHaveProperty("value", "antigravity");
    fireEvent.change(screen.getByLabelText("TASK PROMPT"), { target: { value: "Build Antigravity integration" } });
    vi.mocked(open).mockResolvedValueOnce(["/tmp/素材 file.txt"]);
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByText("/tmp/素材 file.txt");
    fireEvent.click(screen.getByRole("button", { name: /Start Antigravity session/ }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("start_agent_session", {
      provider: "antigravity",
      projectId: "/work/website",
      task: "Build Antigravity integration",
      attachments: ["/tmp/素材 file.txt"],
    }));

    const resumeButton = await screen.findByRole("button", { name: "Resume session" });
    fireEvent.click(resumeButton);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("start_agent_session", {
      provider: "antigravity",
      projectId: null,
      task: "",
      resumeSessionId: "antigravity-1",
      attachments: [],
    }));
  });

  it("creates and updates a project task assigned to Antigravity with its model catalog", async () => {
    const project = { id: "/work/demo", name: "demo" };
    let createdTask: Record<string, unknown> | null = null;
    invokeMock.mockImplementation(async (command, args) => {
      const payload = args as Record<string, unknown>;
      if (command === "list_project_tasks") return createdTask ? [createdTask] : [];
      if (command === "create_project_task") {
        createdTask = {
          id: "task-agy-1",
          projectId: payload.projectId,
          title: payload.title,
          description: payload.description,
          provider: payload.provider,
          mode: payload.mode,
          model: payload.model,
          stepBudget: payload.stepBudget,
          stepsUsed: 0,
          autoApprove: payload.autoApprove,
          useWorktree: payload.useWorktree,
          workspaceLocked: false,
          status: "backlog",
          loopEnabled: true,
          origin: "user",
          sessionId: null,
          worktreePath: null,
          createdAt: "2026-11-28",
          updatedAt: "2026-11-28",
          archived: false,
          reviewPending: false,
        };
        return createdTask;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    render(
      <ProjectTasksTab
        project={project}
        providerSettings={{
          copilotEnabled: true,
          claudeCodeEnabled: true,
          antigravityEnabled: true,
          defaultProvider: "antigravity",
          jiraConfigured: false,
        }}
        onOpenSession={() => {}}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "+ New task" }));
    expect(screen.getByRole("radio", { name: /Antigravity/ })).toHaveProperty("checked", true);
    expect(screen.getByRole("option", { name: "Gemini 4 Carbon" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Gemini 4 Neon" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "GPT-6.1 Terra" })).toBeNull();

    fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Wire Antigravity ACP" } });
    fireEvent.change(screen.getByLabelText("Brief"), { target: { value: "Use agy acp for managed sessions." } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gemini-4-carbon" } });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    expect(await screen.findByRole("heading", { name: "Wire Antigravity ACP" })).toBeTruthy();
    expect(screen.getByText("Antigravity CLI")).toBeTruthy();
    expect(screen.getByText("Selected Antigravity model.")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("create_project_task", expect.objectContaining({
      projectId: "/work/demo",
      provider: "antigravity",
      model: "gemini-4-carbon",
    }));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveProperty("value", "gemini-4-carbon");
    fireEvent.click(screen.getByRole("radio", { name: /Claude Code/ }));
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveProperty("value", "auto");
  });

  it("applies and persists the application text size", async () => {
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "save_settings") return { ...settings, uiFontScale: 120 };
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));

    const sizeSelect = screen.getByRole("combobox", { name: /Application text size/i });
    fireEvent.change(sizeSelect, { target: { value: "120" } });
    expect(document.querySelector(".app-shell")?.getAttribute("style")).toContain("zoom: 1.2");

    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith(
      "save_settings",
      { input: expect.objectContaining({ uiFontScale: 120 }) },
    ));
  });

  it("persists independent notification preferences without changing category selections", async () => {
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "save_settings") return settings;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const masterSwitch = screen.getByRole("checkbox", { name: "Enable notifications" });
    const attentionSwitch = screen.getByRole("checkbox", { name: "Attention notifications" });
    const completionSwitch = screen.getByRole("checkbox", { name: "Task completion notifications" });
    expect((masterSwitch as HTMLInputElement).checked).toBe(true);
    expect((attentionSwitch as HTMLInputElement).checked).toBe(true);
    expect((completionSwitch as HTMLInputElement).checked).toBe(true);

    fireEvent.click(masterSwitch);
    expect((attentionSwitch as HTMLInputElement).checked).toBe(true);
    expect((completionSwitch as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith(
      "save_settings",
      { input: expect.objectContaining({
        notificationsEnabled: false,
        attentionNotificationsEnabled: true,
        taskCompletionNotificationsEnabled: true,
      }) },
    ));
  });

  it("sends a test notification from Settings even when toggles are turned off and unsaved", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const notificationsSection = screen.getByRole("heading", { name: "Notifications" }).closest("section");
    if (!notificationsSection) throw new Error("Missing Notifications section");
    fireEvent.click(within(notificationsSection).getByRole("checkbox", { name: "Enable notifications" }));

    const testButton = within(notificationsSection).getByRole("button", { name: "Send test notification" });
    expect((testButton as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(testButton);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_test_notification"));
    expect(invokeMock).not.toHaveBeenCalledWith("save_settings", expect.anything());
    expect(await within(notificationsSection).findByText("Notification API ready")).toBeTruthy();
    expect(within(notificationsSection).getByRole("status").textContent).toContain("Test notification sent to your operating system.");
  });

  it("requests OS notification permission before sending a test notification when not yet granted", async () => {
    vi.mocked(isPermissionGranted).mockResolvedValueOnce(false);
    vi.mocked(requestPermission).mockResolvedValueOnce("granted");

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const notificationsSection = screen.getByRole("heading", { name: "Notifications" }).closest("section");
    if (!notificationsSection) throw new Error("Missing Notifications section");
    fireEvent.click(within(notificationsSection).getByRole("button", { name: "Send test notification" }));

    await waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_test_notification"));
    expect(await within(notificationsSection).findByText("Notification API ready")).toBeTruthy();
  });

  it("shows blocked status without claiming delivery when OS permission is denied for a test notification", async () => {
    vi.mocked(isPermissionGranted).mockResolvedValueOnce(false);
    vi.mocked(requestPermission).mockResolvedValueOnce("denied");

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const notificationsSection = screen.getByRole("heading", { name: "Notifications" }).closest("section");
    if (!notificationsSection) throw new Error("Missing Notifications section");
    fireEvent.click(within(notificationsSection).getByRole("button", { name: "Send test notification" }));

    expect(await within(notificationsSection).findByText("Notifications blocked")).toBeTruthy();
    expect(within(notificationsSection).getByRole("alert").textContent).toContain("did not grant notification permission");
    expect(within(notificationsSection).queryByRole("status")).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("send_test_notification");
  });

  it("shows blocked status and error when sending a test notification fails", async () => {
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "send_test_notification") {
        throw new Error("Unable to show test notification: desktop daemon unavailable");
      }
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const notificationsSection = screen.getByRole("heading", { name: "Notifications" }).closest("section");
    if (!notificationsSection) throw new Error("Missing Notifications section");
    fireEvent.click(within(notificationsSection).getByRole("button", { name: "Send test notification" }));

    expect(await within(notificationsSection).findByText("Notifications blocked")).toBeTruthy();
    expect(within(notificationsSection).getByRole("alert").textContent).toContain("desktop daemon unavailable");
    expect(within(notificationsSection).queryByRole("status")).toBeNull();
  });

  it("focuses the window without navigating away when tapping a test notification", async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    expect(await screen.findByRole("heading", { name: "Integrations" })).toBeTruthy();
    await waitFor(() => expect(testNotificationEvents.actionHandlers.length).toBeGreaterThan(0));

    await act(async () => {
      testNotificationEvents.actionHandlers[0]({
        actionId: "tap",
        notification: { extra: { category: "test" } },
      });
    });

    await waitFor(() => expect(testNotificationEvents.windowShow).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(testNotificationEvents.windowSetFocus).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeTruthy();
  });

  it("notifies for a new actionable waiting state but not routine session updates", async () => {
    let session = {
      id: "session-attention",
      projectId: "project-1",
      taskId: null,
      project: "Example project",
      task: "Build a dashboard",
      branch: "main",
      provider: "claudeCode",
      status: "running",
      step: "Working",
      elapsed: "1m",
      tokens: "0",
      permissionMode: "Plan",
      managed: true,
      lastEvent: "",
      archived: false,
      statusReason: "",
      updatedAt: "2026-07-01T00:00:00Z",
      taskDone: false,
      taskArchived: false,
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    await screen.findByText("Build a dashboard");
    await waitFor(() => expect(testNotificationEvents.handlers.has("agent-session-updated")).toBe(true));
    const updateListener = testNotificationEvents.handlers.get("agent-session-updated");
    if (!updateListener) throw new Error("Missing session update listener");

    session = { ...session, status: "idle", step: "Ready for your message" };
    await act(async () => updateListener({ payload: session.id }));
    await waitFor(() => expect(invokeMock.mock.calls.filter(([command]) => command === "list_agent_sessions").length).toBeGreaterThan(1));
    expect(invokeMock).not.toHaveBeenCalledWith("send_system_notification", expect.anything());

    session = { ...session, status: "waiting", step: "Agent needs your direction" };
    await act(async () => updateListener({ payload: session.id }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_system_notification", expect.objectContaining({
      category: "attention",
      sessionId: session.id,
    })));
  });

  it("notifies when a session reaches a successful or failed task outcome", async () => {
    let session = {
      id: "session-terminal-result",
      projectId: "project-1",
      taskId: null,
      project: "Example project",
      task: "Build a dashboard",
      branch: "main",
      provider: "claudeCode",
      status: "running",
      step: "Working",
      elapsed: "1m",
      tokens: "0",
      permissionMode: "Plan",
      managed: true,
      lastEvent: "",
      archived: false,
      statusReason: "",
      updatedAt: "2026-07-01T00:00:00Z",
      taskDone: false,
      taskArchived: false,
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return [session];
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    await screen.findByText("Build a dashboard");
    await waitFor(() => expect(testNotificationEvents.handlers.has("agent-session-updated")).toBe(true));
    const updateListener = testNotificationEvents.handlers.get("agent-session-updated");
    if (!updateListener) throw new Error("Missing session update listener");

    session = { ...session, status: "completed" };
    await act(async () => updateListener({ payload: session.id }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_system_notification", expect.objectContaining({
      category: "taskResult",
      sessionId: session.id,
      success: true,
    })));

    session = { ...session, status: "running" };
    await act(async () => updateListener({ payload: session.id }));
    await waitFor(() => expect(invokeMock.mock.calls.filter(([command]) => command === "list_agent_sessions").length).toBeGreaterThan(2));

    session = { ...session, status: "failed" };
    await act(async () => updateListener({ payload: session.id }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_system_notification", expect.objectContaining({
      category: "taskResult",
      sessionId: session.id,
      success: false,
    })));
  });

  it("sends a generic task-result notification and opens its outcome on notification click", async () => {
    const session = {
      id: "session-task-result",
      projectId: "project-1",
      taskId: "task-1",
      project: "Example project",
      task: "Build a dashboard",
      branch: "main",
      provider: "claudeCode",
      status: "completed",
      step: "Task complete",
      elapsed: "1m",
      tokens: "0",
      permissionMode: "Plan",
      managed: true,
      lastEvent: "",
      archived: false,
      statusReason: "",
      updatedAt: "2026-07-01T00:00:00Z",
      taskDone: false,
      taskArchived: false,
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return [session];
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    await waitFor(() => expect(testNotificationEvents.handlers.has("agent-task-result")).toBe(true));
    await act(async () => {
      testNotificationEvents.handlers.get("agent-task-result")?.({
        payload: {
          sessionId: session.id,
          projectId: session.projectId,
          taskId: session.taskId,
          success: true,
        },
      });
    });

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_system_notification", expect.objectContaining({
      category: "taskResult",
      sessionId: session.id,
      projectId: session.projectId,
      taskId: session.taskId,
      success: true,
    })));
    await act(async () => {
      testNotificationEvents.actionHandlers[0]({
        actionId: "tap",
        notification: { extra: { category: "taskResult", sessionId: session.id } },
      });
    });

    expect(await screen.findByRole("heading", { name: "Task outcomes" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "Build a dashboard" })).toBeTruthy();
  });

  it("renders a navigable diff and compares selected Git references", async () => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_project_git_refs") return {
        currentBranch: "refs/heads/feature/diffs",
        defaultBranch: "refs/heads/main",
        branches: ["refs/heads/main", "refs/heads/feature/diffs"],
        tags: [],
      };
      if (command === "get_project_diff") return {
        branch: "feature/diffs",
        changedFiles: [" M src/App.tsx"],
        diff: [
          "diff --git a/src/App.tsx b/src/App.tsx",
          "index 1111111..2222222 100644",
          "--- a/src/App.tsx",
          "+++ b/src/App.tsx",
          "@@ -1,2 +1,3 @@",
          " unchanged",
          "-old value",
          "+new value",
          "+another line",
        ].join("\n"),
        truncated: false,
      };
      if (command === "get_project_ref_diff") return {
        branch: "feature/diffs",
        changedFiles: ["src/App.tsx"],
        diff: "diff --git a/src/App.tsx b/src/App.tsx\n--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-old value\n+new value\n",
        truncated: false,
      };
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<ProjectDiffsTab project={{ id: "/work/project", name: "project" }} />);

    expect(await screen.findByText("new value")).toBeTruthy();
    expect(screen.getByText("+2")).toBeTruthy();
    expect(screen.getByText("-1")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "side by side" }));
    expect(screen.getByText("another line")).toBeTruthy();

    fireEvent.change(screen.getByRole("combobox", { name: "Base reference" }), {
      target: { value: "refs/heads/main" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Head reference" }), {
      target: { value: "refs/heads/feature/diffs" },
    });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_project_ref_diff", {
      projectId: "/work/project",
      base: "refs/heads/main",
      head: "refs/heads/feature/diffs",
    }));
  });

  it("supports selecting GitHub CLI authentication and saves without a token", async () => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "list_agent_sessions") return [];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return settings;
      if (command === "save_settings") return { ...settings, githubAuthMethod: "cli" };
      if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
      if (command === "get_project_diff") return { branch: "main", changedFiles: [], diff: "", truncated: false };
      if (command === "list_project_terminals") return [];
      if (command === "get_project_pipelines") return {
        repository: null,
        configured: false,
        error: "GitHub Actions are available for projects with a GitHub origin remote.",
        runs: [],
      };
      if (command === "get_project_dependencies") return { manifests: [], dependencies: [], errors: [] };
      if (command === "list_project_skills") return { global: [], project: [], errors: [] };
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("radio", { name: /GitHub CLI/ }));

    expect(screen.getByText("gh auth login")).toBeTruthy();
    expect(screen.queryByLabelText("PERSONAL ACCESS TOKEN")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith(
      "save_settings",
      { input: expect.objectContaining({ githubAuthMethod: "cli", githubToken: "" }) },
    ));
  });

  it("saves Jira email and API token settings without retaining the token in the form", async () => {
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "save_settings") {
        return { ...settings, jiraEmail: "developer@example.com", jiraTokenConfigured: true };
      }
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    fireEvent.change(screen.getByLabelText("JIRA EMAIL"), {
      target: { value: "developer@example.com" },
    });
    fireEvent.change(screen.getByLabelText("JIRA API TOKEN"), {
      target: { value: "jira-token-value" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith(
      "save_settings",
      { input: expect.objectContaining({
        jiraEmail: "developer@example.com",
        jiraToken: "jira-token-value",
      }) },
    ));
    expect(await screen.findByText("Token saved")).toBeTruthy();
    expect(screen.getByLabelText("JIRA API TOKEN")).toHaveValue("");
  });

  it("configures an Enterprise issue host and clears its token input", async () => {
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_github_issue_hosts") return [{ host: "existing.example.com", method: "cli" }];
      if (command === "configure_github_issue_host") return undefined;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
    const issueHostsHeading = screen.getByRole("heading", { name: "GitHub issue import hosts" });
    expect(issueHostsHeading.closest(".settings-section")?.querySelector("h2")?.textContent)
      .toBe("GitHub connection");
    expect(screen.getByText(/GitHub.com uses the GitHub connection above/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("ENTERPRISE HOST"), { target: { value: "git.example.com" } });
    fireEvent.change(screen.getByLabelText("AUTHENTICATION"), { target: { value: "token" } });
    const token = screen.getByLabelText("PERSONAL ACCESS TOKEN", { selector: "#github-issue-token" });
    fireEvent.change(token, { target: { value: "host-token-value" } });
    fireEvent.click(screen.getByRole("button", { name: "Save issue host" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("configure_github_issue_host", {
      host: "git.example.com", method: "token", token: "host-token-value",
    }));
    expect(token).toHaveValue("");
    expect(await screen.findByText("GitHub issue host saved.")).toBeTruthy();
  });

  it("opens the project directory and filters projects by search and Git state", async () => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [
        {
          id: "/work/agent-control-plane",
          name: "agent-control-plane",
          path: "/work/agent-control-plane",
          branch: "main",
          currentCommit: "a1b2c3d4",
          gitState: "clean",
        },
        {
          id: "/work/website",
          name: "website",
          path: "/work/website",
          branch: "feature/refresh",
          currentCommit: "e5f6a7b8",
          gitState: "dirty",
        },
      ];
      if (command === "list_agent_sessions") return [];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return settings;
      if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
      if (command === "get_project_diff") return { branch: "feature/refresh", changedFiles: [], diff: "", truncated: false };
      if (command === "list_project_git_refs") return {
        currentBranch: "refs/heads/feature/refresh",
        defaultBranch: "refs/heads/main",
        branches: ["refs/heads/main", "refs/heads/feature/refresh"],
        tags: [],
      };
      if (command === "list_project_terminals") return [];
      if (command === "get_project_pipelines") return {
        repository: null,
        configured: false,
        error: "GitHub Actions are available for projects with a GitHub origin remote.",
        runs: [],
      };
      if (command === "get_project_dependencies") return { manifests: [], dependencies: [], errors: [] };
      if (command === "list_project_skills") return { global: [], project: [], errors: [] };
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /View all projects/ }));

    expect(await screen.findByRole("heading", { name: "Your projects" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Projects 2/ })).toBeTruthy();
    expect(screen.getByText("/work/agent-control-plane")).toBeTruthy();
    expect(screen.getByText("a1b2c3d")).toBeTruthy();
    expect(screen.getByText("Uncommitted changes")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Changes/ }));
    expect(screen.queryByRole("heading", { name: "agent-control-plane" })).toBeNull();
    expect(screen.getByRole("heading", { name: "website" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /All projects/ }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Search projects" }), {
      target: { value: "feature/refresh" },
    });
    expect(screen.getByRole("heading", { name: "website" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "agent-control-plane" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open workspace" }));
    expect(await screen.findByRole("heading", { name: "website" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "website", current: "page" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "No tasks yet" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("list_project_tasks", { projectId: "/work/website" });
    for (const section of ["Tasks", "Diffs", "Sessions", "Terminals", "Pipelines", "Dependencies", "Skills"]) {
      expect(screen.getByRole("button", { name: section })).toBeTruthy();
    }

    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
    expect(await screen.findByRole("heading", { name: "No agent sessions yet" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("list_agent_sessions", {
      archived: false,
      projectId: "/work/website",
    });

    fireEvent.click(screen.getByRole("button", { name: "Pipelines" }));
    expect(await screen.findByRole("heading", { name: "No GitHub repository connected" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("get_project_pipelines", { projectId: "/work/website" });

    fireEvent.click(screen.getByRole("button", { name: "Diffs" }));
    expect(await screen.findByRole("heading", { name: "Working tree is clean" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("get_project_diff", { projectId: "/work/website" });

    fireEvent.click(screen.getByRole("button", { name: "Terminals" }));
    expect(await screen.findByRole("heading", { name: "No terminal sessions" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("list_project_terminals", { projectId: "/work/website" });

    fireEvent.click(screen.getByRole("button", { name: "Dependencies" }));
    expect(await screen.findByRole("heading", { name: "No supported manifests found" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("get_project_dependencies", { projectId: "/work/website" });

    fireEvent.click(screen.getByRole("button", { name: "Skills" }));
    expect(await screen.findByRole("heading", { name: "No skills discovered" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("list_project_skills", { projectId: "/work/website" });
  });

  it.each([null, "", "   "])("hides the task editor button for an unprepared worktree (%s)", (worktreePath) => {
    render(<OpenTaskInVSCodeButton projectId="project-1" taskId="task-1" worktreePath={worktreePath} />);
    expect(screen.queryByRole("button", { name: "Open in VS Code" })).toBeNull();
  });

  it.each([
    "VS Code executable was not found. Install its `code` command on PATH and try again.",
    "VS Code failed to launch (exit status: 1). Launch error",
  ])("reports editor errors and allows retry: %s", async (message) => {
    let rejectLaunch: (reason: string) => void = () => {};
    invokeMock.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      rejectLaunch = reject;
    }));
    render(<OpenTaskInVSCodeButton projectId="project-1" taskId="task-1" worktreePath="/work/task folder" />);
    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    const pendingButton = screen.getByRole("button", { name: "Opening in VS Code..." });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("open_task_in_vscode", { projectId: "project-1", taskId: "task-1" });
    await act(async () => rejectLaunch(message));
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByRole("button", { name: "Open in VS Code" })).toBeEnabled();

    invokeMock.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open in VS Code" })).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("creates a project task and links it to a new Copilot session", async () => {
    const project = {
      id: "/work/website",
      name: "website",
      path: "/work/website",
      branch: "main",
      currentCommit: "a1b2c3d4",
      gitState: "clean" as const,
      looping: false,
      agentTaskCreation: false,
    };
    let task: {
      id: string;
      projectId: string;
      title: string;
      description: string;
      provider: "copilot" | "claudeCode";
      mode: "acceptEdits" | "auto";
      model: string;
      stepBudget: number;
      stepsUsed: number;
      autoApprove: boolean;
      useWorktree: boolean;
      workspaceLocked: boolean;
      status: "backlog" | "in_progress" | "done";
      loopEnabled: boolean;
      origin: "user" | "agent";
      sessionId: string | null;
      worktreePath: string | null;
      createdAt: string;
      updatedAt: string;
      archived: boolean;
      reviewPending: boolean;
      attachmentPaths: string[];
    } | null = null;
    const bothProvidersEnabled = {
      ...settings,
      copilot: { enabled: true },
      claudeCode: { enabled: true },
      defaultProvider: "copilot" as const,
    };

    invokeMock.mockImplementation(async (command, args) => {
      const payload = args as Record<string, string>;
      if (command === "list_projects") return [project];
      if (command === "list_agent_sessions") return task?.sessionId ? [{
        id: task.sessionId,
        externalSessionId: null,
        project: "website",
        task: task.title,
        branch: "main",
        provider: task.provider,
        status: "running",
        step: "Working",
        elapsed: "2026-11-12 10:00:00",
        tokens: "0",
        permissionMode: "Accept edits",
        managed: true,
        lastEvent: "Working on the task",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-12 10:00:00",
      }] : [];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return [];
      if (command === "load_settings") return bothProvidersEnabled;
      if (command === "open_task_in_vscode") return undefined;
      if (command === "list_project_tasks") return task ? [task] : [];
      if (command === "set_project_task_loop_enabled") {
        if (task) task = { ...task, loopEnabled: Boolean(payload.enabled) };
        return undefined;
      }
      if (command === "set_project_task_archived") {
        if (task) task = { ...task, archived: Boolean(payload.archived) };
        return undefined;
      }
      if (command === "create_project_task") {
        task = {
          id: "task-1",
          projectId: payload.projectId,
          title: payload.title,
          description: payload.description,
          provider: payload.provider as "copilot" | "claudeCode",
          mode: payload.mode as "acceptEdits" | "auto",
          model: payload.model,
          stepBudget: Number(payload.stepBudget),
          stepsUsed: 0,
          autoApprove: Boolean(payload.autoApprove),
          useWorktree: Boolean(payload.useWorktree),
          attachmentPaths: Array.isArray(payload.attachmentPaths)
            ? payload.attachmentPaths.filter((path): path is string => typeof path === "string")
            : [],
          workspaceLocked: false,
          status: "backlog",
          loopEnabled: true,
          origin: "user",
          sessionId: null,
          worktreePath: null,
          createdAt: "2026-01-01",
          updatedAt: "2026-01-01",
          archived: false,
          reviewPending: false,
        };
        return task;
      }
      if (command === "update_project_task") {
        if (task) {
          task = {
            ...task,
            title: payload.title,
            description: payload.description,
            provider: payload.provider as "copilot" | "claudeCode",
            mode: payload.mode as "acceptEdits" | "auto",
            model: payload.model,
            stepBudget: Number(payload.stepBudget),
            autoApprove: Boolean(payload.autoApprove),
            useWorktree: Boolean(payload.useWorktree),
            attachmentPaths: Array.isArray(payload.attachmentPaths)
              ? payload.attachmentPaths.filter((path): path is string => typeof path === "string")
              : [],
          };
        }
        return task;
      }
      if (command === "start_agent_session") {
        if (task) task = {
          ...task,
          status: "in_progress",
          sessionId: "session-1",
          worktreePath: "/work/website-worktrees/task-1",
          workspaceLocked: true,
        };
        return undefined;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /View all projects/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Open workspace" }));

    fireEvent.click(await screen.findByRole("button", { name: /New task/ }));
    expect(screen.getByRole("radio", { name: /GitHub Copilot/ })).toHaveProperty("checked", true);
    const modeHelp = screen.getByRole("button", { name: "Mode help" });
    fireEvent.mouseEnter(modeHelp);
    const helpTooltip = screen.getByRole("tooltip");
    expect(helpTooltip.parentElement).toBe(document.body);
    expect(window.getComputedStyle(helpTooltip).position).toBe("fixed");
    fireEvent.mouseLeave(modeHelp);
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(modeHelp);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    expect(screen.getByRole("option", { name: "GPT-6.1 Terra" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Claude Sonnet 5.5" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Gemini 4 Argon" })).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Task title"), { target: { value: "Ship onboarding flow" } });
    fireEvent.change(screen.getByLabelText("Brief"), { target: { value: "Add the welcome screens." } });
    fireEvent.change(screen.getByLabelText("Mode"), { target: { value: "auto" } });
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "gpt-5.6-sol" } });
    fireEvent.change(screen.getByLabelText("Step budget"), { target: { value: "6" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Auto-approve" }));
    expect(screen.getByRole("checkbox", { name: "Run in a new Git worktree" })).toHaveProperty("checked", false);
    fireEvent.click(screen.getByRole("checkbox", { name: "Run in a new Git worktree" }));
    vi.mocked(open).mockResolvedValueOnce(["/tmp/素材 file.txt"]);
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByText("/tmp/素材 file.txt");
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    expect(await screen.findByRole("heading", { name: "Ship onboarding flow" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Task settings" })).toBeTruthy();
    expect(screen.getByText("Permission mode")).toBeTruthy();
    expect(screen.getByText("Auto", { selector: ".project-task-setting-value" })).toBeTruthy();
    expect(screen.getByText("Created when the task starts.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in VS Code" })).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Steps used" })).toHaveAttribute("aria-valuenow", "0");
    expect(invokeMock).toHaveBeenCalledWith("create_project_task", {
      projectId: "/work/website",
      title: "Ship onboarding flow",
      description: "Add the welcome screens.",
      provider: "copilot",
      mode: "auto",
      model: "gpt-5.6-sol",
      stepBudget: 6,
      autoApprove: true,
      useWorktree: true,
      attachmentPaths: ["/tmp/素材 file.txt"],
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveProperty("value", "gpt-5.6-sol");
    expect(await screen.findByText("/tmp/素材 file.txt")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Claude Code/ }));
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveProperty("value", "auto");
    expect(screen.queryByRole("option", { name: "GPT-6.1 Terra" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Brief"), { target: { value: "Add the welcome and sign-in screens." } });
    fireEvent.click(screen.getByRole("button", { name: "Save task" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("update_project_task", {
      projectId: "/work/website",
      taskId: "task-1",
      title: "Ship onboarding flow",
      description: "Add the welcome and sign-in screens.",
      provider: "claudeCode",
      mode: "auto",
      model: "auto",
      stepBudget: 6,
      autoApprove: true,
      useWorktree: true,
      attachmentPaths: ["/tmp/素材 file.txt"],
    }));
    const taskFilter = screen.getByRole("searchbox", { name: "Filter tasks" });
    fireEvent.change(taskFilter, { target: { value: "not in this task" } });
    expect(screen.getByText("No tasks match these filters.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Ship onboarding flow" })).toBeTruthy();
    fireEvent.change(taskFilter, { target: { value: "Ship" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Include Ship onboarding flow in project loop" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("set_project_task_loop_enabled", {
      projectId: "/work/website",
      taskId: "task-1",
      enabled: false,
    }));
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("set_project_task_archived", {
      projectId: "/work/website",
      taskId: "task-1",
      archived: true,
    }));
    expect(await screen.findByRole("heading", { name: "No active tasks" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Archived tasks (1)" }));
    expect(await screen.findByRole("heading", { name: "Ship onboarding flow" })).toBeTruthy();
    expect(screen.getByText("Archived", { selector: ".project-task-archived-badge" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Unarchive" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("set_project_task_archived", {
      projectId: "/work/website",
      taskId: "task-1",
      archived: false,
    }));
    expect(await screen.findByRole("heading", { name: "No archived tasks" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Active tasks" }));
    expect(await screen.findByRole("heading", { name: "Ship onboarding flow" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start session" }));
    expect(await screen.findByText("Linked session")).toBeTruthy();
    expect(await screen.findByText("session-1")).toBeTruthy();
    expect(await screen.findByText("/work/website-worktrees/task-1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open in VS Code" })).toBeEnabled());
    expect(invokeMock).toHaveBeenCalledWith("open_task_in_vscode", {
      projectId: "/work/website",
      taskId: "task-1",
    });
    expect(screen.getByRole("heading", { name: "Ship onboarding flow" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("checkbox", { name: "Run in a new Git worktree" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Open linked session session-1" }));
    expect(await screen.findByRole("heading", { name: "Ship onboarding flow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sessions", current: "page" })).toBeTruthy();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", {
      sessionId: "session-1",
    }));
    expect(invokeMock).toHaveBeenCalledWith("start_agent_session", {
      provider: "claudeCode",
      projectId: "/work/website",
      task: "Ship onboarding flow\n\nAdd the welcome and sign-in screens.",
      taskId: "task-1",
      attachments: ["/tmp/素材 file.txt"],
    });
  });

  it("saves project automation settings and opens the project in VS Code", async () => {
    const project = {
      id: "/work/project",
      name: "project",
      path: "/work/project",
      branch: "main",
      currentCommit: "abcdef0",
      gitState: "clean" as const,
      looping: false,
      agentTaskCreation: false,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [project];
      if (command === "list_agent_sessions") return [];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return settings;
      if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
      if (command === "set_project_automation") return { ...project, looping: true };
      if (command === "open_project_in_vscode") return undefined;
      if (command === "get_project_diff") return { branch: "main", changedFiles: [], diff: "", truncated: false };
      if (command === "list_project_terminals") return [];
      if (command === "get_project_pipelines") return {
        repository: null,
        configured: false,
        error: "GitHub Actions are available for projects with a GitHub origin remote.",
        runs: [],
      };
      if (command === "get_project_dependencies") return { manifests: [], dependencies: [], errors: [] };
      if (command === "list_project_skills") return { global: [], project: [], errors: [] };
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /View all projects/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Open workspace" }));
    fireEvent.click(screen.getByRole("button", { name: "Looping information" }));
    expect(screen.getByText(/Runs selected tasks one at a time/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Looping information" }));
    expect(screen.getByText(/Runs selected tasks one at a time/)).not.toBeVisible();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Enable project looping" }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("set_project_automation", {
      projectId: project.id,
      looping: true,
      agentTaskCreation: false,
    }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Allow agent task proposals" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("set_project_automation", {
      projectId: project.id,
      looping: true,
      agentTaskCreation: true,
    }));
    fireEvent.click(screen.getByRole("button", { name: "VS Code" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("open_project_in_vscode", {
      projectId: project.id,
    }));
  });

  it("uses a Jira ticket to draft a task and creates it in the project backlog", async () => {
    const project = { id: "/work/demo", name: "demo" };
    const importedTask = {
      id: "jira-task-1",
      projectId: project.id,
      title: "Add ticket import",
      description: "Create a Jira import flow with acceptance criteria.",
      provider: "copilot",
      mode: "acceptEdits",
      model: "auto",
      stepBudget: 30,
      stepsUsed: 0,
      autoApprove: false,
      useWorktree: false,
      workspaceLocked: false,
      status: "backlog",
      loopEnabled: true,
      origin: "user",
      sessionId: null,
      createdAt: "2026-11-19 10:00:00",
      updatedAt: "2026-11-19 10:00:00",
      archived: false,
      reviewPending: false,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_project_tasks") return [importedTask];
      if (command === "import_jira_ticket") {
        return {
          title: importedTask.title,
          description: importedTask.description,
        };
      }
      if (command === "create_project_task") return importedTask;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(
      <ProjectTasksTab
        project={project}
        providerSettings={{
          copilotEnabled: true,
          claudeCodeEnabled: false,
          defaultProvider: "copilot",
          jiraConfigured: true,
        }}
        onOpenSession={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "+ New task" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Jira ticket URL" }), {
      target: { value: "https://example.atlassian.net/browse/ACP-42" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Import ticket" }));

    expect(await screen.findByDisplayValue(importedTask.title)).toBeTruthy();
    expect(screen.getByDisplayValue(importedTask.description)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("import_jira_ticket", {
        url: "https://example.atlassian.net/browse/ACP-42",
      });
      expect(invokeMock).toHaveBeenCalledWith("create_project_task", expect.objectContaining({
        projectId: project.id,
        title: importedTask.title,
        description: importedTask.description,
      }));
    });
  });

  it("imports a GitHub issue for review and saves its original source only after confirmation", async () => {
    const url = "https://github.com/team/repo/issues/12?from=link";
    let finishImport: ((value: unknown) => void) | undefined;
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
      if (command === "import_github_issue") return new Promise((resolve) => { finishImport = resolve; });
      if (command === "create_project_task") return { id: "created" };
      throw new Error(`Unexpected command: ${command}`);
    });
    render(<ProjectTasksTab project={{ id: "project-1", name: "demo" }}
      providerSettings={{ copilotEnabled: true, claudeCodeEnabled: false, defaultProvider: "copilot", jiraConfigured: true }}
      onOpenSession={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New task" }));
    fireEvent.change(screen.getByRole("textbox", { name: "GitHub issue URL" }), { target: { value: url } });
    fireEvent.click(screen.getByRole("button", { name: "Import issue" }));
    expect(await screen.findByRole("button", { name: "Fetching issue…" })).toBeDisabled();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("import_github_issue", expect.anything()));
    const importCall = invokeMock.mock.calls.find(([command]) => command === "import_github_issue");
    const args = importCall?.[1] as { requestId: string; projectId: string; url: string };
    expect(args).toMatchObject({ projectId: "project-1", url });
    act(() => testNotificationEvents.handlers.get("github-issue-import-stage")?.({ payload: args.requestId }));
    expect(screen.getByRole("button", { name: "Generating task…" })).toBeDisabled();
    act(() => finishImport?.({ title: "Fix login", description: "Handle failed login.", sourceUrl: url, sourceKey: "github:github.com/team/repo/12" }));
    expect(await screen.findByDisplayValue("Fix login")).toBeTruthy();
    expect(screen.getByDisplayValue("Handle failed login.")).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalledWith("create_project_task", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("create_project_task", expect.objectContaining({
      sourceUrl: url, sourceKey: "github:github.com/team/repo/12", title: "Fix login",
    })));
  });

  it.each([
    "A task imported from this issue already exists in this project.",
    "GitHub CLI is not authenticated for this host.",
    "GitHub rate limit reached. Try again later.",
    "The AI agent returned invalid task content.",
  ])("preserves the task draft when GitHub import fails: %s", async (message) => {
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
      if (command === "import_github_issue") throw new Error(message);
      throw new Error(`Unexpected command: ${command}`);
    });
    render(<ProjectTasksTab project={{ id: "project-1", name: "demo" }}
      providerSettings={{ copilotEnabled: true, claudeCodeEnabled: false, defaultProvider: "copilot", jiraConfigured: false }}
      onOpenSession={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "+ New task" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Task title" }), { target: { value: "Existing title" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Brief" }), { target: { value: "Existing brief" } });
    fireEvent.change(screen.getByRole("textbox", { name: "GitHub issue URL" }), { target: { value: "https://github.com/a/b/issues/1" } });
    fireEvent.click(screen.getByRole("button", { name: "Import issue" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByDisplayValue("Existing title")).toBeTruthy();
    expect(screen.getByDisplayValue("Existing brief")).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalledWith("create_project_task", expect.anything());
  });

  it("disables Jira import until credentials are configured", async () => {
    render(
      <ProjectTasksTab
        project={{ id: "/work/demo", name: "demo" }}
        providerSettings={{
          copilotEnabled: true,
          claudeCodeEnabled: false,
          defaultProvider: "copilot",
          jiraConfigured: false,
        }}
        onOpenSession={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "+ New task" }));

    expect(screen.getByText("Add your Jira email and API token in Settings → Integrations to import tickets.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Import ticket" })).toHaveProperty("disabled", true);
  });

  it("loads an empty Attention inbox from the backend", async () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^Attention inbox/ }));

    expect(await screen.findByText("You’re all caught up")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("list_agent_sessions", { archived: false });
  });

  it("shows task-linked idle sessions in attention but ignores ordinary idle sessions", async () => {
    const sessions = [
      {
        id: "task-session",
        project: "demo",
        projectId: "project-1",
        taskId: "task-1",
        task: "Finish the requested change",
        branch: "agent/task-1",
        provider: "copilot",
        status: "idle",
        step: "Ready for your message",
        elapsed: "2026-11-30 10:00:00",
        tokens: "1.2k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Working",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-30 10:00:00",
      },
      {
        id: "chat-session",
        project: "demo",
        projectId: "project-1",
        task: "Discuss a general question",
        branch: "main",
        provider: "copilot",
        status: "idle",
        step: "Ready for your message",
        elapsed: "2026-11-30 09:00:00",
        tokens: "0.5k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Turn complete",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-30 09:00:00",
      },
    ];
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return sessions;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^Attention inbox/ }));

    expect(await screen.findByRole("button", { name: /Agent finished its turn/ })).toBeTruthy();
    expect(screen.getAllByText("Finish the requested change")).toHaveLength(2);
    expect(screen.queryByText("Discuss a general question")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(await screen.findByRole("heading", { name: "Agent sessions" })).toBeTruthy();
  });

  it("labels an in-progress project task ready for review when its agent has completed", async () => {
    const onTaskUpdated = vi.fn();
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_project_tasks") return [{
        id: "review-task",
        projectId: "/work/demo",
        title: "Write release notes",
        description: "Summarize this release.",
        provider: "copilot",
        mode: "acceptEdits",
        model: "auto",
        stepBudget: 10,
        stepsUsed: 3,
        autoApprove: false,
        status: "in_progress",
        loopEnabled: false,
        origin: "user",
        sessionId: "review-session",
        createdAt: "2026-11-12 10:00:00",
        updatedAt: "2026-11-12 10:15:00",
        archived: false,
        reviewPending: true,
      }];
      if (command === "set_project_task_status") return undefined;
      if (command === "continue_project_loop") return false;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(
      <ProjectTasksTab
        project={{ id: "/work/demo", name: "demo" }}
        providerSettings={{
          copilotEnabled: true,
          claudeCodeEnabled: true,
          defaultProvider: "copilot",
          jiraConfigured: true,
        }}
        onOpenSession={vi.fn()}
        onTaskUpdated={onTaskUpdated}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Ready for review" })).toBeTruthy();
    expect(screen.getByText(/Review the session, then mark the task done/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mark done" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(onTaskUpdated).toHaveBeenCalledOnce());
  });

  it.each(["done", "archived", "done and archived", "session archived"])("updates completed task outcomes when %s, including on notification click", async (action) => {
    let session = {
      id: "review-session",
      task: "Review this task",
      archived: false,
      projectId: "project-1",
      taskId: "task-1",
      project: "demo",
      branch: "main",
      provider: "copilot",
      status: "completed",
      step: "Task ready for review",
      elapsed: "2026-11-09 11:20:00",
      tokens: "0.8k",
      permissionMode: "Plan",
      managed: true,
      lastEvent: "Task complete",
      statusReason: "",
      updatedAt: "2026-11-10 07:00:00",
      taskDone: false,
      taskArchived: false,
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") {
        return session.archived === Boolean(args && "archived" in args && args.archived) ? [session] : [];
      }
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^Task outcomes/ }));
    const outcomesList = within(await screen.findByRole("region", { name: "Completed sessions" }));
    expect(await outcomesList.findByRole("button", { name: /Review this task/ })).toBeTruthy();
    session = {
      ...session,
      taskDone: action === "done" || action === "done and archived",
      taskArchived: action === "archived" || action === "done and archived",
      archived: action === "session archived",
    };
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    if (action === "done") {
      const doneOutcome = await outcomesList.findByRole("button", { name: /Review this task/ });
      expect(within(doneOutcome).getByText("Done")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Task history 1" })).toBeTruthy();
      expect(within(screen.getByRole("button", { name: /^Task outcomes/ })).getByText("1")).toBeTruthy();
    } else {
      await waitFor(() => expect(outcomesList.queryByRole("button", { name: /Review this task/ })).toBeNull());
      expect(screen.getByRole("heading", { name: "Task history 0" })).toBeTruthy();
      expect(within(screen.getByRole("button", { name: /^Task outcomes/ })).queryByText("1")).toBeNull();
    }
    await waitFor(() => expect(testNotificationEvents.actionHandlers.length).toBeGreaterThan(0));
    await act(async () => {
      testNotificationEvents.actionHandlers[0]({
        actionId: "tap",
        notification: { extra: { category: "taskResult", sessionId: session.id } },
      });
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
    if (action !== "done") {
      expect(outcomesList.queryByRole("button", { name: /Review this task/ })).toBeNull();
    }
  });

  it("shows completed sessions and project task outcomes with working filters", async () => {
    const sessions = [
      {
        id: "completed-session",
        projectId: "project-1",
        taskId: "task-1",
        worktreePath: "/tmp/demo-worktrees/task-1",
        project: "demo",
        task: "Hi hello, this is a test. \n\n# Task completion protocol\nEnd your response with one fenced apt-status JSON block. Use state `working` or `complete`.",
        branch: "docs/setup",
        provider: "copilot",
        status: "completed",
        step: "Finished",
        elapsed: "2026-11-09 11:20:00",
        tokens: "1.2k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Prompt stopped: end_turn",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-10 08:00:00",
      },
      {
        id: "review-session",
        project: "demo",
        task: "Write release notes",
        branch: "release/notes",
        provider: "copilot",
        status: "completed",
        step: "Task ready for review",
        elapsed: "2026-11-09 11:20:00",
        tokens: "0.8k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Task summary ready",
        archived: false,
        statusReason: "The agent completed the task and passed its checks. Review the result, then mark the task done.",
        updatedAt: "2026-11-10 08:30:00",
      },
      {
        id: "failed-session",
        project: "demo",
        task: "Build the app",
        branch: "fix/build",
        provider: "claudeCode",
        status: "failed",
        step: "Build failed",
        elapsed: "2026-11-09 11:20:00",
        tokens: "1.0k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Compiler exited with status 1",
        archived: false,
        statusReason: "Build command failed",
        updatedAt: "2026-11-10 09:00:00",
      },
      {
        id: "done-task-session",
        project: "demo",
        task: "Already accepted task",
        branch: "main",
        provider: "copilot",
        status: "completed",
        step: "Task complete",
        elapsed: "2026-11-09 11:20:00",
        tokens: "0.8k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Task complete",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-10 07:00:00",
        taskDone: true,
        taskArchived: false,
      },
      {
        id: "archived-task-session",
        project: "demo",
        task: "Archived task",
        branch: "main",
        provider: "copilot",
        status: "failed",
        step: "Failed",
        elapsed: "2026-11-09 11:20:00",
        tokens: "0.8k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Stopped",
        archived: false,
        statusReason: "Stopped",
        updatedAt: "2026-11-10 06:00:00",
        taskDone: false,
        taskArchived: true,
      },
    ];
    const project = {
      id: "project-1",
      name: "demo",
      path: "/tmp/demo",
      branch: "main",
      currentCommit: "abc123",
      gitState: "clean" as const,
      looping: false,
      agentTaskCreation: false,
    };
    const linkedTask = {
      id: "task-1",
      projectId: "project-1",
      title: "Linked project task",
      description: "",
      provider: "copilot",
      mode: "acceptEdits",
      model: "auto",
      stepBudget: 30,
      stepsUsed: 1,
      autoApprove: false,
      status: "done",
      loopEnabled: false,
      origin: "user",
      sessionId: "completed-session",
      createdAt: "2026-11-09 11:00:00",
      updatedAt: "2026-11-10 08:00:00",
      archived: false,
      reviewPending: false,
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_agent_sessions") return sessions;
      if (command === "list_projects") return [project];
      if (command === "list_project_tasks") return [linkedTask];
      if (command === "open_task_in_vscode") return undefined;
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);
    const taskOutcomesNavItem = screen.getByRole("button", { name: /Task outcomes/ });
    expect(await within(taskOutcomesNavItem).findByText("3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Task outcomes/ }));

    expect(await screen.findByRole("heading", { name: "Task history 3" })).toBeTruthy();
    const outcomesList = within(screen.getByRole("region", { name: "Completed sessions" }));
    const filters = within(screen.getByRole("group", { name: "Filter task outcomes" }));
    expect(outcomesList.getByRole("button", { name: /Hi hello, this is a test\./ })).toBeTruthy();
    expect(within(outcomesList.getByRole("button", { name: /Write release notes/ })).getByText("Ready for review")).toBeTruthy();
    expect(within(outcomesList.getByRole("button", { name: /Already accepted task/ })).getByText("Done")).toBeTruthy();
    expect(outcomesList.getByRole("button", { name: /Already accepted task/ })).toBeTruthy();
    expect(outcomesList.queryByRole("button", { name: /Build the app/ })).toBeNull();
    fireEvent.click(outcomesList.getByRole("button", { name: /Hi hello, this is a test\./ }));
    expect(screen.getByRole("heading", { level: 3, name: "Hi hello, this is a test." })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in VS Code" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open in VS Code" })).toBeEnabled());
    expect(invokeMock).toHaveBeenCalledWith("open_task_in_vscode", {
      projectId: "project-1",
      taskId: "task-1",
    });
    expect(screen.queryByText(/Task completion protocol/)).toBeNull();
    expect(outcomesList.queryByRole("button", { name: /Archived task/ })).toBeNull();

    fireEvent.click(filters.getByRole("button", { name: /^Ready for review/ }));
    expect(screen.queryByRole("button", { name: "Open in VS Code" })).toBeNull();
    expect(outcomesList.getByRole("button", { name: /Write release notes/ })).toBeTruthy();
    expect(outcomesList.queryByRole("button", { name: /Hi hello, this is a test\./ })).toBeNull();
    expect(outcomesList.queryByRole("button", { name: /Build the app/ })).toBeNull();
    fireEvent.click(filters.getByRole("button", { name: /^Completed/ }));
    expect(outcomesList.getByRole("button", { name: /Hi hello, this is a test\./ })).toBeTruthy();
    expect(outcomesList.getByRole("button", { name: /Already accepted task/ })).toBeTruthy();
    expect(outcomesList.queryByRole("button", { name: /Write release notes/ })).toBeNull();
    expect(outcomesList.queryByRole("button", { name: /Build the app/ })).toBeNull();
    expect(filters.queryByRole("button", { name: /^Failed/ })).toBeNull();

    fireEvent.click(filters.getByRole("button", { name: /^All outcomes/ }));
    fireEvent.click(outcomesList.getByRole("button", { name: /Hi hello, this is a test\./ }));
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(await screen.findByRole("heading", { name: "demo" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sessions" })).toHaveAttribute("aria-current", "page");
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("list_agent_sessions", {
        archived: false,
        projectId: "project-1",
      });
      expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", {
        sessionId: "completed-session",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: /^Task outcomes/ }));
    expect(await screen.findByRole("heading", { name: "Task history 3" })).toBeTruthy();
    const reopenedOutcomesList = within(screen.getByRole("region", { name: "Completed sessions" }));
    fireEvent.click(reopenedOutcomesList.getByRole("button", { name: /Hi hello, this is a test\./ }));
    expect(screen.getByRole("button", { name: "Open task" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Open task" }));
    expect(await screen.findByRole("heading", { name: "demo" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: /Linked project task/ })).toHaveAttribute("aria-pressed", "true");
    expect(invokeMock).toHaveBeenCalledWith("list_project_tasks", { projectId: "project-1" });
  });

  it.each(["waiting", "running"])("shows pending permissions for %s sessions and failures but excludes completed and orphaned sessions", async (status) => {
    const sessions = [
      {
        id: "waiting-session",
        project: "demo",
        task: "Run the checks",
        branch: "feat/checks",
        provider: "copilot",
        status,
        step: "Waiting for permission",
        elapsed: "2026-11-09 11:20:00",
        tokens: "0.0k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Run tests",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-10 10:00:00",
      },
      {
        id: "failed-session",
        project: "demo",
        task: "Build the app",
        branch: "fix/build",
        provider: "claudeCode",
        status: "failed",
        step: "Build failed",
        elapsed: "2026-11-09 11:20:00",
        tokens: "1.0k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Compiler exited with status 1",
        archived: false,
        statusReason: "Build command failed",
        updatedAt: "2026-11-10 09:00:00",
      },
      {
        id: "completed-session",
        project: "demo",
        task: "Update the docs",
        branch: "docs/setup",
        provider: "copilot",
        status: "completed",
        step: "Finished",
        elapsed: "2026-11-09 11:20:00",
        tokens: "1.2k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "Prompt stopped: end_turn",
        archived: false,
        statusReason: "",
        updatedAt: "2026-11-10 08:00:00",
      },
      {
        id: "orphaned-session",
        project: "demo",
        task: "Resume the work",
        branch: "feat/recovery",
        provider: "copilot",
        status: "orphaned",
        step: "Reconnect required",
        elapsed: "2026-11-09 11:20:00",
        tokens: "0.5k",
        permissionMode: "Plan",
        managed: true,
        lastEvent: "",
        archived: false,
        statusReason: "Agent Control Plane restarted; reconnect the session to continue.",
        updatedAt: "2026-11-10 07:00:00",
      },
    ];
    let permissionPending = true;
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "get_pending_session_permission") {
        return permissionPending && args && "sessionId" in args && args.sessionId === "waiting-session" ? {
          requestId: "permission-1",
          title: "Run npm test",
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        } : null;
      }
      if (command === "list_agent_sessions") {
        if (!permissionPending) sessions[0].status = "running";
        return sessions;
      }
      if (command === "respond_session_permission") {
        expect(args).toEqual({ sessionId: "waiting-session", requestId: "permission-1", optionId: "allow-once" });
        permissionPending = false;
        sessions[0].status = "running";
        return undefined;
      }
      if (command === "get_session_transcript") return [];
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^Attention inbox/ }));

    expect(await screen.findAllByText("Run npm test")).toHaveLength(2);
    expect(screen.getByText("Session failed")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Items to review 2" })).toBeTruthy();
    expect(screen.queryByText("Review completed session")).toBeNull();
    expect(screen.queryByText("Session needs reconnect")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));

    await waitFor(() => {
      expect(screen.queryByText("Run npm test")).toBeNull();
      expect(screen.getByRole("heading", { name: "Items to review 1" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /Session failed/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open session" }));
    expect(await screen.findByRole("heading", { name: "Agent sessions" })).toBeTruthy();
    expect(await screen.findAllByText("Build the app")).toHaveLength(2);
  });

  it("registers a local folder from the add-project dialog", async () => {
    const project = {
      id: "/tmp/demo",
      name: "demo",
      path: "/tmp/demo",
      branch: "",
      currentCommit: "",
      gitState: "not-git" as const,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "register_project") return project;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(within(screen.getByRole("main")).getByRole("button", { name: /add project/i }));
    expect(screen.getByText(/Add any existing local folder/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Folder path"), {
      target: { value: "/tmp/demo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add folder" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("register_project", { path: "/tmp/demo" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("loads the empty agent sessions state from the backend", async () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));

    expect(await screen.findByText("No agent sessions yet")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("list_agent_sessions", { archived: false });
  });

  it.each([
    ["claudeCode", "Start Claude Code session"],
    ["copilot", "Start GitHub Copilot session"],
  ] as const)("starts a session with the selected enabled provider (%s)", async (provider, buttonName) => {
    const project = {
      id: "/work/project",
      name: "project",
      path: "/work/project",
      branch: "main",
      currentCommit: "abcdef0",
      gitState: "clean" as const,
      looping: false,
      agentTaskCreation: false,
    };
    const bothProvidersEnabled = {
      ...settings,
      copilot: { enabled: true },
      claudeCode: { enabled: true },
      defaultProvider: "claudeCode" as const,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [project];
      if (command === "list_agent_sessions") return [];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return bothProvidersEnabled;
      if (command === "start_agent_session") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));

    const providerSelect = await screen.findByRole("combobox", { name: "AGENT PROVIDER" });
    expect(providerSelect).toHaveProperty("value", "claudeCode");
    if (provider === "copilot") {
      fireEvent.change(providerSelect, { target: { value: "copilot" } });
    }
    fireEvent.change(screen.getByLabelText("TASK PROMPT"), {
      target: { value: "Add the feature" },
    });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(buttonName) }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("start_agent_session", {
      provider,
      projectId: project.id,
      task: "Add the feature",
      attachments: [],
    }));
  });

  it("renders a read-only session returned by the local backend", async () => {
    const session = {
      id: "observed-copilot-abc",
      externalSessionId: "sess_actual_42",
      project: "demo",
      task: "Observed Copilot CLI session",
      branch: "main",
      provider: "copilot",
      status: "running",
      step: "Running outside Agent Control Plane",
      elapsed: "2026-11-09 11:20:00",
      tokens: "0.0k",
      permissionMode: "unknown",
      managed: false,
      lastEvent: "Locally persisted read-only session",
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (command === "load_settings") return settings;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));

    expect((await screen.findAllByText("Observed Copilot CLI session")).length).toBe(2);
    expect(screen.getByText("Read only")).toBeTruthy();
    expect(screen.getByText("Locally persisted read-only session")).toBeTruthy();
    expect(screen.getByText("sess_actual_42")).toBeTruthy();
    expect(screen.queryByText("sess_8f31c2")).toBeNull();
  });

  it("archives a session and shows it in the archived session list", async () => {
    const session = {
      id: "session-to-archive",
      project: "demo",
      task: "Archive this session",
      branch: "main",
      provider: "copilot",
      status: "completed",
      step: "Finished",
      elapsed: "2026-11-09 11:20:00",
      tokens: "1.0k",
      permissionMode: "unknown",
      managed: true,
      lastEvent: "Completed",
    };
    let archived = false;
    invokeMock.mockImplementation(async (command, args) => {
      const input = (args ?? {}) as { archived?: boolean };
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "get_pending_session_permission") return null;
      if (command === "list_agent_sessions") {
        return input.archived ? (archived ? [session] : []) : (archived ? [] : [session]);
      }
      if (command === "get_session_transcript") return [];
      if (command === "set_session_archived") {
        archived = Boolean(input.archived);
        return undefined;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    expect((await screen.findAllByText("Archive this session")).length).toBe(2);

    fireEvent.click(screen.getByRole("button", { name: "Archive session" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("set_session_archived", {
      sessionId: "session-to-archive",
      archived: true,
    }));

    await screen.findByText("No agent sessions yet");
    fireEvent.click(screen.getByRole("button", { name: "Archived sessions" }));
    expect((await screen.findAllByText("Archive this session")).length).toBe(2);
    expect(invokeMock).toHaveBeenCalledWith("list_agent_sessions", { archived: true });

    fireEvent.click(screen.getByRole("button", { name: "Unarchive session" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("set_session_archived", {
      sessionId: "session-to-archive",
      archived: false,
    }));
  });

  it("resumes a Copilot session from its existing session id", async () => {
    const session = {
      id: "session-to-resume",
      project: "demo",
      task: "Resume this session",
      branch: "main",
      provider: "copilot",
      status: "completed",
      step: "Finished",
      elapsed: "2026-11-09 11:20:00",
      tokens: "1.0k",
      permissionMode: "unknown",
      managed: true,
      lastEvent: "Available to resume in Copilot CLI",
    };
    let resumed = false;
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [{
        ...session,
        status: resumed ? "idle" : "completed",
        step: resumed ? "Ready for your message" : "Finished",
      }];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return [];
      if (command === "start_agent_session") {
        resumed = true;
        return { ...session, status: "idle" };
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    expect(await screen.findByRole("button", { name: "Resume session" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Resume session" }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("start_agent_session", {
      provider: "copilot",
      projectId: null,
      task: "",
      resumeSessionId: "session-to-resume",
      attachments: [],
    }));
    expect(await screen.findByRole("button", { name: "Stop session" })).toBeEnabled();
  });

  it("sends a multiline chat message with an attachment when Enter is pressed", async () => {
    const session = {
      id: "managed-session",
      project: "demo",
      task: "Discuss the implementation",
      branch: "main",
      provider: "copilot",
      status: "idle",
      step: "Ready for your message",
      elapsed: "2026-11-09 11:20:00",
      tokens: "0.0k",
      permissionMode: "plan",
      managed: true,
      lastEvent: "",
      archived: false,
    };
    const transcript = [
      {
        role: "user",
        content: "What changed?\n\n# Task completion protocol\nEnd your response with one fenced apt-status JSON block. Use state `working` or `complete`.",
        timestamp: "2026-11-09 11:21:00",
      },
      {
        role: "assistant",
        content: "The session store is local.\n\n```apt-status\n{\"state\":\"complete\",\"note\":\"Ready\",\"gatePassed\":true}\n```",
        timestamp: "2026-11-09 11:21:01",
      },
    ];
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return transcript;
      if (command === "send_session_message") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const input = await screen.findByRole("textbox", { name: "Message Copilot" });
    expect(input.tagName).toBe("TEXTAREA");
    fireEvent.change(input, { target: { value: "What changed?" } });
    expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
    expect(invokeMock).not.toHaveBeenCalledWith("send_session_message", expect.anything());
    fireEvent.change(input, { target: { value: "What changed?\nPlease explain." } });
    vi.mocked(open).mockResolvedValueOnce(["/tmp/notes file.txt"]);
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByText("/tmp/notes file.txt");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(invokeMock).not.toHaveBeenCalledWith("send_session_message", expect.anything());
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_session_message", {
      sessionId: "managed-session",
      message: "What changed?\nPlease explain.",
      attachments: ["/tmp/notes file.txt"],
    }));
    expect(await screen.findByText("What changed?")).toBeTruthy();
    expect(await screen.findByText("The session store is local.")).toBeTruthy();
    expect(screen.queryByText(/apt-status|gatePassed/)).toBeNull();
    const compactTranscriptLines = document.querySelectorAll(".transcript:not(.full-transcript-body) .transcript-line");
    expect(compactTranscriptLines[0]).toHaveTextContent("The session store is local.");
    expect(compactTranscriptLines[0]).toHaveClass("active-line");
    expect(compactTranscriptLines[1]).toHaveTextContent("What changed?");
  });

  it("shows an error and keeps the selected attachment when its path is unavailable", async () => {
    const session = {
      id: "managed-session",
      project: "demo",
      task: "Discuss the implementation",
      branch: "main",
      provider: "copilot",
      status: "idle",
      step: "Ready for your message",
      elapsed: "2026-11-09 11:20:00",
      tokens: "0.0k",
      permissionMode: "plan",
      managed: true,
      lastEvent: "",
      archived: false,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "get_current_username") return "Test User";
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return [];
      if (command === "send_session_message") {
        throw new Error("Attached file is unavailable: /tmp/missing file.txt");
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Message Copilot" }), {
      target: { value: "Review this file" },
    });
    vi.mocked(open).mockResolvedValueOnce(["/tmp/missing file.txt"]);
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));
    await screen.findByText("/tmp/missing file.txt");
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Attached file is unavailable: /tmp/missing file.txt",
    );
    expect(screen.getByText("/tmp/missing file.txt")).toBeTruthy();
  });

  it("allows replying to a managed session waiting for user input", async () => {
    const session = {
      id: "waiting-session",
      project: "demo",
      task: "Choose an implementation",
      branch: "main",
      provider: "copilot",
      status: "waiting",
      step: "Waiting for your input",
      elapsed: "2026-11-09 11:20:00",
      tokens: "0.0k",
      permissionMode: "plan",
      managed: true,
      lastEvent: "Which approach should I use?",
      archived: false,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return [];
      if (command === "send_session_message") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const input = await screen.findByRole("textbox", { name: "Message Copilot" });

    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: "Use the simpler approach." } });
    fireEvent.click(screen.getByRole("button", { name: /Send/ }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("send_session_message", {
      sessionId: "waiting-session",
      message: "Use the simpler approach.",
      attachments: [],
    }));
  });

  it("stops a managed Copilot session", async () => {
    const session = {
      id: "managed-session",
      project: "demo",
      task: "Stop this session",
      branch: "main",
      provider: "copilot",
      status: "running",
      step: "Working",
      elapsed: "2026-11-09 11:20:00",
      tokens: "0.0k",
      permissionMode: "plan",
      managed: true,
      lastEvent: "Working",
      archived: false,
    };
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return [];
      if (command === "stop_agent_session") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    expect(await screen.findByRole("button", { name: "Stop session" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("stop_agent_session", {
        sessionId: "managed-session",
      });
    });
  });

  it("opens the full transcript modal, loads full history, filters messages, and closes", async () => {
    const session = {
      id: "long-session",
      project: "demo",
      task: "Refactor transcript viewer",
      branch: "feature/transcript",
      provider: "copilot",
      status: "completed",
      step: "Completed",
      elapsed: "2026-11-09 11:20:00",
      tokens: "4.2k",
      permissionMode: "plan",
      managed: true,
      lastEvent: "Done",
      archived: false,
    };
    const previewTranscript = [
      { role: "assistant", content: "Latest summary message", timestamp: "2026-11-09 11:25:00" },
    ];
    const fullTranscript = [
      { role: "user", content: "Initial prompt from earlier", timestamp: "2026-11-09 11:20:00" },
      {
        role: "activity",
        eventType: "tool_output",
        status: "completed",
        content: "Tool result tool-1",
        details: '{"content":"Found 3 passing tests"}',
        timestamp: "2026-11-09 11:24:00",
      },
      { role: "assistant", content: "Latest summary message", timestamp: "2026-11-09 11:25:00" },
    ];
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") {
        const payload = args as { sessionId?: string; full?: boolean } | undefined;
        return payload?.full ? fullTranscript : previewTranscript;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const openButton = await screen.findByRole("button", { name: /Open full transcript/i });
    fireEvent.click(openButton);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", {
        sessionId: "long-session",
        full: true,
      });
    });

    const dialog = await screen.findByRole("dialog", { name: "Refactor transcript viewer" });
    expect(dialog.textContent).toContain("Initial prompt from earlier");
    expect(dialog.textContent).toContain("Latest summary message");
    expect(dialog.textContent).toContain("3 entries");
    expect(dialog.textContent).toContain("TOOL OUTPUT");
    expect(dialog.textContent).toContain("completed");
    const transcriptLines = dialog.querySelectorAll(".full-transcript-body .transcript-line");
    expect(transcriptLines[0]).toHaveTextContent("Latest summary message");
    expect(transcriptLines[0]).toHaveClass("active-line");
    expect(transcriptLines[1]).toHaveTextContent("Tool result tool-1");
    expect(transcriptLines[2]).toHaveTextContent("Initial prompt from earlier");
    expect(screen.getByText("Tool result tool-1").closest(".transcript-line"))
      .toHaveClass("transcript-activity-line");
    expect(screen.getByText("Tool result tool-1").closest(".transcript-line"))
      .not.toHaveClass("activity-line");

    const filterInput = screen.getByRole("textbox", { name: "Filter transcript messages" });
    fireEvent.change(filterInput, { target: { value: "e" } });
    expect(dialog.textContent).toContain("Initial prompt from earlier");
    const filteredTranscriptLines = dialog.querySelectorAll(".full-transcript-body .transcript-line");
    expect(filteredTranscriptLines).toHaveLength(3);
    expect(filteredTranscriptLines[0]).toHaveTextContent("Latest summary message");
    expect(filteredTranscriptLines[2]).toHaveTextContent("Initial prompt from earlier");

    fireEvent.change(filterInput, { target: { value: "" } });
    const transcriptList = dialog.querySelector(".full-transcript-body") as HTMLDivElement;
    Object.defineProperty(transcriptList, "scrollHeight", { configurable: true, value: 600 });
    transcriptList.scrollTop = 500;
    fireEvent.click(screen.getByRole("button", { name: "Jump to top" }));
    expect(transcriptList.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringMatching(/Latest summary message[\s\S]*Initial prompt from earlier/),
      );
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Filter transcript by type" }), {
      target: { value: "activity" },
    });
    expect(dialog.textContent).toContain("Tool result tool-1");
    expect(dialog.textContent).not.toContain("Initial prompt from earlier");
    fireEvent.click(screen.getByText("Show details"));
    expect(dialog.textContent).toContain("Found 3 passing tests");
    expect(writeText.mock.calls[0][0]).toContain("Found 3 passing tests");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Refactor transcript viewer" })).toBeNull();
    });

    fireEvent.click(openButton);
    await screen.findByRole("dialog", { name: "Refactor transcript viewer" });
    fireEvent.click(screen.getByRole("button", { name: "Close full transcript" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Refactor transcript viewer" })).toBeNull();
    });
  });

  it("shows, filters, and autocompletes slash commands in the session chat input", async () => {
    const session = {
      id: "session-slash",
      externalSessionId: "agy-slash",
      project: "AgentControlPlane",
      task: "Slash command test",
      branch: "main",
      provider: "antigravity",
      status: "idle",
      step: "Prompt completed",
      elapsed: "2026-11-28 16:00:00",
      tokens: "0",
      contextTokens: null,
      contextWindowSize: null,
      lastEvent: "Ready",
      updatedAt: "2026-11-28 16:00:00",
      managed: true,
      archived: false,
    };
    const commands = [
      { name: "plan", description: "Create an implementation plan", inputHint: "topic" },
      { name: "compact", description: "Summarize the conversation", inputHint: null },
      { name: "help", description: "Show available commands", inputHint: null },
    ];
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [session];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_transcript") return [];
      if (command === "get_session_slash_commands") return commands;
      if (command === "send_session_message") return undefined;
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const input = (await screen.findByRole("textbox", { name: "Message Antigravity" })) as HTMLInputElement;

    fireEvent.change(input, { target: { value: "/" } });
    const listbox = await screen.findByRole("listbox", { name: "Slash commands" });
    expect(within(listbox).getAllByRole("option")).toHaveLength(3);

    fireEvent.change(input, { target: { value: "/co" } });
    const filteredOptions = within(screen.getByRole("listbox", { name: "Slash commands" })).getAllByRole("option");
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0].textContent).toContain("/compact");

    expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
    expect(input.value).toBe("/co");
    expect(invokeMock).not.toHaveBeenCalledWith("send_session_message", expect.anything());
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("/compact ");
    expect(screen.queryByRole("listbox", { name: "Slash commands" })).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith("send_session_message", expect.anything());

    fireEvent.change(input, { target: { value: "/" } });
    await screen.findByRole("listbox", { name: "Slash commands" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Tab" });
    expect(input.value).toBe("/compact ");

    fireEvent.change(input, { target: { value: "/" } });
    await screen.findByRole("listbox", { name: "Slash commands" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "Slash commands" })).toBeNull();
  });

  it("shows and autocompletes slash commands in Task Prompt and Task Brief", async () => {
    const project = {
      id: "proj-slash",
      name: "AgentControlPlane",
      path: "C:/repo",
      branch: "main",
      currentCommit: "abc1234",
      gitState: "clean",
      looping: false,
      agentTaskCreation: false,
    };
    const providerCommands = [
      { name: "plan", description: "Create an implementation plan", inputHint: null },
      { name: "review", description: "Review workspace changes", inputHint: null },
    ];
    invokeMock.mockImplementation(async (command) => {
      if (command === "list_projects") return [project];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [];
      if (command === "get_provider_slash_commands") return providerCommands;
      if (command === "list_project_tasks") return [];
    if (command === "list_scheduled_tasks") return [];
      if (command === "get_project_diff") return { files: [], summary: "", baseBranch: "main" };
      if (command === "list_project_git_refs") return [];
      if (command === "get_project_dependencies") return { manifests: [], errors: [] };
      if (command === "list_project_skills") return { global: [], project: [], errors: [] };
      if (command === "get_project_pipelines") return { runs: [], warning: null };
      if (command === "list_project_terminals") return [];
      throw new Error(`Unexpected command: ${command}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));
    const taskPrompt = (await screen.findByLabelText("TASK PROMPT")) as HTMLTextAreaElement;
    fireEvent.change(taskPrompt, { target: { value: "/pl" } });
    const promptListbox = await screen.findByRole("listbox", { name: "Slash commands" });
    expect(within(promptListbox).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(taskPrompt, { key: "Enter" });
    expect(taskPrompt.value).toBe("/plan ");

    fireEvent.click(screen.getByRole("button", { name: /AgentControlPlane/i }));
    fireEvent.click(await screen.findByRole("button", { name: /\+ New task/i }));
    const brief = (await screen.findByLabelText("Brief")) as HTMLTextAreaElement;
    fireEvent.change(brief, { target: { value: "First line\n/re" } });
    const briefListbox = await screen.findByRole("listbox", { name: "Slash commands" });
    expect(within(briefListbox).getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(brief, { key: "Tab" });
    expect(brief.value).toBe("First line\n/review ");
  });

  it("renders rich markdown, attachment chips, per-message actions, collapse, and live activity toggle in session transcripts", async () => {
    const longLines = Array.from({ length: 18 }, (_, i) => `Detail line ${i + 1}`).join("\n");
    const session = {
      id: "rich-chat-session",
      project: "AgentControlPlane",
      task: "Upgrade session chat messages",
      branch: "main",
      provider: "claudeCode",
      status: "completed",
      step: "Completed",
      elapsed: "2026-11-12 10:05:00",
      tokens: "420",
      permissionMode: "Auto-approve",
      managed: true,
      lastEvent: "Done",
      archived: false,
    };
    const otherSession = {
      ...session,
      id: "other-session",
      task: "Other session",
    };
    const userMarkdown = '## Request\n\nPlease check **auth**\n\nAttached files:\n- "/tmp/notes file.txt"';
    const assistantMarkdown = `### Done\n\nUpdated **handler**:\n\n\`\`\`ts\nconst ok = true;\n\`\`\`\n\n${longLines}`;
    const previewTranscript = [
      { role: "user", content: userMarkdown, timestamp: "2026-11-12 10:00:00" },
      { role: "assistant", content: assistantMarkdown, timestamp: "2026-11-12 10:01:00" },
    ];
    const fullTranscript = [
      { role: "user", content: userMarkdown, timestamp: "2026-11-12 10:00:00" },
      {
        role: "activity",
        eventType: "tool_call",
        status: "completed",
        content: "Ran vitest suite",
        details: "71 passed",
        timestamp: "2026-11-12 10:00:30",
      },
      { role: "assistant", content: assistantMarkdown, timestamp: "2026-11-12 10:01:00" },
    ];
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_projects") return [];
      if (command === "load_settings") return settings;
      if (command === "list_agent_sessions") return [session, otherSession];
      if (command === "get_pending_session_permission") return null;
      if (command === "get_session_slash_commands") return [];
      if (command === "get_provider_slash_commands") return [];
      if (command === "get_session_transcript") {
        const payload = args as { sessionId?: string; full?: boolean } | undefined;
        if (payload?.sessionId === "other-session") {
          return [{ role: "assistant", content: "Other reply", timestamp: "2026-11-12 10:02:00" }];
        }
        return payload?.full ? fullTranscript : previewTranscript;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    const { container } = render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Agent sessions" }));

    const liveTranscript = await waitFor(() => {
      const el = container.querySelector(".transcript:not(.full-transcript-body)");
      expect(el?.querySelectorAll(".transcript-line")).toHaveLength(2);
      return el as HTMLDivElement;
    });

    // Default live transcript calls get_session_transcript with { sessionId } only.
    expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", {
      sessionId: "rich-chat-session",
    });
    expect(invokeMock).not.toHaveBeenCalledWith("get_session_transcript", {
      sessionId: "rich-chat-session",
      full: true,
    });

    const liveLines = liveTranscript.querySelectorAll(".transcript-line");
    expect(liveLines[0]).toHaveClass("transcript-assistant-line", "active-line");
    expect(liveLines[1]).toHaveClass("transcript-user-line");

    // Structured Markdown for assistant & user, syntax-highlighted code block, attachment chip.
    expect(within(liveLines[0] as HTMLElement).getByRole("heading", { level: 3, name: "Done" })).toBeTruthy();
    expect(liveLines[0].querySelector(".transcript-code-lang")?.textContent).toBe("ts");
    expect(liveLines[0].querySelector("code.hljs")).toBeTruthy();
    expect(within(liveLines[1] as HTMLElement).getByRole("heading", { level: 2, name: "Request" })).toBeTruthy();
    const chip = liveLines[1].querySelector(".transcript-attachment-chip");
    expect(chip?.textContent).toBe("notes file.txt");
    expect(chip?.getAttribute("title")).toBe("/tmp/notes file.txt");

    // Long message collapses in Live transcript.
    const showMoreBtn = within(liveLines[0] as HTMLElement).getByRole("button", { name: "Show more" });
    expect(showMoreBtn).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(showMoreBtn);
    expect(within(liveLines[0] as HTMLElement).getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    // Per-message raw toggle & copy in Live transcript.
    const userRawBtn = within(liveLines[1] as HTMLElement).getByRole("button", { name: "Toggle raw message" });
    fireEvent.click(userRawBtn);
    expect(liveLines[1].querySelector("pre.transcript-raw")?.textContent).toBe(userMarkdown);
    fireEvent.click(userRawBtn);
    fireEvent.click(within(liveLines[1] as HTMLElement).getByRole("button", { name: "Copy message" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(userMarkdown));

    // Opt-in inline activity toggle in Live transcript.
    const activityToggle = screen.getByRole("button", { name: "Show activity" });
    expect(activityToggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(activityToggle);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", {
        sessionId: "rich-chat-session",
        full: true,
      });
    });
    await waitFor(() => {
      expect(liveTranscript.querySelectorAll(".transcript-line")).toHaveLength(3);
    });
    const activityRow = liveTranscript.querySelector(".transcript-activity-line");
    expect(activityRow).toBeTruthy();
    expect(activityRow).not.toHaveClass("activity-line");
    expect(activityRow?.textContent).toContain("TOOL CALL");
    expect(activityRow?.textContent).toContain("Ran vitest suite");
    expect(screen.getByRole("button", { name: "Hide activity" })).toHaveAttribute("aria-pressed", "true");

    // agent-session-updated refreshes inline activity while Show activity is enabled.
    invokeMock.mockClear();
    act(() => {
      testNotificationEvents.handlers.get("agent-session-updated")?.({
        payload: "rich-chat-session",
      });
    });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", {
        sessionId: "rich-chat-session",
        full: true,
      });
    });

    // Open full transcript modal: uncollapsed, structured markdown, unique toolbar Copy button.
    fireEvent.click(screen.getByRole("button", { name: /Open full transcript/i }));
    const dialog = await screen.findByRole("dialog", { name: "Upgrade session chat messages" });
    const fullLines = dialog.querySelectorAll(".full-transcript-body .transcript-line");
    expect(fullLines).toHaveLength(3);
    expect(fullLines[0]).toHaveClass("transcript-assistant-line", "active-line");
    expect(fullLines[1]).toHaveClass("transcript-activity-line");
    expect(fullLines[2]).toHaveClass("transcript-user-line");
    expect(within(dialog).queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
    expect(within(fullLines[0] as HTMLElement).getByRole("heading", { level: 3, name: "Done" })).toBeTruthy();

    writeText.mockClear();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy" }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copiedAll = writeText.mock.calls[0][0] as string;
    expect(copiedAll).toContain("const ok = true;");
    expect(copiedAll).toContain("Ran vitest suite");
    expect(copiedAll).toContain('"/tmp/notes file.txt"');
    expect(copiedAll).not.toContain("Copy code");

    fireEvent.click(screen.getByRole("button", { name: "Close full transcript" }));

    // Switching sessions resets Show activity back to false and calls default { sessionId } only.
    invokeMock.mockClear();
    fireEvent.click(screen.getByText("Other session"));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("get_session_transcript", {
        sessionId: "other-session",
      });
    });
    expect(screen.getByRole("button", { name: "Show activity" })).toHaveAttribute("aria-pressed", "false");
  });

  it("shows active scheduled tasks on the dashboard and opens the project Schedules tab on click", async () => {
    const project = {
      id: "/work/website",
      name: "website",
      path: "/work/website",
      branch: "main",
      currentCommit: "abcdef0",
      gitState: "clean" as const,
      looping: false,
      agentTaskCreation: false,
    };
    const scheduledTask = {
      id: "sched-1",
      projectId: project.id,
      projectName: project.name,
      title: "Nightly security scan",
      description: "Check dependencies for vulnerabilities.",
      provider: "claudeCode",
      mode: "acceptEdits",
      model: "auto",
      stepBudget: 25,
      autoApprove: false,
      useWorktree: true,
      enabled: true,
      scheduleKind: "cron",
      scheduleExpr: "0 2 * * *",
      scheduleSummary: "Every day at 02:00",
      timezone: "Local (UTC+08:00)",
      overlapPolicy: "skip",
      misfirePolicy: "skip",
      nextRunAt: "2026-12-30T18:00:00Z",
      lastRunAt: null,
      lastStatus: null,
      lastError: "",
      createdAt: "2026-12-29T00:00:00Z",
      updatedAt: "2026-12-29T00:00:00Z",
      attachmentPaths: [],
    };
    const defaultImplementation = invokeMock.getMockImplementation();
    invokeMock.mockImplementation(async (command, args) => {
      if (command === "list_projects") return [project];
      if (command === "list_scheduled_tasks") return [scheduledTask];
      if (!defaultImplementation) throw new Error("Missing invoke mock implementation");
      return defaultImplementation(command, args);
    });

    render(<App />);

    expect(await screen.findByText("1 active schedule across connected projects")).toBeTruthy();
    const upcomingBtn = await screen.findByRole("button", { name: /Nightly security scan/i });
    fireEvent.click(upcomingBtn);

    expect(await screen.findByRole("region", { name: "Scheduled tasks" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Schedules" })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByText("1 active · 0 paused")).toBeTruthy();
  });
});
