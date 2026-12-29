import { CSSProperties, FormEvent, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { isPermissionGranted, onAction, requestPermission } from "@tauri-apps/plugin-notification";
import appMetadata from "../package.json";
import { AttachmentPicker } from "./AttachmentPicker";
import { OpenTaskInVSCodeButton } from "./project/OpenTaskInVSCodeButton";
import {
  ProjectDependenciesTab,
  ProjectDiffsTab,
  ProjectPipelinesTab,
  ProjectSkillsTab,
  ProjectTasksTab,
  ProjectTerminalsTab,
} from "./project/ProjectFeatureTabs";
import { ProjectSchedulesTab, ScheduledTask } from "./project/ProjectSchedulesTab";
import {
  isActiveSessionStatus,
  LoadingSpinnerIcon,
  SESSION_STATUS_LABELS,
  SessionStatus,
  SessionStatusBadge,
  SessionStatusIcon,
} from "./SessionStatusIcon";
import { SlashCommand, SlashCommandMenu, useSlashCommandAutocomplete } from "./SlashCommandMenu";
import { TranscriptMessageBody } from "./TranscriptMessageBody";
import {
  getTranscriptDisplayContent,
  stripTaskCompletionProtocol,
  TranscriptMessage,
} from "./transcriptFormat";
import "./App.css";

export function getGreetingForLocalTime(date: Date): string {
  const hour = date.getHours();
  if (hour >= 5 && hour < 12) return "Good morning";
  if (hour >= 12 && hour < 17) return "Good afternoon";
  return "Good evening";
}

type Status = "healthy" | "running" | "waiting" | "failed" | "unknown";

type Project = {
  id: string;
  name: string;
  path: string;
  branch: string;
  currentCommit: string;
  gitState: "clean" | "dirty" | "not-git";
  looping: boolean;
  agentTaskCreation: boolean;
};

type PipelineRun = {
  id: string;
  name: string;
  status: string;
  conclusion: string | null;
  branch: string;
  url: string;
  createdAt: string;
  updatedAt: string;
};

type ProjectPipelines = {
  repository: string | null;
  configured: boolean;
  error: string | null;
  runs: PipelineRun[];
};

type DashboardPipelineRun = PipelineRun & {
  projectId: string;
  projectName: string;
};

type ProjectPipelineStatus = {
  status: Status;
  label: string;
};

type ProjectTaskSummary = {
  status: "backlog" | "in_progress" | "done";
  archived: boolean;
};

type ToolSettings = {
  enabled: boolean;
};

type Settings = {
  copilot: ToolSettings;
  gemini: ToolSettings;
  claudeCode: ToolSettings;
  antigravity: ToolSettings;
  githubUsername: string;
  githubAuthMethod: "token" | "cli";
  githubTokenConfigured: boolean;
  jiraEmail: string;
  jiraTokenConfigured: boolean;
  defaultProvider: "copilot" | "gemini" | "claudeCode" | "antigravity";
  transcriptFontSize: number;
  uiFontScale: number;
  notificationsEnabled: boolean;
  attentionNotificationsEnabled: boolean;
  taskCompletionNotificationsEnabled: boolean;
};

type AgentProvider = "copilot" | "claudeCode" | "antigravity";

type SettingsForm = Settings & { githubToken: string; jiraToken: string };

type NotificationStatus = "unknown" | "available" | "blocked";
type NotificationEvent = {
  category: "attention" | "taskResult";
  sessionId: string;
  requestId?: string;
  projectId?: string;
  taskId?: string;
  success?: boolean;
};

const taskReadyForReviewStep = "Task ready for review";

type AgentSession = {
  id: string;
  externalSessionId: string | null;
  project: string;
  task: string;
  branch: string;
  provider: string;
  status: SessionStatus;
  step: string;
  elapsed: string;
  tokens: string;
  contextTokens?: number | null;
  contextWindowSize?: number | null;
  permissionMode: "Plan" | "Accept edits" | "Auto";
  managed: boolean;
  lastEvent: string;
  archived: boolean;
  statusReason: string;
  updatedAt: string;
  taskDone: boolean;
  taskArchived: boolean;
  projectId?: string;
  taskId?: string | null;
  worktreePath?: string | null;
};

type PermissionRequest = {
  requestId: string;
  title: string;
  options: { optionId: string; name: string; kind: string }[];
};

type AttentionKind = "permission" | "failure" | "task-turn";

type AttentionItem = {
  id: string;
  sessionId: string;
  kind: AttentionKind;
  priority: "High" | "Medium" | "Low";
  title: string;
  project: string;
  branch: string;
  agent: string;
  updatedAt: string;
  summary: string;
  context: string;
  permissionRequest?: PermissionRequest;
};

const attentionFilters: Array<{ label: string; kind: AttentionKind | "all" }> = [
  { label: "All items", kind: "all" },
  { label: "Permissions", kind: "permission" },
  { label: "Agent turns", kind: "task-turn" },
  { label: "Failures", kind: "failure" },
];

async function loadAttentionItemsFromBackend(sessions?: AgentSession[]): Promise<AttentionItem[]> {
  const loadedSessions = sessions ?? await invoke<AgentSession[]>("list_agent_sessions", { archived: false });
  return attentionItemsFromSessions(loadedSessions);
}

async function attentionItemsFromSessions(sessions: AgentSession[]): Promise<AttentionItem[]> {
  const permissionResults = await Promise.all(sessions.map(async (session) => [
    session.id,
    await invoke<PermissionRequest | null>("get_pending_session_permission", { sessionId: session.id }),
  ] as const));
  const permissions = new Map(permissionResults.filter(([, permission]) => permission !== null));

  return sessions.flatMap((session): AttentionItem[] => {
    const permissionRequest = permissions.get(session.id) ?? undefined;
    if (permissionRequest) {
      return [{
        id: `${session.id}:permission:${permissionRequest.requestId}`,
        sessionId: session.id,
        kind: "permission" as const,
        priority: "High" as const,
        title: permissionRequest.title,
        project: session.project,
        branch: session.branch,
        agent: session.provider,
        updatedAt: session.updatedAt,
        summary: session.task,
        context: `${permissionRequest.options.length} permission option${permissionRequest.options.length === 1 ? "" : "s"} available.`,
        permissionRequest,
      }];
    }

    if (session.status === "waiting") {
      return [{
        id: `${session.id}:waiting`,
        sessionId: session.id,
        kind: "failure" as const,
        priority: "High" as const,
        title: "Session is waiting",
        project: session.project,
        branch: session.branch,
        agent: session.provider,
        updatedAt: session.updatedAt,
        summary: session.statusReason || session.lastEvent || session.step,
        context: "The session is waiting, but its active permission request is unavailable. Open the session to inspect it.",
      }];
    }

    if (session.status === "idle" && session.projectId && session.taskId) {
      return [{
        id: `${session.id}:task-turn`,
        sessionId: session.id,
        kind: "task-turn" as const,
        priority: "Medium" as const,
        title: "Agent finished its turn",
        project: session.project,
        branch: session.branch,
        agent: session.provider,
        updatedAt: session.updatedAt,
        summary: session.task,
        context: "The agent finished this turn and is ready for your response.",
      }];
    }

    if (session.status === "failed") {
      return [{
        id: `${session.id}:failed`,
        sessionId: session.id,
        kind: "failure" as const,
        priority: "High" as const,
        title: "Session failed",
        project: session.project,
        branch: session.branch,
        agent: session.provider,
        updatedAt: session.updatedAt,
        summary: session.statusReason || session.lastEvent || session.step,
        context: session.step,
      }];
    }

    return [];
  });
}

function providerLabel(provider: string) {
  switch (provider) {
    case "copilot": return "GitHub Copilot";
    case "claudeCode": return "Claude Code";
    case "antigravity": return "Antigravity";
    case "gemini": return "Gemini CLI";
    default: return provider;
  }
}

function formatLocalTimestamp(value: string) {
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

function formatTokenCount(value: number) {
  return value < 1000 ? String(value) : `${(value / 1000).toFixed(1)}k`;
}

function formatContextWindow(session: AgentSession) {
  if (session.contextTokens == null || session.contextWindowSize == null) {
    return "Not reported";
  }
  const utilization = session.contextWindowSize === 0
    ? 0
    : Math.round((session.contextTokens / session.contextWindowSize) * 100);
  return `${formatTokenCount(session.contextTokens)} / ${formatTokenCount(session.contextWindowSize)} (${utilization}%)`;
}

const emptyToolSettings = (): ToolSettings => ({
  enabled: false,
});

const emptySettings = (): Settings => ({
  copilot: emptyToolSettings(),
  gemini: emptyToolSettings(),
  claudeCode: emptyToolSettings(),
  antigravity: emptyToolSettings(),
  githubUsername: "",
  githubAuthMethod: "token",
  githubTokenConfigured: false,
  jiraEmail: "",
  jiraTokenConfigured: false,
  defaultProvider: "claudeCode",
  transcriptFontSize: 16,
  uiFontScale: 100,
  notificationsEnabled: true,
  attentionNotificationsEnabled: true,
  taskCompletionNotificationsEnabled: true,
});

const navItems = [
  ["⌂", "Dashboard"],
  ["▣", "Projects"],
  ["◉", "Agent sessions"],
  ["!", "Attention inbox"],
  ["✓", "Task outcomes"],
  ["⚙", "Settings"],
];

const projectSections = [
  { id: "tasks", label: "Tasks" },
  { id: "schedules", label: "Schedules" },
  { id: "diffs", label: "Diffs" },
  { id: "sessions", label: "Sessions" },
  { id: "terminals", label: "Terminals" },
  { id: "pipelines", label: "Pipelines" },
  { id: "dependencies", label: "Dependencies" },
  { id: "skills", label: "Skills" },
] as const;

type ProjectSection = (typeof projectSections)[number]["id"];

function StatusBadge({ status, label }: { status: Status; label?: string }) {
  const labels: Record<Status, string> = {
    healthy: "Healthy",
    running: "Running",
    waiting: "Waiting",
    failed: "Failed",
    unknown: "Unknown",
  };
  return (
    <span className={`status status-${status}`}>
      <span className="status-dot" aria-hidden="true" />
      {label ?? labels[status]}
    </span>
  );
}

function pipelineRunStatus(run: PipelineRun): ProjectPipelineStatus {
  if (run.status === "completed") {
    switch (run.conclusion) {
      case "success":
        return { status: "healthy", label: "Healthy" };
      case "failure":
      case "timed_out":
      case "startup_failure":
        return { status: "failed", label: "Failed" };
      case "cancelled":
        return { status: "unknown", label: "Cancelled" };
      default:
        return { status: "unknown", label: run.conclusion ?? "Completed" };
    }
  }
  if (run.status === "in_progress") return { status: "running", label: "Running" };
  if (run.status === "queued" || run.status === "waiting" || run.status === "pending") {
    return { status: "waiting", label: run.status === "queued" ? "Queued" : "Waiting" };
  }
  return { status: "unknown", label: run.status || "Unknown" };
}

function dashboardProjectPipelineStatus(snapshot: ProjectPipelines | null): ProjectPipelineStatus {
  if (!snapshot) return { status: "unknown", label: "Unavailable" };
  if (!snapshot.configured) return { status: "unknown", label: "Not configured" };
  const latestRun = [...snapshot.runs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return latestRun ? pipelineRunStatus(latestRun) : { status: "unknown", label: "No runs" };
}

function GithubIssueHostSettings() {
  const [hosts, setHosts] = useState<{ host: string; method: string }[]>([]);
  const [host, setHost] = useState("");
  const [method, setMethod] = useState("cli");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const tokenRef = useRef<HTMLInputElement>(null);

  async function loadHosts() {
    const result = await invoke<{ host: string; method: string }[]>("list_github_issue_hosts");
    if (!Array.isArray(result)) throw new Error("Unable to read GitHub host settings.");
    setHosts(result);
  }

  useEffect(() => {
    void loadHosts().catch((reason) => setMessage(reason instanceof Error ? reason.message : String(reason)));
  }, []);

  async function saveHost() {
    setBusy(true);
    setMessage("");
    const token = tokenRef.current?.value ?? "";
    if (tokenRef.current) tokenRef.current.value = "";
    try {
      await invoke("configure_github_issue_host", { host: host.trim(), method, token });
      await loadHosts();
      setMessage("GitHub issue host saved.");
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="github-issue-import-settings">
      <div className="github-issue-import-header">
        <div><h3>GitHub issue import hosts</h3><span>GitHub.com uses the GitHub connection above. Add each Enterprise host here; credentials are stored per host in the OS vault.</span></div>
      </div>
      {hosts.length > 0 && (
        <div className="github-issue-host-list">
          <span>Configured hosts</span>
          <div>{hosts.map((entry) => (
            <button
              key={entry.host}
              type="button"
              className="text-button"
              onClick={() => {
                setHost(entry.host);
                setMethod(entry.method);
                if (tokenRef.current) tokenRef.current.value = "";
              }}
            >
              {entry.host} ({entry.method === "cli" ? "GitHub CLI" : "PAT"})
            </button>
          ))}</div>
        </div>
      )}
      <div className="github-fields">
        <div><label className="field-label" htmlFor="github-issue-host">ENTERPRISE HOST</label><input id="github-issue-host" className="settings-input" value={host} onChange={(event) => { setHost(event.currentTarget.value); setMethod("cli"); }} placeholder="github.company.com" /></div>
        <div><label className="field-label" htmlFor="github-issue-auth">AUTHENTICATION</label><select id="github-issue-auth" className="settings-input" value={method} onChange={(event) => setMethod(event.currentTarget.value)}><option value="cli">GitHub CLI</option><option value="token">Personal access token</option></select></div>
        {method === "token" && <div><label className="field-label" htmlFor="github-issue-token">PERSONAL ACCESS TOKEN</label><input id="github-issue-token" className="settings-input" type="password" autoComplete="new-password" ref={tokenRef} placeholder="Leave blank to keep saved token" /></div>}
      </div>
      <button type="button" className="project-feature-button" disabled={busy || !host.trim()} onClick={() => void saveHost()}>{busy ? "Saving…" : "Save issue host"}</button>
      {message && <p role="status">{message}</p>}
    </div>
  );
}

function SettingsView({
  settings,
  setSettings,
  onSave,
  saving,
  notificationStatus,
  notificationError,
  testingNotification,
  notificationTestFeedback,
  onCheckNotificationPermission,
  onSendTestNotification,
}: {
  settings: SettingsForm;
  setSettings: (settings: SettingsForm) => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
  saving: boolean;
  notificationStatus: NotificationStatus;
  notificationError: string;
  testingNotification: boolean;
  notificationTestFeedback: string;
  onCheckNotificationPermission: () => void;
  onSendTestNotification: () => void;
}) {
  const updateTool = (key: "copilot" | "claudeCode" | "antigravity", field: keyof ToolSettings, value: boolean) => {
    setSettings({ ...settings, [key]: { ...settings[key], [field]: value } });
  };
  const tools = [
    { key: "copilot" as const, label: "GitHub Copilot CLI", command: "copilot login", description: "Run copilot login in a terminal to start the browser-based GitHub sign-in flow." },
    { key: "claudeCode" as const, label: "Claude Code CLI", command: "claude", description: "Start Claude and follow the sign-in flow. Use /login inside Claude Code to switch accounts." },
    { key: "antigravity" as const, label: "Antigravity CLI", command: "agy acp --login", description: "Run agy to sign in with Google in a browser, or agy acp --login for terminal sign-in." },
  ];

  return (
    <form className="settings-page" onSubmit={onSave}>
      <header className="settings-header">
        <div><p className="eyebrow">APPLICATION SETTINGS</p><h1>Integrations</h1><p className="subtitle">Configure local agent CLIs and your GitHub connection.</p></div>
        <button className="primary-button" type="submit" disabled={saving}>{saving ? "Saving…" : "Save settings"}</button>
      </header>
      <section className="settings-section">
        <div className="section-header"><div><h2>Agent providers</h2><span className="section-caption">Executables run locally through the Rust supervisor.</span></div></div>
        <div className="provider-grid">
          {tools.map((tool) => {
            const value = settings[tool.key];
            return (
              <article className="provider-card" key={tool.key}>
                <div className="provider-title"><div className="provider-logo">{tool.label.charAt(0)}</div><div><h3>{tool.label}</h3><span>{tool.description}</span></div><label className="toggle"><input type="checkbox" checked={value.enabled} onChange={(event) => updateTool(tool.key, "enabled", event.currentTarget.checked)} /><span /></label></div>
                <div className="login-command"><code>{tool.command}</code><span>Use the CLI's own login and credential storage.</span></div>
                <span className={`setup-state ${value.enabled ? "configured" : ""}`}><span /> {value.enabled ? "Enabled for delegation" : "Disabled"}</span>
              </article>
            );
          })}
        </div>
      </section>
      <section className="settings-section">
        <div className="section-header"><div><h2>Default AI agent</h2><span className="section-caption">New delegated tasks use this provider unless a task overrides it.</span></div></div>
        <div className="default-agent-card">
          {tools.map((tool) => <label className="agent-option" key={tool.key}><input type="radio" name="defaultProvider" value={tool.key} checked={settings.defaultProvider === tool.key} onChange={() => setSettings({ ...settings, defaultProvider: tool.key })} /><span><strong>{tool.label}</strong><small>{tool.command}</small></span></label>)}
        </div>
      </section>
      <section className="settings-section">
        <div className="section-header"><div><h2>Transcript display</h2><span className="section-caption">Choose a comfortable size for live session output.</span></div></div>
        <div className="transcript-settings-card">
          <label className="transcript-size-control" htmlFor="transcript-font-size">
            <span><strong>Live transcript text size</strong><small>Applies to the transcript in Agent sessions.</small></span>
            <select
              id="transcript-font-size"
              className="settings-input transcript-size-select"
              value={settings.transcriptFontSize}
              onChange={(event) => setSettings({ ...settings, transcriptFontSize: Number(event.currentTarget.value) })}
            >
              {[12, 14, 16, 18, 20, 22, 24].map((size) => <option value={size} key={size}>{size}px</option>)}
            </select>
          </label>
        </div>
      </section>
      <section className="settings-section">
        <div className="section-header"><div><h2>Application text size</h2><span className="section-caption">Adjust the size of text and controls throughout the app.</span></div></div>
        <div className="transcript-settings-card">
          <label className="transcript-size-control" htmlFor="ui-font-scale">
            <span><strong>Application text size</strong><small>Applies across all pages.</small></span>
            <select
              id="ui-font-scale"
              className="settings-input transcript-size-select"
              value={settings.uiFontScale}
              onChange={(event) => setSettings({ ...settings, uiFontScale: Number(event.currentTarget.value) })}
            >
              {[100, 110, 120, 130].map((scale) => <option value={scale} key={scale}>{scale}%</option>)}
            </select>
          </label>
        </div>
      </section>
      <section className="settings-section">
        <div className="section-header"><div><h2>Notifications</h2><span className="section-caption">System notifications for agent attention and task results.</span></div></div>
        <div className="notifications-card">
          <label className="notification-preference">
            <span><strong>Enable notifications</strong><small>Master switch for system notifications.</small></span>
            <span className="toggle"><input aria-label="Enable notifications" type="checkbox" checked={settings.notificationsEnabled} onChange={(event) => setSettings({ ...settings, notificationsEnabled: event.currentTarget.checked })} /><span /></span>
          </label>
          <label className="notification-preference">
            <span><strong>Attention</strong><small>Notify when an agent needs you to respond or act.</small></span>
            <span className="toggle"><input aria-label="Attention notifications" type="checkbox" checked={settings.attentionNotificationsEnabled} onChange={(event) => setSettings({ ...settings, attentionNotificationsEnabled: event.currentTarget.checked })} /><span /></span>
          </label>
          <label className="notification-preference">
            <span><strong>Task completion</strong><small>Notify when an assigned task succeeds or fails.</small></span>
            <span className="toggle"><input aria-label="Task completion notifications" type="checkbox" checked={settings.taskCompletionNotificationsEnabled} onChange={(event) => setSettings({ ...settings, taskCompletionNotificationsEnabled: event.currentTarget.checked })} /><span /></span>
          </label>
          <div className={`notification-os-status ${notificationStatus}`}>
            <strong>{notificationStatus === "blocked" ? "Notifications blocked" : notificationStatus === "available" ? "Notification API ready" : "Notification permission not checked"}</strong>
            <p>{notificationStatus === "blocked"
              ? "The permission check or notification request was blocked. Enable notifications for Agent Control Plane in Windows Settings > System > Notifications, macOS System Settings > Notifications, or your Linux desktop's notification settings."
              : "Delivery is controlled by the operating system and desktop environment; this app cannot confirm that a notification was displayed. If no notification appears, check your OS notification settings."}</p>
            {notificationTestFeedback && <p className="notification-test-feedback" role="status">{notificationTestFeedback}</p>}
            {notificationError && <p role="alert">{notificationError}</p>}
            <div className="notification-os-actions">
              <button
                className="secondary-button notification-test-button"
                type="button"
                onClick={onSendTestNotification}
                disabled={testingNotification}
              >
                {testingNotification ? "Sending…" : "Send test notification"}
              </button>
              {notificationStatus === "blocked" && <button className="text-button" type="button" onClick={onCheckNotificationPermission}>Check permission again</button>}
            </div>
          </div>
        </div>
      </section>
      <section className="settings-section">
        <div className="section-header"><div><h2>Jira connection</h2><span className="section-caption">Import Jira tickets into a project task using your Jira account and the default AI agent.</span></div></div>
        <div className="github-card">
          <div className="github-heading"><div className="github-logo" aria-hidden="true">J</div><div><h3>Jira account</h3><span>Credentials are stored securely in your operating system credential vault.</span></div><span className={`github-connection-state ${settings.jiraTokenConfigured ? "configured" : ""}`}><span aria-hidden="true" />{settings.jiraTokenConfigured ? "Token saved" : "Not connected"}</span></div>
          <div className="github-fields">
            <div><label className="field-label" htmlFor="jira-email">JIRA EMAIL</label><input id="jira-email" className="settings-input" type="email" autoComplete="email" value={settings.jiraEmail} onChange={(event) => setSettings({ ...settings, jiraEmail: event.currentTarget.value })} placeholder="you@example.com" /></div>
            <div><label className="field-label" htmlFor="jira-token">JIRA API TOKEN</label><input id="jira-token" className="settings-input" type="password" autoComplete="new-password" value={settings.jiraToken} onChange={(event) => setSettings({ ...settings, jiraToken: event.currentTarget.value })} placeholder={settings.jiraTokenConfigured ? "Leave blank to keep saved token" : "Paste your Jira API token"} /><span className="github-field-help">A saved token is kept when this field is left blank.</span></div>
          </div>
        </div>
      </section>
      <section className="settings-section">
        <div className="section-header"><div><h2>GitHub connection</h2><span className="section-caption">Choose how Agent Control Plane authenticates with GitHub.</span></div></div>
        <div className="github-card">
          <div className="github-heading"><div className="github-logo" aria-hidden="true">GH</div><div><h3>GitHub account</h3><span>Used for Actions, releases, repository analytics, and deep links.</span></div><span className={`github-connection-state ${settings.githubAuthMethod === "cli" ? "cli-selected" : settings.githubTokenConfigured ? "configured" : ""}`}><span aria-hidden="true" />{settings.githubAuthMethod === "cli" ? "GitHub CLI selected" : settings.githubTokenConfigured ? "Token saved" : "Not connected"}</span></div>
          <fieldset className="github-auth-methods">
            <legend>Connection method</legend>
            <label className={`github-auth-option ${settings.githubAuthMethod === "token" ? "selected" : ""}`}>
              <input
                type="radio"
                name="githubAuthMethod"
                value="token"
                checked={settings.githubAuthMethod === "token"}
                onChange={() => setSettings({ ...settings, githubAuthMethod: "token" })}
              />
              <span className="github-auth-icon token" aria-hidden="true">PAT</span>
              <span className="github-auth-copy"><strong>Personal access token</strong><small>Paste a token and store it in your OS credential vault.</small></span>
            </label>
            <label className={`github-auth-option ${settings.githubAuthMethod === "cli" ? "selected" : ""}`}>
              <input
                type="radio"
                name="githubAuthMethod"
                value="cli"
                checked={settings.githubAuthMethod === "cli"}
                onChange={() => setSettings({ ...settings, githubAuthMethod: "cli" })}
              />
              <span className="github-auth-icon cli" aria-hidden="true">gh</span>
              <span className="github-auth-copy"><strong>GitHub CLI</strong><small>Reuse the credentials from your existing <code>gh</code> login.</small></span>
            </label>
          </fieldset>
          {settings.githubAuthMethod === "token" ? (
            <div className="github-fields">
              <div><label className="field-label" htmlFor="github-username">GITHUB USERNAME <span>(OPTIONAL)</span></label><input id="github-username" className="settings-input" value={settings.githubUsername} onChange={(event) => setSettings({ ...settings, githubUsername: event.currentTarget.value })} placeholder="octocat" /></div>
              <div><label className="field-label" htmlFor="github-token">PERSONAL ACCESS TOKEN</label><input id="github-token" className="settings-input" type="password" autoComplete="new-password" value={settings.githubToken} onChange={(event) => setSettings({ ...settings, githubToken: event.currentTarget.value })} placeholder={settings.githubTokenConfigured ? "Leave blank to keep saved token" : "ghp_…"} /><span className="github-field-help">Saved securely in your operating system credential vault.</span></div>
            </div>
          ) : (
            <div className="github-cli-details">
              <span className="github-cli-mark" aria-hidden="true">$</span>
              <div><strong>Use your existing GitHub CLI login</strong><p>Run this once in a terminal if you have not authenticated yet:</p><code>gh auth login</code><small>GitHub requests will use the CLI’s secure credential store. No token is copied into this app.</small></div>
            </div>
          )}
          <GithubIssueHostSettings />
        </div>
      </section>
    </form>
  );
}

function AgentSessionsView({
  settings,
  transcriptFontSize,
  initialSessionId,
  initialArchived = false,
  projectId,
}: {
  settings: Settings;
  transcriptFontSize: number;
  initialSessionId?: string;
  initialArchived?: boolean;
  projectId?: string;
}) {
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [selectedId, setSelectedId] = useState(initialSessionId ?? "");
  const [filter, setFilter] = useState<"all" | SessionStatus>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState(projectId ?? "");
  const [task, setTask] = useState("");
  const [taskAttachments, setTaskAttachments] = useState<string[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<AgentProvider | null>(null);
  const [starting, setStarting] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [stoppingSession, setStoppingSession] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [transcript, setTranscript] = useState<TranscriptMessage[]>([]);
  const [liveShowActivity, setLiveShowActivity] = useState(false);
  const [fullTranscriptOpen, setFullTranscriptOpen] = useState(false);
  const [fullTranscript, setFullTranscript] = useState<TranscriptMessage[]>([]);
  const [fullTranscriptLoading, setFullTranscriptLoading] = useState(false);
  const [fullTranscriptError, setFullTranscriptError] = useState("");
  const [fullTranscriptQuery, setFullTranscriptQuery] = useState("");
  const [fullTranscriptTypeFilter, setFullTranscriptTypeFilter] = useState<"all" | "messages" | "activity">("all");
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const liveShowActivityRef = useRef(false);
  const fullTranscriptOpenRef = useRef(false);
  const fullTranscriptListRef = useRef<HTMLDivElement | null>(null);
  const [messageDraft, setMessageDraft] = useState("");
  const [messageAttachments, setMessageAttachments] = useState<string[]>([]);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const [providerSlashCommands, setProviderSlashCommands] = useState<SlashCommand[]>([]);
  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);
  const taskPromptRef = useRef<HTMLTextAreaElement | null>(null);
  const [permissionRequest, setPermissionRequest] = useState<PermissionRequest | null>(null);
  const [archivedView, setArchivedView] = useState(initialArchived);
  const [renamingSession, setRenamingSession] = useState(false);
  const [sessionNameDraft, setSessionNameDraft] = useState("");
  const [savingSessionName, setSavingSessionName] = useState(false);
  const selectedSession = sessions.find((session) => session.id === selectedId) ?? sessions[0];
  const enabledProviders: { id: AgentProvider; label: string }[] = [
    ...(settings.copilot.enabled ? [{ id: "copilot" as const, label: "GitHub Copilot CLI" }] : []),
    ...(settings.claudeCode.enabled ? [{ id: "claudeCode" as const, label: "Claude Code CLI" }] : []),
    ...(settings.antigravity.enabled ? [{ id: "antigravity" as const, label: "Antigravity CLI" }] : []),
  ];
  const activeProvider = selectedProvider && enabledProviders.some((provider) => provider.id === selectedProvider)
    ? selectedProvider
    : enabledProviders.find((provider) => provider.id === settings.defaultProvider)?.id
      ?? enabledProviders[0]?.id
      ?? null;
  const activeProviderLabel = activeProvider ? providerLabel(activeProvider) : "Agent";
  const chatInputDisabled = !selectedSession || !selectedSession.managed || sendingMessage || !!permissionRequest || selectedSession.status === "running" || selectedSession.status === "starting";
  const chatSlash = useSlashCommandAutocomplete({
    commands: slashCommands,
    value: messageDraft,
    onChange: setMessageDraft,
    disabled: chatInputDisabled,
    inputRef: replyInputRef,
  });
  const taskPromptSlash = useSlashCommandAutocomplete({
    commands: providerSlashCommands,
    value: task,
    onChange: setTask,
    disabled: starting || !activeProvider,
    inputRef: taskPromptRef,
  });
  const taskPromptField = <>
    <label className="field-label" htmlFor="session-task">TASK PROMPT</label>
    <div className="slash-command-anchor">
      <SlashCommandMenu
        isOpen={taskPromptSlash.isOpen}
        commands={taskPromptSlash.filteredCommands}
        activeIndex={taskPromptSlash.activeIndex}
        onSelect={taskPromptSlash.selectCommand}
        onHover={taskPromptSlash.setActiveIndex}
      />
      <textarea
        ref={taskPromptRef}
        id="session-task"
        className="session-task-input"
        value={task}
        onChange={(event) => taskPromptSlash.handleChange(event.currentTarget.value)}
        onKeyDown={taskPromptSlash.handleKeyDown}
        placeholder={`Describe what ${activeProviderLabel} should work on`}
        rows={3}
      />
    </div>
    <AttachmentPicker paths={taskAttachments} onChange={setTaskAttachments} disabled={starting} />
  </>;
  const selectedSessionProviderName = selectedSession?.provider === "copilot"
    ? "Copilot"
    : selectedSession ? providerLabel(selectedSession.provider) : "Agent";
  const providerPicker = <div className="session-provider-picker">
    <label className="field-label" htmlFor="session-provider">AGENT PROVIDER</label>
    <select
      id="session-provider"
      className="settings-input"
      value={activeProvider ?? ""}
      disabled={enabledProviders.length < 2}
      onChange={(event) => {
        const value = event.currentTarget.value;
        if (value === "copilot" || value === "claudeCode" || value === "antigravity") setSelectedProvider(value);
      }}
    >
      {enabledProviders.map((provider) => <option value={provider.id} key={provider.id}>{provider.label}</option>)}
    </select>
    {enabledProviders.length === 0 && <span className="session-provider-help">Enable Copilot CLI, Claude Code CLI, or Antigravity CLI in Settings to start an agent session.</span>}
  </div>;
  const visibleSessions = sessions.filter((session) => {
    const matchesFilter = filter === "all" || session.status === filter;
    const searchable = `${session.project} ${session.task} ${session.branch}`.toLowerCase();
    return matchesFilter && searchable.includes(query.toLowerCase());
  });
  const visibleTranscript = transcript
    .map((message) => ({ ...message, content: getTranscriptDisplayContent(message) }))
    .filter((message) => message.role !== "assistant" || message.content.length > 0)
    .reverse();
  const visibleFullTranscript = fullTranscript
    .map((message) => ({ ...message, content: getTranscriptDisplayContent(message) }))
    .filter((message) => message.role !== "assistant" || message.content.length > 0)
    .reverse();
  const normalizedFullTranscriptQuery = fullTranscriptQuery.trim().toLowerCase();
  const filteredFullTranscript = normalizedFullTranscriptQuery
    ? visibleFullTranscript.filter((message) => {
      const roleLabel = message.role === "activity"
        ? `${message.eventType ?? "activity"} ${message.status ?? ""}`
        : message.role === "user" ? "you" : selectedSession?.provider.toLowerCase() ?? "agent";
      return (
        message.content.toLowerCase().includes(normalizedFullTranscriptQuery) ||
        roleLabel.toLowerCase().includes(normalizedFullTranscriptQuery) ||
        (message.details?.toLowerCase().includes(normalizedFullTranscriptQuery) ?? false)
      );
    })
    : visibleFullTranscript;
  const filteredFullTranscriptByType = filteredFullTranscript.filter((message) =>
    fullTranscriptTypeFilter === "all" ||
    (fullTranscriptTypeFilter === "activity" ? message.role === "activity" : message.role !== "activity"),
  );

  useEffect(() => {
    liveShowActivityRef.current = liveShowActivity;
  }, [liveShowActivity]);

  useEffect(() => {
    fullTranscriptOpenRef.current = fullTranscriptOpen;
  }, [fullTranscriptOpen]);

  useEffect(() => {
    if (!fullTranscriptOpen) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setFullTranscriptOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [fullTranscriptOpen]);

  useEffect(() => {
    void loadSessions(archivedView);
    void invoke<Project[]>("list_projects").then((loaded) => {
      setProjects(loaded);
      setSelectedProjectId(projectId ?? loaded[0]?.id ?? "");
    }).catch((reason) => {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    });
  }, [archivedView, projectId]);

  useEffect(() => {
    if (!activeProvider) {
      setProviderSlashCommands([]);
      return;
    }
    void invoke<SlashCommand[]>("get_provider_slash_commands", {
      provider: activeProvider,
    }).then((loaded) => {
      setProviderSlashCommands(Array.isArray(loaded) ? loaded : []);
    }).catch(() => {
      setProviderSlashCommands([]);
    });
  }, [activeProvider]);

  useEffect(() => {
    setLiveShowActivity(false);
    liveShowActivityRef.current = false;
    setFullTranscriptOpen(false);
    setFullTranscript([]);
    setFullTranscriptError("");
    setFullTranscriptQuery("");
    setFullTranscriptTypeFilter("all");
    setCopiedTranscript(false);
    setMessageAttachments([]);
    if (!selectedSession) {
      setTranscript([]);
      return;
    }
    void loadTranscript(selectedSession.id, false);
  }, [selectedSession?.id]);

  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let unsubscribePermission: (() => void) | undefined;
    setPermissionRequest(null);
    void listen<string>("agent-session-updated", (event) => {
      void loadSessions();
      if (event.payload === selectedSession?.id) {
        void loadTranscript(event.payload);
        if (fullTranscriptOpenRef.current) {
          void loadFullTranscript(event.payload, false);
        }
      }
    }).then((unlisten) => {
      unsubscribe = unlisten;
    });
    void listen<{ sessionId: string; permission: PermissionRequest }>("agent-session-permission-requested", (event) => {
      if (event.payload.sessionId === selectedSession?.id) {
        setPermissionRequest(event.payload.permission);
      }
    }).then((unlisten) => {
      unsubscribePermission = unlisten;
    });
    let unsubscribeActivityError: (() => void) | undefined;
    void listen<{ sessionId: string; error: string }>("agent-session-activity-error", (event) => {
      if (event.payload.sessionId === selectedSession?.id) {
        const message = `Unable to capture or save session activity: ${event.payload.error}`;
        setLoadError(message);
        setFullTranscriptError(message);
      }
    }).then((unlisten) => {
      unsubscribeActivityError = unlisten;
    });
    let unsubscribeCommands: (() => void) | undefined;
    void listen<{ sessionId: string; commands: SlashCommand[] }>("agent-session-commands-updated", (event) => {
      if (event.payload.sessionId === selectedSession?.id) {
        setSlashCommands(Array.isArray(event.payload.commands) ? event.payload.commands : []);
      }
    }).then((unlisten) => {
      unsubscribeCommands = unlisten;
    });
    if (selectedSession) {
      void invoke<PermissionRequest | null>("get_pending_session_permission", {
        sessionId: selectedSession.id,
      }).then(setPermissionRequest).catch((reason) => {
        setLoadError(reason instanceof Error ? reason.message : String(reason));
      });
      void invoke<SlashCommand[]>("get_session_slash_commands", {
        sessionId: selectedSession.id,
      }).then((loaded) => {
        setSlashCommands(Array.isArray(loaded) ? loaded : []);
      }).catch(() => {
        setSlashCommands([]);
      });
    } else {
      setPermissionRequest(null);
      setSlashCommands([]);
    }
    return () => {
      unsubscribe?.();
      unsubscribePermission?.();
      unsubscribeActivityError?.();
      unsubscribeCommands?.();
    };
  }, [selectedSession?.id]);

  async function loadSessions(showArchived = archivedView) {
    try {
      setLoadError("");
      const loaded = await invoke<AgentSession[]>("list_agent_sessions", {
        archived: showArchived,
        ...(projectId ? { projectId } : {}),
      });
      setSessions(loaded);
      setSelectedId((current) => {
        if (loaded.some((session) => session.id === current)) return current;
        if (initialSessionId && loaded.some((session) => session.id === initialSessionId)) return initialSessionId;
        return loaded[0]?.id ?? "";
      });
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoading(false);
    }
  }

  async function loadTranscript(sessionId: string, includeActivity = liveShowActivityRef.current) {
    try {
      const loaded = includeActivity
        ? await invoke<TranscriptMessage[]>("get_session_transcript", {
          sessionId,
          full: true,
        })
        : await invoke<TranscriptMessage[]>("get_session_transcript", { sessionId });
      setTranscript(includeActivity ? loaded.slice(-100) : loaded);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function toggleLiveActivity() {
    if (!selectedSession) return;
    const next = !liveShowActivity;
    setLiveShowActivity(next);
    liveShowActivityRef.current = next;
    void loadTranscript(selectedSession.id, next);
  }

  async function loadFullTranscript(sessionId: string, showLoading = true) {
    if (showLoading) {
      setFullTranscriptLoading(true);
    }
    setFullTranscriptError("");
    try {
      const loaded = await invoke<TranscriptMessage[]>("get_session_transcript", {
        sessionId,
        full: true,
      });
      setFullTranscript(loaded);
    } catch (reason) {
      setFullTranscriptError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (showLoading) {
        setFullTranscriptLoading(false);
      }
    }
  }

  function openFullTranscript() {
    if (!selectedSession) return;
    setFullTranscriptQuery("");
    setCopiedTranscript(false);
    setFullTranscriptOpen(true);
    void loadFullTranscript(selectedSession.id);
  }

  async function copyFullTranscript() {
    if (!selectedSession || filteredFullTranscriptByType.length === 0 || !navigator.clipboard?.writeText) return;
    const text = filteredFullTranscriptByType
      .map((message) => {
        const speaker = message.role === "activity"
          ? `${message.eventType?.replace(/_/g, " ").toUpperCase() ?? "ACTIVITY"} · ${message.status?.toUpperCase() ?? "OBSERVED"}`
          : message.role === "user" ? "YOU" : selectedSession.provider.toUpperCase();
        return [
          `[${formatLocalTimestamp(message.timestamp)}] ${speaker}\n${message.content}`,
          message.details ? `Details:\n${message.details}` : "",
        ].filter(Boolean).join("\n");
      })
      .join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTranscript(true);
      window.setTimeout(() => setCopiedTranscript(false), 2000);
    } catch {
      setFullTranscriptError("Unable to copy transcript to clipboard.");
    }
  }

  function jumpToFullTranscriptTop() {
    const container = fullTranscriptListRef.current;
    if (!container) return;
    container.scrollTop = 0;
  }

  async function refreshSessions() {
    setRefreshing(true);
    await loadSessions(archivedView);
    setRefreshing(false);
  }

  async function updateArchiveState() {
    if (!selectedSession) return;
    try {
      setLoadError("");
      await invoke("set_session_archived", {
        sessionId: selectedSession.id,
        archived: !archivedView,
      });
      await loadSessions(archivedView);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function beginRenameSession() {
    if (!selectedSession) return;
    setSessionNameDraft(selectedSession.task);
    setRenamingSession(true);
  }

  async function renameSession(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedSession || !sessionNameDraft.trim()) return;
    setSavingSessionName(true);
    setLoadError("");
    try {
      await invoke("rename_agent_session", {
        sessionId: selectedSession.id,
        name: sessionNameDraft.trim(),
      });
      setRenamingSession(false);
      await loadSessions(archivedView);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSavingSessionName(false);
    }
  }

  async function resumeSession() {
    if (!selectedSession) return;
    setResuming(true);
    setLoadError("");
    try {
      await invoke("start_agent_session", {
        provider: selectedSession.provider,
        projectId: null,
        task: "",
        resumeSessionId: selectedSession.id,
        attachments: [],
      });
      setArchivedView(false);
      await loadSessions(false);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setResuming(false);
    }
  }

  async function startSession(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeProvider || !selectedProjectId || !task.trim()) return;
    setStarting(true);
    setLoadError("");
    try {
      await invoke("start_agent_session", {
        provider: activeProvider,
        projectId: selectedProjectId,
        task: task.trim(),
        attachments: taskAttachments,
      });
      setTask("");
      setTaskAttachments([]);
      await loadSessions();
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStarting(false);
    }
  }

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedSession || !messageDraft.trim()) return;
    setSendingMessage(true);
    setLoadError("");
    try {
      await invoke("send_session_message", {
        sessionId: selectedSession.id,
        message: messageDraft,
        attachments: messageAttachments,
      });
      setMessageDraft("");
      setMessageAttachments([]);
      await loadTranscript(selectedSession.id);
      await loadSessions();
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
      await loadTranscript(selectedSession.id);
    } finally {
      setSendingMessage(false);
    }
  }

  async function stopSession() {
    if (!selectedSession) return;
    setStoppingSession(true);
    setLoadError("");
    try {
      await invoke("stop_agent_session", { sessionId: selectedSession.id });
      await loadSessions();
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStoppingSession(false);
    }
  }

  async function respondToPermission(optionId: string | null) {
    if (!selectedSession || !permissionRequest) return;
    setLoadError("");
    try {
      await invoke("respond_session_permission", {
        sessionId: selectedSession.id,
        requestId: permissionRequest.requestId,
        optionId,
      });
      setPermissionRequest(null);
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  if (!selectedSession) {
    return <div className="sessions-page">
      <header className="sessions-header">
        <div><p className="eyebrow">SUPERVISOR / LIVE SESSIONS</p><h1>Agent sessions</h1><p className="subtitle">Inspect transcripts, answer questions, and keep delegated work moving.</p></div>
        <div className="session-header-actions"><span className="connection-pill"><span /> Supervisor online</span><button className="secondary-button" onClick={() => setArchivedView(!archivedView)}>{archivedView ? "Active sessions" : "Archived sessions"}</button><button className="secondary-button" onClick={() => void refreshSessions()} disabled={refreshing}><span className="refresh-glyph">↻</span> {refreshing ? "Refreshing…" : "Refresh"}</button></div>
      </header>
      <div className="empty-sessions-state">
        {loading && <LoadingSpinnerIcon size="md" className="empty-sessions-spinner" />}
        <h2>{loading ? "Loading agent sessions…" : "No agent sessions yet"}</h2>
        <p>{loadError || "Start an agent session here to create a locally managed conversation."}</p>
        {!loading && projects.length > 0 && <form className="session-launch-card" onSubmit={startSession}>
          {providerPicker}
          {projectId ? <div className="session-project-context"><span>PROJECT</span><strong>{projects.find((project) => project.id === projectId)?.name ?? "Selected project"}</strong></div> : <>
            <label className="field-label" htmlFor="session-project">PROJECT</label>
            <select id="session-project" className="settings-input" value={selectedProjectId} onChange={(event) => setSelectedProjectId(event.currentTarget.value)}>
              {projects.map((project) => <option value={project.id} key={project.id}>{project.name} · {project.branch}</option>)}
            </select>
          </>}
          {taskPromptField}
          <button className="primary-button" type="submit" disabled={starting || !activeProvider || !task.trim()}>{starting ? `Starting ${activeProviderLabel}…` : `Start ${activeProviderLabel} session`} <span>↗</span></button>
        </form>}
      </div>
    </div>;
  }

  return (
    <div className="sessions-page">
      <header className="sessions-header">
        <div>
          <p className="eyebrow">SUPERVISOR / LIVE SESSIONS</p>
          <h1>Agent sessions</h1>
          <p className="subtitle">Inspect transcripts, answer questions, and keep delegated work moving.</p>
        </div>
        <div className="session-header-actions">
          <span className="connection-pill"><span /> Supervisor online</span>
          <button className="primary-button" onClick={() => setLauncherOpen((open) => !open)}>Start agent session <span>↗</span></button>
          <button className="secondary-button" onClick={() => setArchivedView(!archivedView)}>{archivedView ? "Active sessions" : "Archived sessions"}</button>
          <button className="secondary-button" onClick={() => void refreshSessions()} disabled={refreshing}><span className="refresh-glyph">↻</span> {refreshing ? "Refreshing…" : "Refresh"}</button>
        </div>
      </header>
      {launcherOpen && <form className="session-launch-card" onSubmit={startSession}>
        {providerPicker}
        {projectId ? <div className="session-project-context"><span>PROJECT</span><strong>{projects.find((project) => project.id === projectId)?.name ?? "Selected project"}</strong></div> : <>
          <label className="field-label" htmlFor="session-project">PROJECT</label>
          <select id="session-project" className="settings-input" value={selectedProjectId} onChange={(event) => setSelectedProjectId(event.currentTarget.value)} disabled={projects.length === 0}>
            {projects.length === 0 ? <option value="">No projects connected</option> : projects.map((project) => <option value={project.id} key={project.id}>{project.name} · {project.branch}</option>)}
          </select>
        </>}
        {taskPromptField}
        <button className="primary-button" type="submit" disabled={starting || !activeProvider || projects.length === 0 || !task.trim()}>{starting ? `Starting ${activeProviderLabel}…` : `Start ${activeProviderLabel} session`} <span>↗</span></button>
      </form>}
      {loadError && <p className="session-error" role="alert">{loadError}</p>}

      <section className="session-summary-grid" aria-label="Session summary">
        <article className="session-summary-card"><span className="summary-icon running-icon">◉</span><div><strong>{sessions.filter((session) => session.status === "running").length}</strong><span>Running now</span></div><small>Live output streaming</small></article>
        <article className="session-summary-card"><span className="summary-icon waiting-icon">?</span><div><strong>{sessions.filter((session) => session.status === "waiting").length}</strong><span>Needs your input</span></div><small>Reply to keep it moving</small></article>
        <article className="session-summary-card"><span className="summary-icon paused-icon">Ⅱ</span><div><strong>{sessions.filter((session) => session.status === "paused").length}</strong><span>Paused</span></div><small>Supervisor controlled</small></article>
        <article className="session-summary-card"><span className="summary-icon token-icon">⌁</span><div><strong>{sessions.some((session) => session.contextTokens != null) ? formatTokenCount(sessions.reduce((total, session) => total + (session.contextTokens ?? 0), 0)) : "Not reported"}</strong><span>Context tokens</span></div><small>Latest reported context across {sessions.length} sessions</small></article>
      </section>

      <div className="session-toolbar">
        <div className="session-tabs" role="tablist" aria-label="Filter sessions">
          {(["all", "running", "waiting", "idle", "paused", "failed"] as const).map((value) => (
            <button key={value} className={filter === value ? "active" : ""} onClick={() => setFilter(value)} role="tab" aria-selected={filter === value}>
              {value === "all" ? "All sessions" : value.charAt(0).toUpperCase() + value.slice(1)}
              {value !== "all" && <span>{sessions.filter((session) => session.status === value).length}</span>}
            </button>
          ))}
        </div>
        <label className="session-search"><span aria-hidden="true">⌕</span><input value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="Search sessions" aria-label="Search sessions" /></label>
      </div>

      <div className="sessions-workspace">
        <section className="session-list-panel" aria-label="Agent session list">
        <div className="panel-heading"><div><h2>Connected sessions</h2><span>{visibleSessions.length} of {sessions.length} sessions</span></div><button className="icon-button" aria-label="Session list options">•••</button></div>
          <div className="session-list">
            {visibleSessions.map((session) => (
              <button className={`session-list-item session-list-item-${session.status} ${selectedSession.id === session.id ? "selected" : ""}`} key={session.id} onClick={() => setSelectedId(session.id)}>
                <div className={`session-avatar avatar-${session.status}`}>{session.project.charAt(0)}</div>
                <div className="session-list-copy">
                  <div className="session-list-title"><strong>{session.task}</strong>{session.managed && <span className="managed-tag">MANAGED</span>}</div>
                  <span className="session-project">{session.project} <code>{session.branch}</code></span>
                  <div className="session-list-meta"><SessionStatusBadge status={session.status} /><time>{formatLocalTimestamp(session.elapsed)}</time></div>
                </div>
                <span className="session-chevron">›</span>
              </button>
            ))}
            {visibleSessions.length === 0 && <div className="empty-session-list">No sessions match this filter.</div>}
          </div>
          <div className="read-only-note"><span>◌</span><div><strong>Read-only sessions are visible too</strong><span>Only app-managed sessions can receive replies or permission changes.</span></div></div>
        </section>

        <section className="session-detail-panel" aria-label="Selected agent session">
          <div className="detail-header">
            <div className="detail-title"><div className={`session-avatar avatar-${selectedSession.status}`}>{selectedSession.project.charAt(0)}</div><div className="detail-title-copy"><div className="detail-name-row"><h2 title={selectedSession.task}>{selectedSession.task}</h2><SessionStatusBadge status={selectedSession.status} /></div><p>{selectedSession.project} <span>·</span> <code>{selectedSession.branch}</code></p></div></div>
            <div className="detail-actions">
              <button className="secondary-button" onClick={beginRenameSession} disabled={savingSessionName}>Rename</button>
              <button className="secondary-button archive-button" onClick={() => void updateArchiveState()} disabled={resuming}>{archivedView ? "Unarchive session" : "Archive session"}</button>
              {selectedSession.managed && ["copilot", "claudeCode", "antigravity"].includes(selectedSession.provider) && ["completed", "failed", "orphaned"].includes(selectedSession.status) && <button className="primary-button archive-button" onClick={() => void resumeSession()} disabled={resuming}>{resuming ? "Resuming…" : "Resume session"}</button>}
            </div>
          </div>
          {renamingSession && <form className="session-rename-form" onSubmit={renameSession}>
            <label className="field-label" htmlFor="session-name">SESSION NAME</label>
            <input id="session-name" className="settings-input" value={sessionNameDraft} onChange={(event) => setSessionNameDraft(event.currentTarget.value)} autoFocus maxLength={500} />
            <button className="secondary-button" type="button" onClick={() => setRenamingSession(false)} disabled={savingSessionName}>Cancel</button>
            <button className="primary-button" type="submit" disabled={savingSessionName || !sessionNameDraft.trim()}>{savingSessionName ? "Saving…" : "Save name"}</button>
          </form>}
          <div className="detail-metrics"><div><span>Current step</span><strong>{selectedSession.step}</strong></div><div><span>Elapsed</span><strong>{formatLocalTimestamp(selectedSession.elapsed)}</strong></div><div><span>Context tokens</span><strong>{selectedSession.tokens}</strong></div><div><span>Context window</span><strong>{formatContextWindow(selectedSession)}</strong></div><div><span>Session</span><strong className="mono" title={selectedSession.externalSessionId ?? selectedSession.id}>{selectedSession.externalSessionId || selectedSession.id}</strong></div></div>

          <div className="transcript-heading">
            <div><h3>Live transcript</h3><span className="live-caption"><span /> Updates every few seconds</span></div>
            <div className="transcript-heading-actions">
              <button
                className={`secondary-button transcript-activity-toggle ${liveShowActivity ? "active" : ""}`}
                type="button"
                aria-pressed={liveShowActivity}
                onClick={toggleLiveActivity}
              >
                {liveShowActivity ? "Hide activity" : "Show activity"}
              </button>
              <button className="text-button" type="button" onClick={openFullTranscript}>Open full transcript <span>↗</span></button>
            </div>
          </div>
          <div className="transcript" style={{ "--transcript-font-size": `${transcriptFontSize}px` } as CSSProperties}>
            {visibleTranscript.length === 0 && <div className="transcript-line active-line"><time>{formatLocalTimestamp(selectedSession.elapsed)}</time><div><span className="transcript-label agent-label">{selectedSession.provider.toUpperCase()}</span><p>{selectedSession.lastEvent || "No transcript events have been recorded."}</p><span className="typing-indicator"><i /><i /><i /> {selectedSession.status === "running" ? "Working" : "Idle"}</span></div></div>}
            {visibleTranscript.map((message, index) => (
              <div
                className={`transcript-line ${message.role === "activity" ? "transcript-activity-line" : message.role === "user" ? "transcript-user-line" : "transcript-assistant-line"} ${index === 0 ? "active-line" : ""}`}
                key={`${message.timestamp}-${message.eventType ?? message.role}-${index}`}
              >
                <time>{formatLocalTimestamp(message.timestamp)}</time>
                <div>
                  <span className={`transcript-label ${message.role === "user" ? "user-label" : "agent-label"}`}>
                    {message.role === "activity"
                      ? message.eventType?.replace(/_/g, " ").toUpperCase() ?? "AGENT ACTIVITY"
                      : message.role === "user" ? "YOU" : selectedSession.provider.toUpperCase()}
                  </span>
                  {message.role === "activity" ? (
                    <>
                      <p>{message.content}</p>
                      {message.status && (
                        <span className={`activity-status activity-status-${message.status.toLowerCase()}`}>
                          {message.status.replace(/_/g, " ")}
                        </span>
                      )}
                      {message.details && (
                        <details className="activity-details">
                          <summary>Show details</summary>
                          <pre>{message.details}</pre>
                        </details>
                      )}
                    </>
                  ) : (
                    <TranscriptMessageBody content={message.content} role={message.role} collapsible />
                  )}
                  {index === 0 && message.role !== "activity" && selectedSession.status === "running" && <span className="typing-indicator"><i /><i /><i /> Working</span>}
                </div>
              </div>
            ))}
          </div>

          <div className="control-panel">
            <div className="control-panel-heading"><div><h3>Chat with {selectedSessionProviderName}</h3><span>Messages and responses are saved in Agent Control Plane.</span></div><span className={`managed-state ${selectedSession.managed ? "managed" : ""}`}><span /> {selectedSession.managed ? "App managed" : "Read only"}</span></div>
            {permissionRequest && <div className="permission-request" role="group" aria-label={`${selectedSessionProviderName} permission request`}>
              <strong>{permissionRequest.title}</strong>
              <span>Choose an option to let {selectedSessionProviderName} continue.</span>
              <div>{permissionRequest.options.map((option) => <button key={option.optionId} className="secondary-button" onClick={() => void respondToPermission(option.optionId)}>{option.name}</button>)}
                <button className="danger-button" onClick={() => void respondToPermission(null)}>Cancel request</button>
              </div>
            </div>}
            <div className="reply-composer slash-command-anchor">
              <SlashCommandMenu
                isOpen={chatSlash.isOpen}
                commands={chatSlash.filteredCommands}
                activeIndex={chatSlash.activeIndex}
                onSelect={chatSlash.selectCommand}
                onHover={chatSlash.setActiveIndex}
              />
              <form className="reply-row" onSubmit={sendMessage}>
                <textarea
                  ref={replyInputRef}
                  value={messageDraft}
                  onChange={(event) => chatSlash.handleChange(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                    if (event.key === "Enter" && event.shiftKey) return;
                    chatSlash.handleKeyDown(event);
                    if (event.key === "Enter" && !event.defaultPrevented && !event.ctrlKey && !event.altKey && !event.metaKey) {
                      event.preventDefault();
                      if (!chatInputDisabled && messageDraft.trim()) event.currentTarget.form?.requestSubmit();
                    }
                  }}
                  disabled={chatInputDisabled}
                  placeholder={selectedSession.managed ? selectedSession.status === "waiting" ? `Reply to ${selectedSessionProviderName}…` : `Message ${selectedSessionProviderName}…` : "This session is read only"}
                  aria-label={`Message ${selectedSessionProviderName}`}
                  aria-expanded={chatSlash.isOpen}
                  aria-autocomplete="list"
                  rows={3}
                />
                <button
                  className="primary-button"
                  type="submit"
                  disabled={chatInputDisabled || !messageDraft.trim()}
                >
                  {sendingMessage ? "Sending…" : "Send"} <span>↗</span>
                </button>
              </form>
              <span className="reply-hint">Enter to send · Shift+Enter for a new line</span>
              <AttachmentPicker paths={messageAttachments} onChange={setMessageAttachments} disabled={chatInputDisabled} />
            </div>
            <div className="control-actions">
              <button
                className="danger-button stop-session-button"
                type="button"
                onClick={() => void stopSession()}
                disabled={!selectedSession.managed || stoppingSession || ["completed", "orphaned"].includes(selectedSession.status)}
              >
                {stoppingSession ? "Stopping…" : "Stop session"}
              </button>
            </div>
          </div>
        </section>
      </div>
      {fullTranscriptOpen && selectedSession && (
        <div className="modal-backdrop" role="presentation" onClick={() => setFullTranscriptOpen(false)}>
          <section
            className="modal full-transcript-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="full-transcript-title"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-title full-transcript-header">
              <div className="full-transcript-title-copy">
                <p className="eyebrow">FULL TRANSCRIPT · {selectedSessionProviderName.toUpperCase()}</p>
                <h2 id="full-transcript-title" title={selectedSession.task}>{selectedSession.task}</h2>
                <div className="full-transcript-meta">
                  <SessionStatusBadge status={selectedSession.status} />
                  <span>{selectedSession.project}</span>
                  <span>·</span>
                  <code>{selectedSession.branch}</code>
                  <span>·</span>
                  <span>{visibleFullTranscript.length} {visibleFullTranscript.length === 1 ? "entry" : "entries"}</span>
                </div>
              </div>
              <button
                type="button"
                className="close-button"
                onClick={() => setFullTranscriptOpen(false)}
                aria-label="Close full transcript"
              >
                ×
              </button>
            </div>

            <div className="full-transcript-toolbar">
              <label className="session-search full-transcript-search">
                <span aria-hidden="true">⌕</span>
                <input
                  value={fullTranscriptQuery}
                  onChange={(event) => setFullTranscriptQuery(event.currentTarget.value)}
                  placeholder="Filter transcript messages"
                  aria-label="Filter transcript messages"
                />
              </label>
              <select
                className="full-transcript-filter"
                aria-label="Filter transcript by type"
                value={fullTranscriptTypeFilter}
                onChange={(event) => setFullTranscriptTypeFilter(event.currentTarget.value as typeof fullTranscriptTypeFilter)}
              >
                <option value="all">All entries</option>
                <option value="messages">Messages</option>
                <option value="activity">Agent activity</option>
              </select>
              <div className="full-transcript-toolbar-actions">
                <button
                  type="button"
                  className="secondary-button"
                  onClick={jumpToFullTranscriptTop}
                  disabled={filteredFullTranscriptByType.length === 0}
                >
                  Jump to top
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void copyFullTranscript()}
                  disabled={filteredFullTranscriptByType.length === 0}
                >
                  {copiedTranscript ? "Copied" : "Copy"}
                </button>
              </div>
            </div>

            {fullTranscriptError && (
              <div className="error-banner" role="alert">
                <span>{fullTranscriptError}</span>
                <button type="button" className="secondary-button" onClick={() => void loadFullTranscript(selectedSession.id)}>
                  Retry
                </button>
              </div>
            )}

            <div
              ref={fullTranscriptListRef}
              className="transcript full-transcript-body"
              style={{ "--transcript-font-size": `${transcriptFontSize}px` } as CSSProperties}
            >
              {fullTranscriptLoading && visibleFullTranscript.length === 0 && (
                <div className="full-transcript-empty">Loading full transcript…</div>
              )}
              {!fullTranscriptLoading && !fullTranscriptError && visibleFullTranscript.length === 0 && (
                <div className="full-transcript-empty">
                  {selectedSession.lastEvent || "No transcript events have been recorded."}
                </div>
              )}
              {!fullTranscriptLoading && visibleFullTranscript.length > 0 && filteredFullTranscriptByType.length === 0 && (
                <div className="full-transcript-empty">No transcript messages match "{fullTranscriptQuery}".</div>
              )}
              {filteredFullTranscriptByType.map((message, index) => (
                <div
                  className={`transcript-line ${message.role === "activity" ? "transcript-activity-line" : message.role === "user" ? "transcript-user-line" : "transcript-assistant-line"} ${index === 0 ? "active-line" : ""}`}
                  key={`full-${message.timestamp}-${message.eventType ?? message.role}-${index}`}
                >
                  <time>{formatLocalTimestamp(message.timestamp)}</time>
                  <div>
                    <span className={`transcript-label ${message.role === "user" ? "user-label" : "agent-label"}`}>
                      {message.role === "activity"
                        ? message.eventType?.replace(/_/g, " ").toUpperCase() ?? "AGENT ACTIVITY"
                        : message.role === "user" ? "YOU" : selectedSession.provider.toUpperCase()}
                    </span>
                    {message.role === "activity" ? (
                      <>
                        <p>{message.content}</p>
                        {message.status && (
                          <span className={`activity-status activity-status-${message.status.toLowerCase()}`}>
                            {message.status.replace(/_/g, " ")}
                          </span>
                        )}
                        {message.details && (
                          <details className="activity-details">
                            <summary>Show details</summary>
                            <pre>{message.details}</pre>
                          </details>
                        )}
                      </>
                    ) : (
                      <TranscriptMessageBody content={message.content} role={message.role} collapsible={false} />
                    )}
                    {index === 0 && message.role !== "activity" && selectedSession.status === "running" && (
                      <span className="typing-indicator"><i /><i /><i /> Working</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function AttentionInboxView({
  items,
  loading,
  error,
  onRefresh,
  onOpenSession,
  initialSessionId,
  initialRequestId,
}: {
  items: AttentionItem[];
  loading: boolean;
  error: string;
  onRefresh: () => Promise<void>;
  onOpenSession: (sessionId: string) => void;
  initialSessionId?: string;
  initialRequestId?: string;
}) {
  const [filter, setFilter] = useState<AttentionKind | "all">("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [actionError, setActionError] = useState("");
  const [workingItemId, setWorkingItemId] = useState("");
  const visibleItems = items.filter((item) => {
    const matchesFilter = filter === "all" || item.kind === filter;
    const searchable = `${item.title} ${item.project} ${item.branch} ${item.agent} ${item.summary}`.toLowerCase();
    return matchesFilter && searchable.includes(query.toLowerCase());
  });
  const selectedItem = visibleItems.find((item) => item.id === selectedId)
    ?? visibleItems.find((item) => item.id === `${initialSessionId}:permission:${initialRequestId}`)
    ?? visibleItems.find((item) => item.sessionId === initialSessionId)
    ?? visibleItems[0];
  const priorityCount = items.filter((item) => item.priority === "High").length;
  const decisionCount = items.filter((item) => item.kind === "permission").length;
  const projectCount = new Set(items.map((item) => item.project)).size;
  const selectedFilterLabel = attentionFilters.find((item) => item.kind === filter)?.label.toLowerCase();

  async function respondToPermission(item: AttentionItem, optionId: string | null) {
    if (!item.permissionRequest) return;
    setWorkingItemId(item.id);
    setActionError("");
    try {
      await invoke("respond_session_permission", {
        sessionId: item.sessionId,
        requestId: item.permissionRequest.requestId,
        optionId,
      });
      await onRefresh();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setWorkingItemId("");
    }
  }

  async function archiveItem(item: AttentionItem) {
    setWorkingItemId(item.id);
    setActionError("");
    try {
      await invoke("set_session_archived", { sessionId: item.sessionId, archived: true });
      await onRefresh();
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setWorkingItemId("");
    }
  }

  return (
    <div className="attention-page">
      <header className="attention-header">
        <div>
          <p className="eyebrow">WORKSPACE / REVIEW QUEUE</p>
          <h1>Attention inbox</h1>
          <p className="subtitle">Review agent turns, pending permissions, and failed sessions that need your attention.</p>
        </div>
        <div className="attention-header-actions">
          <span className="attention-live-badge"><span /> Local session data</span>
          <button className="secondary-button" type="button" onClick={() => void onRefresh()} disabled={loading}>
            <span className="refresh-glyph">↻</span> {loading ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </header>

      <div className="attention-stats" aria-label="Attention inbox summary">
        <article className="attention-stat">
          <span className="attention-stat-icon purple">◈</span>
          <div><strong>{String(items.length).padStart(2, "0")}</strong><span>Open items</span></div>
        </article>
        <article className="attention-stat">
          <span className="attention-stat-icon red">!</span>
          <div><strong>{String(priorityCount).padStart(2, "0")}</strong><span>High priority</span></div>
        </article>
        <article className="attention-stat">
          <span className="attention-stat-icon amber">◷</span>
          <div><strong>{String(decisionCount).padStart(2, "0")}</strong><span>Permissions pending</span></div>
        </article>
        <article className="attention-stat">
          <span className="attention-stat-icon blue">▣</span>
          <div><strong>{String(projectCount).padStart(2, "0")}</strong><span>Projects involved</span></div>
        </article>
      </div>

      <section className="attention-queue" aria-label="Attention queue">
        <div className="attention-toolbar">
          <div>
            <p className="eyebrow">YOUR QUEUE</p>
            <h2>Items to review <span className="queue-count">{visibleItems.length}</span></h2>
          </div>
          <label className="attention-search">
            <span aria-hidden="true">⌕</span>
            <input
              aria-label="Search attention items"
              placeholder="Search items"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            {query && <button type="button" aria-label="Clear search" onClick={() => setQuery("")}>×</button>}
          </label>
        </div>

        {error && <div className="attention-error" role="alert">{error}</div>}
        {actionError && <div className="attention-error" role="alert">{actionError}</div>}

        <div className="attention-filters" role="group" aria-label="Filter attention items">
          {attentionFilters.map(({ label, kind }) => (
            <button
              className={`attention-filter ${filter === kind ? "active" : ""}`}
              key={kind}
              type="button"
              aria-pressed={filter === kind}
              onClick={() => setFilter(kind)}
            >
              {label}
              {kind !== "all" && <span>{items.filter((item) => item.kind === kind).length}</span>}
              {kind === "all" && <span>{items.length}</span>}
            </button>
          ))}
          <span className="attention-sort">Sorted by last updated ↓</span>
        </div>

        <div className="attention-workspace">
          <div className="attention-list" role="region" aria-label="Attention items">
            {visibleItems.map((item) => (
              <button
                className={`attention-item ${selectedItem?.id === item.id ? "selected" : ""}`}
                key={item.id}
                type="button"
                aria-pressed={selectedItem?.id === item.id}
                onClick={() => setSelectedId(item.id)}
              >
                <span className={`attention-kind-icon kind-${item.kind}`} aria-hidden="true">
                  {item.kind === "permission" ? "⌘" : item.kind === "failure" ? "!" : "◷"}
                </span>
                <span className="attention-item-copy">
                  <span className="attention-item-label">
                    <span className={`attention-kind-label kind-label-${item.kind}`}>
                      {item.kind === "task-turn" ? "Task turn" : item.kind}
                    </span>
                    <span className={`priority-label priority-${item.priority.toLowerCase()}`}>{item.priority}</span>
                  </span>
                  <strong>{item.title}</strong>
                  <span className="attention-item-project">{item.project} <i>·</i> {providerLabel(item.agent)}</span>
                  <span className="attention-item-summary">{item.summary}</span>
                  <span className="attention-item-time">{formatLocalTimestamp(item.updatedAt)}<span>·</span><code>{item.branch}</code></span>
                </span>
                <span className="attention-item-chevron" aria-hidden="true">›</span>
              </button>
            ))}
            {loading && visibleItems.length === 0 && (
              <div className="attention-empty"><strong>Loading attention items…</strong></div>
            )}
            {!loading && visibleItems.length === 0 && (
              <div className="attention-empty">
                {items.length === 0 && !query && filter === "all" ? (
                  <>
                    <span>✓</span>
                    <strong>You’re all caught up</strong>
                    <p>Finished task turns, pending permissions, and failed sessions will appear here.</p>
                  </>
                ) : (
                  <>
                    <span>⌕</span>
                    <strong>No {query ? "matching" : selectedFilterLabel} items</strong>
                    <p>Try another filter or search term.</p>
                    <button type="button" onClick={() => { setFilter("all"); setQuery(""); }}>Clear filters</button>
                  </>
                )}
              </div>
            )}
          </div>

          {selectedItem ? (
            <article className="attention-detail">
              <div className="attention-detail-top">
                <span className={`attention-kind-label kind-label-${selectedItem.kind}`}>
                  {selectedItem.kind === "task-turn" ? "Task turn" : selectedItem.kind}
                </span>
                <span className="attention-priority-note">{selectedItem.priority} priority</span>
              </div>
              <h3>{selectedItem.title}</h3>
              <p className="attention-detail-summary">{selectedItem.summary}</p>
              <div className="attention-context">
                <span className={`attention-kind-icon kind-${selectedItem.kind}`} aria-hidden="true">
                  {selectedItem.kind === "permission" ? "⌘" : selectedItem.kind === "failure" ? "!" : "◷"}
                </span>
                <div>
                  <span>
                    {selectedItem.kind === "permission"
                      ? "Permission requested"
                      : selectedItem.kind === "failure"
                        ? "Session needs attention"
                        : "Agent turn finished"}
                  </span>
                  <p>{selectedItem.context}</p>
                </div>
              </div>
              <dl className="attention-metadata">
                <div><dt>PROJECT</dt><dd>{selectedItem.project}</dd></div>
                <div><dt>BRANCH</dt><dd><code>{selectedItem.branch}</code></dd></div>
                <div><dt>AGENT</dt><dd>{providerLabel(selectedItem.agent)}</dd></div>
                <div><dt>LAST UPDATED</dt><dd>{formatLocalTimestamp(selectedItem.updatedAt)}</dd></div>
              </dl>
              {selectedItem.permissionRequest && (
                <div className="attention-permission-options">
                  <strong>Choose a permission response</strong>
                  {selectedItem.permissionRequest.options.map((option) => (
                    <button
                      className="secondary-button"
                      key={option.optionId}
                      type="button"
                      disabled={workingItemId === selectedItem.id}
                      onClick={() => void respondToPermission(selectedItem, option.optionId)}
                    >
                      {option.name}
                    </button>
                  ))}
                  <button
                    className="attention-deny-button"
                    type="button"
                    disabled={workingItemId === selectedItem.id}
                    onClick={() => void respondToPermission(selectedItem, null)}
                  >
                    {workingItemId === selectedItem.id ? "Responding…" : "Deny request"}
                  </button>
                </div>
              )}
              <div className="attention-actions">
                <button className="primary-button" type="button" onClick={() => onOpenSession(selectedItem.sessionId)}>
                  Open session
                </button>
                {selectedItem.kind !== "permission" && (
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={workingItemId === selectedItem.id}
                    onClick={() => void archiveItem(selectedItem)}
                  >
                    {workingItemId === selectedItem.id ? "Archiving…" : "Archive session"}
                  </button>
                )}
              </div>
            </article>
          ) : (
            <div className="attention-detail-empty">
              {loading ? "Loading session context…" : "Select an item to see its session context."}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function TaskOutcomesView({
  sessions,
  loading,
  error,
  onRefresh,
  onOpenSession,
  onOpenTask,
  initialSessionId,
}: {
  sessions: AgentSession[];
  loading: boolean;
  error: string;
  onRefresh: () => Promise<void>;
  onOpenSession: (session: AgentSession) => void;
  onOpenTask: (session: AgentSession) => void;
  initialSessionId?: string;
}) {
  const [filter, setFilter] = useState<"all" | "review" | "completed">("all");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const normalizedQuery = query.trim().toLowerCase();
  const isReadyForReview = (session: AgentSession) =>
    session.status === "completed" && !session.taskDone && session.step === taskReadyForReviewStep;
  const isTaskDone = (session: AgentSession) => session.status === "completed" && session.taskDone;
  const outcomeBadge = (session: AgentSession) => isReadyForReview(session)
    ? <span className="task-outcome-review-badge">Ready for review</span>
    : isTaskDone(session)
      ? <span className="task-outcome-review-badge">Done</span>
      : <SessionStatusBadge status={session.status} />;
  const visibleSessions = sessions.filter((session) => {
    const matchesFilter = filter === "all"
      || (filter === "review" ? isReadyForReview(session) : session.status === filter && !isReadyForReview(session));
    const searchable = `${stripTaskCompletionProtocol(session.task)} ${session.project} ${session.branch} ${session.provider} ${session.statusReason} ${session.lastEvent}`.toLowerCase();
    return matchesFilter && searchable.includes(normalizedQuery);
  });
  const selectedSession = visibleSessions.find((session) => session.id === selectedId)
    ?? visibleSessions.find((session) => session.id === initialSessionId)
    ?? visibleSessions[0];
  const reviewCount = sessions.filter(isReadyForReview).length;
  const completedCount = sessions.filter((session) => session.status === "completed" && !isReadyForReview(session)).length;

  return (
    <div className="task-outcomes-page">
      <header className="task-outcomes-header">
        <div>
          <p className="eyebrow">WORKSPACE / SESSION HISTORY</p>
          <h1>Task outcomes</h1>
          <p className="subtitle">See what finished and what is ready for your review.</p>
        </div>
        <button className="secondary-button task-outcomes-refresh" type="button" onClick={() => void onRefresh()} disabled={loading}>
          <span className="refresh-glyph" aria-hidden="true">↻</span> {loading ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      <section className="session-summary-grid task-outcomes-summary" aria-label="Task outcomes summary">
        <article className="session-summary-card">
          <span className="summary-icon outcome-review-icon" aria-hidden="true">⌕</span>
          <div><strong>{reviewCount}</strong><span>Ready for review</span></div>
          <small>Agent finished; task awaits approval</small>
        </article>
        <article className="session-summary-card">
          <span className="summary-icon outcome-completed-icon" aria-hidden="true">✓</span>
          <div><strong>{completedCount}</strong><span>Completed</span></div>
          <small>Finished successfully</small>
        </article>
      </section>

      <section className="task-outcomes-queue" aria-label="Task outcomes">
        <div className="task-outcomes-toolbar">
          <div>
            <p className="eyebrow">RECENT SESSIONS</p>
            <h2>Task history <span className="queue-count">{visibleSessions.length}</span></h2>
          </div>
          <label className="task-outcomes-search">
            <span aria-hidden="true">⌕</span>
            <input
              aria-label="Search task outcomes"
              placeholder="Search tasks"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            {query && <button type="button" aria-label="Clear search" onClick={() => setQuery("")}>×</button>}
          </label>
        </div>

        {error && <div className="attention-error" role="alert">{error}</div>}

        <div className="task-outcomes-filters" role="group" aria-label="Filter task outcomes">
          {([
            ["all", "All outcomes", sessions.length],
            ["review", "Ready for review", reviewCount],
            ["completed", "Completed", completedCount],
          ] as const).map(([value, label, count]) => (
            <button
              className={`task-outcomes-filter ${filter === value ? "active" : ""}`}
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}<span>{count}</span>
            </button>
          ))}
        </div>

        <div className="task-outcomes-workspace">
          <div className="task-outcomes-list" role="region" aria-label="Completed sessions">
            {visibleSessions.map((session) => (
              <button
                className={`task-outcome-item ${selectedSession?.id === session.id ? "selected" : ""}`}
                key={session.id}
                type="button"
                aria-pressed={selectedSession?.id === session.id}
                onClick={() => setSelectedId(session.id)}
              >
                <span className="task-outcome-icon completed" aria-hidden="true">✓</span>
                <span className="task-outcome-copy">
                  <strong>{stripTaskCompletionProtocol(session.task)}</strong>
                  <span>{session.project} <i>·</i> {providerLabel(session.provider)}</span>
                  <span className="task-outcome-row-meta">
                    {outcomeBadge(session)}
                    <time>{formatLocalTimestamp(session.updatedAt)}</time>
                  </span>
                </span>
                <span className="attention-item-chevron" aria-hidden="true">›</span>
              </button>
            ))}
            {loading && visibleSessions.length === 0 && (
              <div className="task-outcomes-empty"><strong>Loading task outcomes…</strong></div>
            )}
            {!loading && visibleSessions.length === 0 && (
              <div className="task-outcomes-empty">
                <span aria-hidden="true">{sessions.length === 0 && !query && filter === "all" ? "✓" : "⌕"}</span>
                <strong>{sessions.length === 0 && !query && filter === "all" ? "No finished sessions yet" : "No matching outcomes"}</strong>
                <p>{sessions.length === 0 && !query && filter === "all" ? "Completed sessions for tasks that are not done or archived will appear here." : "Try another filter or search term."}</p>
                {(query || filter !== "all") && <button type="button" onClick={() => { setFilter("all"); setQuery(""); }}>Clear filters</button>}
              </div>
            )}
          </div>

          {selectedSession ? (
            <article className="task-outcome-detail">
              <div className="task-outcome-detail-status">
                <span className="task-outcome-icon completed" aria-hidden="true">✓</span>
                {outcomeBadge(selectedSession)}
              </div>
              <h3>{stripTaskCompletionProtocol(selectedSession.task)}</h3>
              <p className="task-outcome-detail-summary">
                {isTaskDone(selectedSession)
                  ? "Task marked done."
                  : selectedSession.statusReason || selectedSession.lastEvent || selectedSession.step || "The session finished successfully."}
              </p>
              <dl className="attention-metadata task-outcome-metadata">
                <div><dt>PROJECT</dt><dd>{selectedSession.project}</dd></div>
                <div><dt>BRANCH</dt><dd><code>{selectedSession.branch}</code></dd></div>
                <div><dt>AGENT</dt><dd>{providerLabel(selectedSession.provider)}</dd></div>
                <div><dt>LAST UPDATED</dt><dd>{formatLocalTimestamp(selectedSession.updatedAt)}</dd></div>
              </dl>
              <div className="task-outcome-actions">
                <button
                  className="primary-button"
                  type="button"
                  disabled={!selectedSession.projectId}
                  title={!selectedSession.projectId ? "This session is not linked to a project." : undefined}
                  onClick={() => onOpenSession(selectedSession)}
                >
                  Open session
                </button>
                <button
                  className="secondary-button"
                  type="button"
                  disabled={!selectedSession.projectId || !selectedSession.taskId}
                  title={!selectedSession.taskId ? "This session is not linked to a project task." : undefined}
                  onClick={() => onOpenTask(selectedSession)}
                >
                  Open task
                </button>
                {selectedSession.projectId && selectedSession.taskId && (
                  <OpenTaskInVSCodeButton
                    key={selectedSession.id}
                    projectId={selectedSession.projectId}
                    taskId={selectedSession.taskId}
                    worktreePath={selectedSession.worktreePath}
                  />
                )}
              </div>
            </article>
          ) : (
            <div className="task-outcome-detail-empty">
              {loading ? "Loading session context…" : "Select an outcome to see its session details."}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function ProjectsView({
  projects,
  loading,
  onAddProject,
  onOpenProject,
  onRefresh,
  onRemoveProject,
}: {
  projects: Project[];
  loading: boolean;
  onAddProject: () => void;
  onOpenProject: (projectId: string) => void;
  onRefresh: () => void;
  onRemoveProject: (projectId: string) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "changed" | "clean">("all");
  const [projectToRemove, setProjectToRemove] = useState<Project | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removalError, setRemovalError] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const removeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const removalStatusRef = useRef<HTMLDivElement>(null);
  const [removedName, setRemovedName] = useState("");
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!projectToRemove || !dialog) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    return () => { if (dialog.open && typeof dialog.close === "function") dialog.close(); };
  }, [projectToRemove]);

  function cancelRemoval() {
    setProjectToRemove(null);
    setRemovalError("");
    removeTriggerRef.current?.focus();
  }

  async function confirmRemoval() {
    if (!projectToRemove) return;
    setRemoving(true);
    setRemovalError("");
    try {
      await onRemoveProject(projectToRemove.id);
      setRemovedName(projectToRemove.name);
      setProjectToRemove(null);
      requestAnimationFrame(() => removalStatusRef.current?.focus());
    } catch (reason) {
      setRemovalError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRemoving(false);
    }
  }
  const changedCount = projects.filter((project) => project.gitState === "dirty").length;
  const cleanCount = projects.filter((project) => project.gitState === "clean").length;
  const branchCount = new Set(projects.filter((project) => project.gitState !== "not-git").map((project) => project.branch).filter(Boolean)).size;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleProjects = projects.filter((project) => {
    const matchesFilter = filter === "all" || project.gitState === (filter === "changed" ? "dirty" : "clean");
    const searchable = `${project.name} ${project.path} ${project.branch} ${project.currentCommit}`.toLowerCase();
    return matchesFilter && searchable.includes(normalizedQuery);
  });

  return (
    <div className="projects-page">
      <header className="projects-page-header">
        <div>
          <p className="eyebrow">WORKSPACE / PROJECTS</p>
          <h1>Your projects</h1>
          <p className="subtitle">Local folders connected to Agent Control Plane.</p>
        </div>
        <div className="projects-header-actions">
          <span className="projects-local-badge"><span aria-hidden="true" /> Stored on this device</span>
          <button className="secondary-button projects-refresh-button" type="button" onClick={onRefresh} disabled={loading}>
            <span aria-hidden="true">↻</span> {loading ? "Refreshing…" : "Refresh"}
          </button>
          <button className="primary-button" type="button" onClick={onAddProject}>
            <span aria-hidden="true">+</span> Add project
          </button>
        </div>
      </header>

      <section className="projects-overview" aria-label="Project summary">
        <article className="projects-overview-card">
          <span className="projects-overview-icon overview-total" aria-hidden="true">⌘</span>
          <div><strong>{projects.length}</strong><span>Connected projects</span></div>
        </article>
        <article className="projects-overview-card">
          <span className="projects-overview-icon overview-clean" aria-hidden="true">✓</span>
          <div><strong>{cleanCount}</strong><span>Clean working trees</span></div>
        </article>
        <article className="projects-overview-card">
          <span className="projects-overview-icon overview-changed" aria-hidden="true">≋</span>
          <div><strong>{changedCount}</strong><span>With local changes</span></div>
        </article>
        <article className="projects-overview-card">
          <span className="projects-overview-icon overview-branches" aria-hidden="true">⑂</span>
          <div><strong>{branchCount}</strong><span>Active branches</span></div>
        </article>
      </section>

      <section className="projects-directory" aria-labelledby="projects-directory-title">
        <div className="projects-directory-heading">
          <div>
            <p className="eyebrow">LOCAL REGISTRY</p>
            <h2 id="projects-directory-title">Projects <span>{projects.length}</span></h2>
          </div>
          <label className="projects-search">
            <span aria-hidden="true">⌕</span>
            <input
              type="search"
              aria-label="Search projects"
              placeholder="Search name, path, branch…"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            {query && <button type="button" aria-label="Clear project search" onClick={() => setQuery("")}>×</button>}
          </label>
        </div>

        <div className="projects-filter-bar" role="group" aria-label="Filter projects by Git state">
          {([
            ["all", "All projects", projects.length],
            ["changed", "Changes", changedCount],
            ["clean", "Clean", cleanCount],
          ] as const).map(([value, label, count]) => (
            <button
              className={`projects-filter ${filter === value ? "active" : ""}`}
              key={value}
              type="button"
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}<span>{count}</span>
            </button>
          ))}
          <span className="projects-filter-context">Sorted by name</span>
        </div>

        {loading && projects.length === 0 ? (
          <div className="projects-empty-state" role="status">Loading local repositories…</div>
        ) : projects.length === 0 ? (
          <div className="projects-empty-state projects-empty-onboarding">
            <span className="projects-empty-icon" aria-hidden="true">⌘</span>
            <h3>No projects connected yet</h3>
            <p>Add a local folder to open it in your workspace. Git branch and working-tree status are available for repositories.</p>
            <button className="primary-button" type="button" onClick={onAddProject}><span aria-hidden="true">+</span> Add your first project</button>
          </div>
        ) : visibleProjects.length === 0 ? (
          <div className="projects-empty-state">
            <h3>No matching projects</h3>
            <p>Try a different search or Git state filter.</p>
            <button className="text-button" type="button" onClick={() => { setQuery(""); setFilter("all"); }}>Clear search and filters</button>
          </div>
        ) : (
          <div className="projects-card-grid">
            {visibleProjects.map((project) => (
              <article className="project-directory-card" key={project.id}>
                <div className="project-directory-card-top">
                  <span className="project-directory-avatar" aria-hidden="true">{project.name.charAt(0).toUpperCase()}</span>
                  <span className={`project-state-badge ${project.gitState}`}>
                    <span aria-hidden="true" />
                    {project.gitState === "clean" ? "Working tree clean" : project.gitState === "dirty" ? "Uncommitted changes" : "Not a Git repository"}
                  </span>
                </div>
                <h3 title={project.name}>{project.name}</h3>
                <p className="project-directory-path" title={project.path}>{project.path}</p>
                <div className="project-directory-meta">
                  <div>
                    <span>BRANCH</span>
                    <code title={project.branch}>{project.branch || (project.gitState === "not-git" ? "Not a Git repository" : "No branch")}</code>
                  </div>
                  <div>
                    <span>LAST COMMIT</span>
                    <code title={project.currentCommit}>{project.currentCommit ? project.currentCommit.slice(0, 7) : "—"}</code>
                  </div>
                </div>
                <div className="project-directory-actions">
                  <button className="project-open-button" type="button" onClick={() => onOpenProject(project.id)}>
                    Open workspace <span aria-hidden="true">→</span>
                  </button>
                  <button className="project-remove-button" type="button" aria-label={`Remove ${project.name} from app`} title="Remove from app" onClick={(event) => { removeTriggerRef.current = event.currentTarget; setProjectToRemove(project); }}>
                    Remove
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
      <div ref={removalStatusRef} className="project-removal-status" role="status" tabIndex={-1}>{removedName && `${removedName} removed from the app.`}</div>
      {projectToRemove && (
        <dialog ref={dialogRef} className="modal project-remove-dialog" aria-labelledby="remove-project-title" aria-describedby="remove-project-copy" onCancel={(event) => { event.preventDefault(); if (!removing) cancelRemoval(); }}>
          <p className="eyebrow">REMOVE PROJECT</p>
          <h2 id="remove-project-title">Remove {projectToRemove.name}?</h2>
          <p className="modal-copy" id="remove-project-copy">This removes the project from the app and turns off its automation. Its files will not be deleted. You can add it again to restore its tasks and session history.</p>
          <p className="project-remove-path">{projectToRemove.path}</p>
          {removalError && <p className="project-removal-error" role="alert">{removalError}</p>}
          <div className="modal-actions">
            <button type="button" className="secondary-button" onClick={cancelRemoval} disabled={removing} autoFocus>Cancel</button>
            <button type="button" className="project-confirm-remove" onClick={() => void confirmRemoval()} disabled={removing}>{removing ? "Removing..." : "Remove project"}</button>
          </div>
        </dialog>
      )}
    </div>
  );
}

function ProjectWorkspaceView({
  project,
  settings,
  transcriptFontSize,
  initialSection,
  initialTaskId,
  initialSessionId,
  initialSessionArchived,
  onProjectUpdated,
  onTaskOutcomesRefresh,
}: {
  project: Project;
  settings: Settings;
  transcriptFontSize: number;
  initialSection?: ProjectSection;
  initialTaskId?: string;
  initialSessionId?: string;
  initialSessionArchived?: boolean;
  onProjectUpdated: (project: Project) => void;
  onTaskOutcomesRefresh: () => void;
}) {
  const [activeSection, setActiveSection] = useState<ProjectSection>(
    initialSection ?? (initialSessionId ? "sessions" : "tasks"),
  );
  const [taskToOpen, setTaskToOpen] = useState(initialTaskId ?? "");
  const [sessionToOpen, setSessionToOpen] = useState(initialSessionId ?? "");
  const [savingAutomation, setSavingAutomation] = useState(false);
  const [openingEditor, setOpeningEditor] = useState(false);
  const [workspaceError, setWorkspaceError] = useState("");
  const [openAutomationHelp, setOpenAutomationHelp] = useState<"looping" | "agentTasks" | null>(null);
  const taskProviderSettings = {
    copilotEnabled: settings.copilot.enabled,
    claudeCodeEnabled: settings.claudeCode.enabled,
    antigravityEnabled: settings.antigravity.enabled,
    defaultProvider:
      settings.defaultProvider === "claudeCode" || settings.defaultProvider === "antigravity"
        ? settings.defaultProvider
        : "copilot" as const,
  };

  async function updateAutomation(looping: boolean, agentTaskCreation: boolean) {
    setSavingAutomation(true);
    setWorkspaceError("");
    try {
      const updated = await invoke<Project>("set_project_automation", {
        projectId: project.id,
        looping,
        agentTaskCreation,
      });
      onProjectUpdated(updated);
    } catch (reason) {
      setWorkspaceError(reason instanceof Error ? reason.message : String(reason));
      try {
        const latest = (await invoke<Project[]>("list_projects")).find((item) => item.id === project.id);
        if (latest) onProjectUpdated(latest);
      } catch (refreshError) {
        setWorkspaceError(`${reason instanceof Error ? reason.message : String(reason)}; unable to refresh project settings: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`);
      }
    } finally {
      setSavingAutomation(false);
    }
  }

  async function openInVsCode() {
    setOpeningEditor(true);
    setWorkspaceError("");
    try {
      await invoke("open_project_in_vscode", { projectId: project.id });
    } catch (reason) {
      setWorkspaceError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpeningEditor(false);
    }
  }

  return (
    <div className="project-workspace-page">
      <header className="project-workspace-header">
        <div className="project-workspace-heading">
          <p className="eyebrow">PROJECT WORKSPACE</p>
          <h1>{project.name}</h1>
          <p className="project-workspace-path" title={project.path}>{project.path}</p>
        </div>
        <div className="project-workspace-repo-meta">
          <span className={`project-state-badge ${project.gitState}`}>
            <span aria-hidden="true" />
            {project.gitState === "clean" ? "Working tree clean" : project.gitState === "dirty" ? "Uncommitted changes" : "Not a Git repository"}
          </span>
          {project.gitState !== "not-git" && <span className="project-workspace-branch"><span aria-hidden="true">⑂</span><code>{project.branch || "No branch"}</code></span>}
        </div>
        <div className="project-workspace-actions">
          <div className="project-automation-control">
            <label className="project-automation-toggle">
              <input
                type="checkbox"
                aria-label="Enable project looping"
                checked={project.looping}
                disabled={savingAutomation}
                onChange={(event) => void updateAutomation(event.target.checked, project.agentTaskCreation)}
              />
              <span>Looping</span>
            </label>
            <button
              className="project-info-button"
              type="button"
              aria-label="Looping information"
              aria-expanded={openAutomationHelp === "looping"}
              aria-controls="project-loop-help"
              onClick={() => setOpenAutomationHelp(openAutomationHelp === "looping" ? null : "looping")}
            >i</button>
            <div className="project-automation-help" id="project-loop-help" role="note" hidden={openAutomationHelp !== "looping"}>
              Runs selected tasks one at a time until none remain. Loop-launched tasks may auto-approve one-time tools; failures still need you. There is no token cap yet.
            </div>
          </div>
          <div className="project-automation-control">
            <label className="project-automation-toggle">
              <input
                type="checkbox"
                aria-label="Allow agent task proposals"
                checked={project.agentTaskCreation}
                disabled={savingAutomation}
                onChange={(event) => void updateAutomation(project.looping, event.target.checked)}
              />
              <span>Agent tasks</span>
            </label>
            <button
              className="project-info-button"
              type="button"
              aria-label="Agent tasks information"
              aria-expanded={openAutomationHelp === "agentTasks"}
              aria-controls="project-agent-task-help"
              onClick={() => setOpenAutomationHelp(openAutomationHelp === "agentTasks" ? null : "agentTasks")}
            >i</button>
            <div className="project-automation-help" id="project-agent-task-help" role="note" hidden={openAutomationHelp !== "agentTasks"}>
              Save agent-proposed follow-up tasks to the backlog. They run only when looping is enabled and the task is selected.
            </div>
          </div>
          <button className="project-editor-button" type="button" disabled={openingEditor} onClick={() => void openInVsCode()}>
            {openingEditor ? "Opening…" : "VS Code"}
          </button>
        </div>
      </header>
      {workspaceError && <p className="project-feature-error" role="alert">{workspaceError}</p>}

      <nav className="project-section-tabs" aria-label={`${project.name} sections`}>
        {projectSections.map(({ id, label }) => (
          <button
            className={activeSection === id ? "active" : ""}
            key={id}
            type="button"
            aria-current={activeSection === id ? "page" : undefined}
            onClick={() => setActiveSection(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      {activeSection === "sessions" ? (
        <div className="project-section-content">
          <AgentSessionsView
            settings={settings}
            transcriptFontSize={transcriptFontSize}
            projectId={project.id}
            initialSessionId={sessionToOpen}
            initialArchived={sessionToOpen === initialSessionId && initialSessionArchived}
          />
        </div>
      ) : (
        <div className="project-section-content">
          {activeSection === "tasks" && (
            <ProjectTasksTab
              project={project}
              providerSettings={{
                ...taskProviderSettings,
                jiraConfigured: settings.jiraTokenConfigured && settings.jiraEmail.trim().length > 0,
              }}
              initialTaskId={taskToOpen || undefined}
              onTaskUpdated={onTaskOutcomesRefresh}
              onOpenSession={(sessionId) => {
                setSessionToOpen(sessionId);
                setActiveSection("sessions");
              }}
            />
          )}
          {activeSection === "schedules" && (
            <ProjectSchedulesTab
              project={project}
              providerSettings={{
                ...taskProviderSettings,
                jiraConfigured: settings.jiraTokenConfigured && settings.jiraEmail.trim().length > 0,
              }}
              onOpenTask={(taskId) => {
                setTaskToOpen(taskId);
                setActiveSection("tasks");
              }}
              onOpenSession={(sessionId) => {
                setSessionToOpen(sessionId);
                setActiveSection("sessions");
              }}
            />
          )}
          {activeSection === "diffs" && <ProjectDiffsTab project={project} />}
          {activeSection === "terminals" && <ProjectTerminalsTab project={project} />}
          {activeSection === "pipelines" && <ProjectPipelinesTab project={project} />}
          {activeSection === "dependencies" && <ProjectDependenciesTab project={project} />}
          {activeSection === "skills" && <ProjectSkillsTab project={project} />}
        </div>
      )}
    </div>
  );
}

function App() {
  const [activeNav, setActiveNav] = useState("Dashboard");
  const [userName, setUserName] = useState("");
  const [greeting, setGreeting] = useState(() => getGreetingForLocalTime(new Date()));
  const [sessionToOpen, setSessionToOpen] = useState("");
  const [attentionSessionToOpen, setAttentionSessionToOpen] = useState<{ sessionId: string; requestId?: string } | null>(null);
  const [taskOutcomeSessionToOpen, setTaskOutcomeSessionToOpen] = useState("");
  const [taskToOpen, setTaskToOpen] = useState<{ projectId: string; taskId: string } | null>(null);
  const [projectSessionToOpen, setProjectSessionToOpen] = useState<{ projectId: string; sessionId: string; archived: boolean } | null>(null);
  const [projectSectionToOpen, setProjectSectionToOpen] = useState<{ projectId: string; section: ProjectSection } | null>(null);
  const [showAddProject, setShowAddProject] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [loadingProjects, setLoadingProjects] = useState(true);
  const [savingProject, setSavingProject] = useState(false);
  const [pickingProjectFolder, setPickingProjectFolder] = useState(false);
  const [error, setError] = useState("");
  const [settings, setSettings] = useState<SettingsForm>({ ...emptySettings(), githubToken: "", jiraToken: "" });
  const [savingSettings, setSavingSettings] = useState(false);
  const [notificationPromptOpen, setNotificationPromptOpen] = useState(false);
  const [notificationStatus, setNotificationStatus] = useState<NotificationStatus>("unknown");
  const [notificationError, setNotificationError] = useState("");
  const [testingNotification, setTestingNotification] = useState(false);
  const [notificationTestFeedback, setNotificationTestFeedback] = useState("");
  const [attentionItems, setAttentionItems] = useState<AttentionItem[]>([]);
  const [attentionLoading, setAttentionLoading] = useState(true);
  const [attentionError, setAttentionError] = useState("");
  const [activitySessions, setActivitySessions] = useState<AgentSession[]>([]);
  const [activityLoading, setActivityLoading] = useState(true);
  const [activityError, setActivityError] = useState("");
  const [taskOutcomes, setTaskOutcomes] = useState<AgentSession[]>([]);
  const [taskOutcomesLoading, setTaskOutcomesLoading] = useState(true);
  const [taskOutcomesError, setTaskOutcomesError] = useState("");
  const [dashboardPipelineRuns, setDashboardPipelineRuns] = useState<DashboardPipelineRun[]>([]);
  const [projectPipelineStatuses, setProjectPipelineStatuses] = useState<Record<string, ProjectPipelineStatus>>({});
  const [pipelineHealthLoading, setPipelineHealthLoading] = useState(true);
  const [pipelineHealthErrors, setPipelineHealthErrors] = useState<string[]>([]);
  const [pipelineRefreshKey, setPipelineRefreshKey] = useState(0);
  const [readyBacklogCount, setReadyBacklogCount] = useState<number | null>(null);
  const [readyBacklogProjectCount, setReadyBacklogProjectCount] = useState(0);
  const [readyBacklogLoading, setReadyBacklogLoading] = useState(true);
  const [readyBacklogError, setReadyBacklogError] = useState("");
  const [readyBacklogRefreshKey, setReadyBacklogRefreshKey] = useState(0);
  const [dashboardSchedules, setDashboardSchedules] = useState<ScheduledTask[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(true);
  const [schedulesRefreshKey, setSchedulesRefreshKey] = useState(0);
  const savedNotificationPreferencesRef = useRef({
    enabled: true,
    attention: true,
    taskCompletion: true,
  });
  const notificationSettingsLoadedRef = useRef(false);
  const notificationStatusRef = useRef<NotificationStatus>("unknown");
  const notificationQueueRef = useRef<NotificationEvent[]>([]);
  const notificationPromptOpenRef = useRef(false);
  const notificationProcessingRef = useRef(false);
  const testingNotificationRef = useRef(false);
  const taskResultSessionIdsRef = useRef(new Set<string>());
  const sessionStatusesRef = useRef(new Map<string, SessionStatus>());
  const hasSessionSnapshotRef = useRef(false);

  function notificationEnabled(event: NotificationEvent) {
    const preferences = savedNotificationPreferencesRef.current;
    return preferences.enabled &&
      (event.category === "attention" ? preferences.attention : preferences.taskCompletion);
  }

  function setNotificationPermissionStatus(status: NotificationStatus) {
    notificationStatusRef.current = status;
    setNotificationStatus(status);
  }

  async function processNotificationQueue() {
    if (notificationProcessingRef.current || notificationPromptOpenRef.current) return;
    notificationProcessingRef.current = true;
    try {
      while (notificationQueueRef.current.length > 0) {
        const event = notificationQueueRef.current.shift();
        if (!event || !notificationEnabled(event)) continue;
        if (notificationStatusRef.current === "blocked") {
          notificationQueueRef.current = [];
          return;
        }

        let permissionGranted: boolean;
        try {
          permissionGranted = await isPermissionGranted();
        } catch (reason) {
          notificationQueueRef.current = [];
          setNotificationPermissionStatus("blocked");
          setNotificationError(reason instanceof Error ? reason.message : String(reason));
          return;
        }
        if (!permissionGranted) {
          notificationQueueRef.current.unshift(event);
          notificationPromptOpenRef.current = true;
          setNotificationPromptOpen(true);
          return;
        }

        setNotificationPermissionStatus("available");
        setNotificationError("");
        try {
          await invoke("send_system_notification", {
            category: event.category,
            sessionId: event.sessionId,
            requestId: event.requestId ?? null,
            projectId: event.projectId ?? null,
            taskId: event.taskId ?? null,
            success: event.success ?? null,
          });
        } catch (reason) {
          notificationQueueRef.current = [];
          setNotificationPermissionStatus("blocked");
          setNotificationError(reason instanceof Error ? reason.message : String(reason));
          return;
        }
      }
    } finally {
      notificationProcessingRef.current = false;
    }
  }

  function queueNotification(event: NotificationEvent) {
    if (event.category === "taskResult") {
      if (taskResultSessionIdsRef.current.has(event.sessionId)) return;
      taskResultSessionIdsRef.current.add(event.sessionId);
    }
    if (!notificationSettingsLoadedRef.current || !notificationEnabled(event) ||
      notificationStatusRef.current === "blocked") {
      return;
    }
    notificationQueueRef.current.push(event);
    void processNotificationQueue();
  }

  async function allowNotificationPrompt() {
    try {
      let permissionGranted = await isPermissionGranted();
      if (!permissionGranted) {
        permissionGranted = await requestPermission() === "granted";
      }
      notificationPromptOpenRef.current = false;
      setNotificationPromptOpen(false);
      if (!permissionGranted) {
        notificationQueueRef.current = [];
        setNotificationPermissionStatus("blocked");
        setNotificationError("The operating system did not grant notification permission.");
        return;
      }
      setNotificationPermissionStatus("available");
      setNotificationError("");
      void processNotificationQueue();
    } catch (reason) {
      notificationPromptOpenRef.current = false;
      setNotificationPromptOpen(false);
      notificationQueueRef.current = [];
      setNotificationPermissionStatus("blocked");
      setNotificationError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function dismissNotificationPrompt() {
    notificationPromptOpenRef.current = false;
    notificationQueueRef.current = [];
    setNotificationPromptOpen(false);
  }

  function applySavedNotificationPreferences(value: Settings) {
    savedNotificationPreferencesRef.current = {
      enabled: value.notificationsEnabled,
      attention: value.attentionNotificationsEnabled,
      taskCompletion: value.taskCompletionNotificationsEnabled,
    };
    notificationSettingsLoadedRef.current = true;
    notificationQueueRef.current = notificationQueueRef.current.filter(notificationEnabled);
    if (notificationQueueRef.current.length === 0 && notificationPromptOpenRef.current) {
      notificationPromptOpenRef.current = false;
      setNotificationPromptOpen(false);
    }
  }

  async function checkNotificationPermission() {
    setNotificationTestFeedback("");
    try {
      const granted = await isPermissionGranted();
      setNotificationPermissionStatus(granted ? "available" : "blocked");
      setNotificationError(granted ? "" : "The operating system has not granted notification permission.");
    } catch (reason) {
      setNotificationPermissionStatus("blocked");
      setNotificationError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function sendTestNotification() {
    if (testingNotificationRef.current) return;
    testingNotificationRef.current = true;
    setTestingNotification(true);
    setNotificationError("");
    setNotificationTestFeedback("");
    try {
      let permissionGranted = await isPermissionGranted();
      if (!permissionGranted) {
        permissionGranted = await requestPermission() === "granted";
      }
      if (!permissionGranted) {
        setNotificationPermissionStatus("blocked");
        setNotificationError("The operating system did not grant notification permission.");
        return;
      }
      setNotificationPermissionStatus("available");
      await invoke("send_test_notification");
      setNotificationTestFeedback("Test notification sent to your operating system. If no notification appears, check your OS notification settings.");
    } catch (reason) {
      setNotificationPermissionStatus("blocked");
      setNotificationError(reason instanceof Error ? reason.message : String(reason));
      setNotificationTestFeedback("");
    } finally {
      testingNotificationRef.current = false;
      setTestingNotification(false);
    }
  }

  async function loadProjects() {
    setLoadingProjects(true);
    try {
      setProjects(await invoke<Project[]>("list_projects"));
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setLoadingProjects(false);
    }
  }

  async function removeProject(projectId: string) {
    await invoke("remove_project", { projectId });
    setProjects((current) => current.filter((project) => project.id !== projectId));
    if (selectedProjectId === projectId) setSelectedProjectId("");
    void refreshAttentionItems();
  }

  async function refreshAttentionItems() {
    setAttentionLoading(true);
    setAttentionError("");
    setActivityLoading(true);
    setActivityError("");
    setTaskOutcomesLoading(true);
    setTaskOutcomesError("");
    try {
      const sessions = await invoke<AgentSession[]>("list_agent_sessions", { archived: false });
      setActivitySessions(sessions);
      setTaskOutcomes(sessions
        .filter((session) => session.status === "completed" && !session.taskArchived)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      let snapshotAttentionItems: AttentionItem[] | null = null;
      try {
        snapshotAttentionItems = await loadAttentionItemsFromBackend(sessions);
        setAttentionItems(snapshotAttentionItems);
      } catch (reason) {
        setAttentionError(reason instanceof Error ? reason.message : String(reason));
      }
      if (hasSessionSnapshotRef.current && notificationSettingsLoadedRef.current) {
        const permissionSessionIds = new Set(
          snapshotAttentionItems?.filter((item) => item.kind === "permission").map((item) => item.sessionId) ?? [],
        );
        for (const session of sessions) {
          const previousStatus = sessionStatusesRef.current.get(session.id);
          if (previousStatus === session.status) continue;
          if (session.status !== "completed" && session.status !== "failed") {
            taskResultSessionIdsRef.current.delete(session.id);
          }
          if (session.status === "waiting" && snapshotAttentionItems &&
            !permissionSessionIds.has(session.id)) {
            queueNotification({ category: "attention", sessionId: session.id });
          } else if (session.status === "completed" || session.status === "failed") {
            queueNotification({
              category: "taskResult",
              sessionId: session.id,
              success: session.status === "completed",
            });
          }
        }
      }
      sessionStatusesRef.current = new Map(sessions.map((session) => [session.id, session.status]));
      hasSessionSnapshotRef.current = true;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setAttentionError(message);
      setActivityError(message);
      setTaskOutcomesError(message);
    } finally {
      setAttentionLoading(false);
      setActivityLoading(false);
      setTaskOutcomesLoading(false);
    }
  }

  useEffect(() => {
    void loadProjects();
    void loadSettings();
    void invoke<string | null>("get_current_username")
      .then((currentUserName) => setUserName(currentUserName ?? ""))
      .catch((reason) => {
        setError(`Unable to determine the current operating system user: ${reason instanceof Error ? reason.message : String(reason)}`);
      });
  }, []);

  useEffect(() => {
      const intervalId = window.setInterval(() => {
        setGreeting(getGreetingForLocalTime(new Date()));
      }, 60_000);
      return () => window.clearInterval(intervalId);
  }, []);

  useEffect(() => {
    if (loadingProjects || activeNav !== "Dashboard") return;
    if (projects.length === 0) {
      setDashboardPipelineRuns([]);
      setProjectPipelineStatuses({});
      setPipelineHealthErrors([]);
      setPipelineHealthLoading(false);
      return;
    }

    let disposed = false;
    setPipelineHealthLoading(true);
    void Promise.all(projects.map(async (project) => {
      try {
        const snapshot = await invoke<ProjectPipelines>("get_project_pipelines", { projectId: project.id });
        return { project, snapshot, error: null };
      } catch (reason) {
        return {
          project,
          snapshot: null,
          error: `${project.name}: ${reason instanceof Error ? reason.message : String(reason)}`,
        };
      }
    })).then((results) => {
      if (disposed) return;
      const statuses: Record<string, ProjectPipelineStatus> = {};
      const runs: DashboardPipelineRun[] = [];
      const errors: string[] = [];
      for (const { project, snapshot, error } of results) {
        if (error) errors.push(error);
        statuses[project.id] = dashboardProjectPipelineStatus(snapshot);
        if (snapshot?.configured) {
          runs.push(...snapshot.runs.map((run) => ({
            ...run,
            projectId: project.id,
            projectName: project.name,
          })));
        }
      }
      setProjectPipelineStatuses(statuses);
      setDashboardPipelineRuns(runs);
      setPipelineHealthErrors(errors);
      setPipelineHealthLoading(false);
    });

    return () => {
      disposed = true;
    };
  }, [activeNav, loadingProjects, pipelineRefreshKey, projects]);

  useEffect(() => {
    if (loadingProjects || activeNav !== "Dashboard") return;
    if (projects.length === 0) {
      setReadyBacklogCount(0);
      setReadyBacklogProjectCount(0);
      setReadyBacklogError("");
      setReadyBacklogLoading(false);
      return;
    }

    let disposed = false;
    setReadyBacklogLoading(true);
    setReadyBacklogError("");
    void Promise.all(projects.map(async (project) => {
      try {
        const tasks = await invoke<ProjectTaskSummary[]>("list_project_tasks", { projectId: project.id });
        return { project, tasks, error: "" };
      } catch (reason) {
        return {
          project,
          tasks: null,
          error: `${project.name}: ${reason instanceof Error ? reason.message : String(reason)}`,
        };
      }
    })).then((results) => {
      if (disposed) return;
      const errors = results.flatMap(({ error }) => error ? [error] : []);
      if (errors.length > 0) {
        setReadyBacklogCount(null);
        setReadyBacklogProjectCount(0);
        setReadyBacklogError(errors.join("\n"));
      } else {
        const projectsWithReadyTasks = results.filter(({ tasks }) =>
          tasks?.some((task) => task.status === "backlog" && !task.archived),
        ).length;
        const taskCount = results.reduce((count, { tasks }) =>
          count + (tasks?.filter((task) => task.status === "backlog" && !task.archived).length ?? 0),
        0);
        setReadyBacklogCount(taskCount);
        setReadyBacklogProjectCount(projectsWithReadyTasks);
        setReadyBacklogError("");
      }
      setReadyBacklogLoading(false);
    });

    return () => {
      disposed = true;
    };
  }, [activeNav, loadingProjects, projects, readyBacklogRefreshKey]);

  useEffect(() => {
    if (loadingProjects || activeNav !== "Dashboard") return;
    if (projects.length === 0) {
      setDashboardSchedules([]);
      setSchedulesLoading(false);
      return;
    }

    let disposed = false;
    setSchedulesLoading(true);
    void invoke<ScheduledTask[]>("list_scheduled_tasks", { projectId: null })
      .then((items) => {
        if (!disposed) {
          setDashboardSchedules(Array.isArray(items) ? items : []);
        }
      })
      .catch(() => {
        if (!disposed) {
          setDashboardSchedules([]);
        }
      })
      .finally(() => {
        if (!disposed) setSchedulesLoading(false);
      });

    return () => {
      disposed = true;
    };
  }, [activeNav, loadingProjects, projects, schedulesRefreshKey]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen("scheduled-tasks-updated", () => {
      if (!disposed) {
        setSchedulesRefreshKey((current) => current + 1);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    void refreshAttentionItems();
    let disposed = false;
    const unsubscribers: (() => void)[] = [];
    void listen<string>("agent-session-updated", () => {
      void refreshAttentionItems();
    }).then((unlisten) => {
      if (disposed) {
        unlisten();
      } else {
        unsubscribers.push(unlisten);
      }
    }).catch((reason) => {
      const message = reason instanceof Error ? reason.message : String(reason);
      setAttentionError(message);
      setActivityError(message);
      setTaskOutcomesError(message);
    });
    void listen<{ sessionId: string; permission: PermissionRequest }>("agent-session-permission-requested", (event) => {
      queueNotification({
        category: "attention",
        sessionId: event.payload.sessionId,
        requestId: event.payload.permission.requestId,
      });
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unsubscribers.push(unlisten);
    }).catch((reason) => {
      setNotificationError(reason instanceof Error ? reason.message : String(reason));
    });
    void listen<{
      sessionId: string;
      projectId: string;
      taskId: string;
      success: boolean;
    }>("agent-task-result", (event) => {
      queueNotification({ category: "taskResult", ...event.payload });
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unsubscribers.push(unlisten);
    }).catch((reason) => {
      setNotificationError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      disposed = true;
      unsubscribers.forEach((unlisten) => unlisten());
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unregister: (() => void) | undefined;
    void onAction((event) => {
      if (event.actionId !== "tap") return;
      const extra = event.notification?.extra;
      if (!extra) return;
      const category = extra.category;
      if (category === "test") {
        void getCurrentWindow().show()
          .then(() => getCurrentWindow().setFocus())
          .catch((reason) => {
            setNotificationError(reason instanceof Error ? reason.message : String(reason));
          });
        return;
      }
      const sessionId = extra?.sessionId;
      if (typeof sessionId !== "string") return;
      const requestId = extra.requestId;
      if (category !== "attention" && category !== "taskResult") return;

      if (category === "attention") {
        setAttentionSessionToOpen({
          sessionId,
          ...(typeof requestId === "string" ? { requestId } : {}),
        });
        setActiveNav("Attention inbox");
        void refreshAttentionItems();
      } else {
        setTaskOutcomeSessionToOpen(sessionId);
        setActiveNav("Task outcomes");
        void refreshAttentionItems();
      }
      void getCurrentWindow().show()
        .then(() => getCurrentWindow().setFocus())
        .catch((reason) => {
          setNotificationError(reason instanceof Error ? reason.message : String(reason));
        });
    }).then((listener) => {
      if (disposed) {
        void listener.unregister();
      } else {
        unregister = () => { void listener.unregister(); };
      }
    }).catch((reason) => {
      setNotificationError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      disposed = true;
      unregister?.();
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | undefined;
    void listen<string>("project-loop-error", (event) => {
      if (!disposed) setError(event.payload);
    }).then((unlisten) => {
      if (disposed) unlisten();
      else unsubscribe = unlisten;
    }).catch((reason) => {
      setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      disposed = true;
      unsubscribe?.();
    };
  }, []);

  async function loadSettings() {
    try {
      const loaded = await invoke<Settings>("load_settings");
      const normalized = { ...emptySettings(), ...loaded, transcriptFontSize: loaded.transcriptFontSize ?? 16, uiFontScale: loaded.uiFontScale ?? 100, githubToken: "", jiraToken: "" };
      setSettings(normalized);
      applySavedNotificationPreferences(normalized);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function saveSettings(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingSettings(true);
    setError("");
    try {
      const { githubToken, jiraToken, ...input } = settings;
      const saved = await invoke<Settings>("save_settings", {
        input: {
          ...input,
          githubToken: input.githubAuthMethod === "token" ? githubToken : "",
          jiraToken,
        },
      });
      const normalized = { ...emptySettings(), ...saved, transcriptFontSize: saved.transcriptFontSize ?? 16, uiFontScale: saved.uiFontScale ?? 100, githubToken: "", jiraToken: "" };
      setSettings(normalized);
      applySavedNotificationPreferences(normalized);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSavingSettings(false);
    }
  }

  async function addProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingProject(true);
    setError("");
    try {
      const registeredProject = await invoke<Project>("register_project", { path: projectPath });
      setProjects((current) => current.some((project) => project.id === registeredProject.id)
        ? current.map((project) => project.id === registeredProject.id ? registeredProject : project)
        : [...current, registeredProject]);
      setSelectedProjectId(registeredProject.id);
      setActiveNav("Project workspace");
      setProjectPath("");
      setShowAddProject(false);
      await loadProjects();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSavingProject(false);
    }

  }

  async function chooseProjectFolder() {
    setPickingProjectFolder(true);
    setError("");
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Choose a project folder",
      });
      if (typeof selected === "string") {
        setProjectPath(selected);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPickingProjectFolder(false);
    }
  }

  function openAttentionSession(sessionId: string) {
    setSessionToOpen(sessionId);
    setActiveNav("Agent sessions");
  }

  function openProjectWorkspace(projectId: string) {
    setTaskToOpen(null);
    setProjectSessionToOpen(null);
    setProjectSectionToOpen(null);
    setSelectedProjectId(projectId);
    setActiveNav("Project workspace");
  }

  function openProjectSchedules(projectId: string) {
    setTaskToOpen(null);
    setProjectSessionToOpen(null);
    setProjectSectionToOpen({ projectId, section: "schedules" });
    setSelectedProjectId(projectId);
    setActiveNav("Project workspace");
  }

  function openProjectSession(session: AgentSession) {
    if (!session.projectId) return;
    setTaskToOpen(null);
    setProjectSectionToOpen(null);
    setProjectSessionToOpen({ projectId: session.projectId, sessionId: session.id, archived: session.archived });
    setSelectedProjectId(session.projectId);
    setActiveNav("Project workspace");
  }

  function openProjectTask(session: AgentSession) {
    if (!session.projectId || !session.taskId) return;
    setProjectSessionToOpen(null);
    setProjectSectionToOpen(null);
    setTaskToOpen({ projectId: session.projectId, taskId: session.taskId });
    setSelectedProjectId(session.projectId);
    setActiveNav("Project workspace");
  }

  function updateProject(updatedProject: Project) {
    setProjects((current) => current.map((project) => project.id === updatedProject.id ? updatedProject : project));
  }

  const selectedProject = projects.find((project) => project.id === selectedProjectId);
  const activeSchedules = dashboardSchedules.filter((schedule) => schedule.enabled);
  const upcomingSchedules = activeSchedules
    .filter((schedule) => schedule.nextRunAt !== null)
    .sort((a, b) => (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? ""))
    .slice(0, 4);
  const urgentAttentionCount = attentionItems.filter((item) => item.priority === "High").length;
  const hasActiveActivity = activitySessions.some((session) => isActiveSessionStatus(session.status));
  const completedPipelineRuns = dashboardPipelineRuns
    .filter((run) => run.status === "completed" && ["success", "failure", "timed_out", "startup_failure"].includes(run.conclusion ?? ""))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 20);
  const pipelineHealthPercent = completedPipelineRuns.length === 0
    ? null
    : Math.round((completedPipelineRuns.filter((run) => run.conclusion === "success").length / completedPipelineRuns.length) * 100);
  const pipelineSuccessCount = completedPipelineRuns.filter((run) => run.conclusion === "success").length;

  return (
    <div className="app-shell" style={{ zoom: settings.uiFontScale / 100 }}>
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">A</div>
          <div>
            <strong>Agent Control</strong>
            <span>PLANE</span>
          </div>
        </div>

        <nav aria-label="Primary navigation">
          <p className="nav-label">Workspace</p>
          {navItems.map(([icon, label]) => (
            <button
              className={`nav-item ${activeNav === label || (label === "Projects" && activeNav === "Project workspace") ? "selected" : ""}`}
              key={label}
              onClick={() => setActiveNav(label)}
            >
              <span className="nav-icon" aria-hidden="true">{icon}</span>
              <span>{label}</span>
              {label === "Attention inbox" && attentionItems.length > 0 && <span className="nav-count">{attentionItems.length}</span>}
              {label === "Task outcomes" && taskOutcomes.length > 0 && <span className="nav-count">{taskOutcomes.length}</span>}
            </button>
          ))}
        </nav>

        <nav className="sidebar-projects" aria-label="Projects">
          <div className="sidebar-projects-heading">
            <p className="nav-label">Projects <span>{projects.length}</span></p>
            <button type="button" aria-label="Add project" onClick={() => setShowAddProject(true)}>+</button>
          </div>
          <div className="sidebar-project-list">
            {loadingProjects && projects.length === 0 ? <p className="sidebar-project-empty">Loading projects…</p> : projects.length === 0 ? (
              <p className="sidebar-project-empty">No projects yet</p>
            ) : projects.map((project) => (
              <button
                className={`sidebar-project-item ${activeNav === "Project workspace" && selectedProjectId === project.id ? "selected" : ""}`}
                key={project.id}
                type="button"
                title={project.path}
                aria-current={activeNav === "Project workspace" && selectedProjectId === project.id ? "page" : undefined}
                onClick={() => openProjectWorkspace(project.id)}
              >
                <span className="sidebar-project-dot" aria-hidden="true" />
                <span>{project.name}</span>
              </button>
            ))}
          </div>
        </nav>

        <div className="sidebar-footer">
          <div className="connection">
            <span className="connection-dot" />
            <div>
              <strong>Supervisor online</strong>
              <span>Local runtime connected</span>
            </div>
          </div>
          <div className="footer-stats">
            <span><strong>{projects.length}</strong> projects connected</span>
          </div>
          <div className="sidebar-app-version" aria-label={`App version ${appMetadata.version}`}>
            <span>Version</span>
            <strong>v{appMetadata.version}</strong>
          </div>
        </div>
      </aside>

      <main className="main-content">
        {activeNav === "Settings" ? (
          <SettingsView
            settings={settings}
            setSettings={setSettings}
            onSave={saveSettings}
            saving={savingSettings}
            notificationStatus={notificationStatus}
            notificationError={notificationError}
            testingNotification={testingNotification}
            notificationTestFeedback={notificationTestFeedback}
            onCheckNotificationPermission={() => void checkNotificationPermission()}
            onSendTestNotification={() => void sendTestNotification()}
          />
        ) : activeNav === "Agent sessions" ? (
          <AgentSessionsView settings={settings} transcriptFontSize={settings.transcriptFontSize} initialSessionId={sessionToOpen} />
        ) : activeNav === "Attention inbox" ? (
          <AttentionInboxView
            items={attentionItems}
            loading={attentionLoading}
            error={attentionError}
            onRefresh={refreshAttentionItems}
            onOpenSession={openAttentionSession}
            initialSessionId={attentionSessionToOpen?.sessionId}
            initialRequestId={attentionSessionToOpen?.requestId}
          />
        ) : activeNav === "Task outcomes" ? (
          <TaskOutcomesView
            sessions={taskOutcomes}
            loading={taskOutcomesLoading}
            error={taskOutcomesError}
            onRefresh={refreshAttentionItems}
            onOpenSession={openProjectSession}
            onOpenTask={openProjectTask}
            initialSessionId={taskOutcomeSessionToOpen}
          />
        ) : activeNav === "Project workspace" && selectedProject ? (
          <ProjectWorkspaceView
            key={`${selectedProject.id}:${projectSectionToOpen?.section ?? ""}`}
            project={selectedProject}
            settings={settings}
            transcriptFontSize={settings.transcriptFontSize}
            initialSection={projectSectionToOpen?.projectId === selectedProject.id ? projectSectionToOpen.section : undefined}
            initialTaskId={taskToOpen?.projectId === selectedProject.id ? taskToOpen.taskId : undefined}
            initialSessionId={projectSessionToOpen?.projectId === selectedProject.id ? projectSessionToOpen.sessionId : undefined}
            initialSessionArchived={projectSessionToOpen?.projectId === selectedProject.id ? projectSessionToOpen.archived : undefined}
            onProjectUpdated={updateProject}
            onTaskOutcomesRefresh={() => { void refreshAttentionItems(); }}
          />
        ) : activeNav === "Projects" || activeNav === "Project workspace" ? (
          <ProjectsView projects={projects} loading={loadingProjects} onAddProject={() => setShowAddProject(true)} onOpenProject={openProjectWorkspace} onRefresh={() => void loadProjects()} onRemoveProject={removeProject} />
        ) : <>
        <header className="topbar">
          <div>
            <p className="eyebrow">Thursday, November 6, 2026</p>
            <h1>{greeting}{userName ? `, ${userName}` : ""} <span className="wave">✦</span></h1>
            <p className="subtitle">Here is what is happening across your projects.</p>
          </div>
          <button className="primary-button" onClick={() => setShowAddProject(true)}>
            <span aria-hidden="true">+</span> Add project
          </button>
        </header>

        <section className="summary-grid" aria-label="Workspace summary">
          <article className="summary-card">
            <div className="card-heading"><span>ACTIVE AGENTS</span><span className="card-icon purple">◉</span></div>
            <strong className="metric">{projects.length} <small>projects</small></strong>
            <div className="metric-meta">Connected local projects</div>
            <div className="mini-bars"><i /><i /><i className="muted" /><i className="muted" /><i className="muted" /></div>
          </article>
          <article className="summary-card">
            <div className="card-heading"><span>NEEDS ATTENTION</span><span className="card-icon amber">!</span></div>
            <strong className="metric">{attentionItems.length}</strong>
            <div className="metric-meta">{urgentAttentionCount} high priority item{urgentAttentionCount === 1 ? "" : "s"}</div>
            <div className="severity-bar">{attentionItems.slice(0, 4).map((item) => <i key={item.id} />)}{attentionItems.length === 0 && <i className="muted" />}</div>
          </article>
          <article className="summary-card" aria-label="Ready backlog summary">
            <div className="card-heading">
              <span>READY BACKLOG</span>
              <div className="pipeline-health-actions">
                <button
                  className="pipeline-health-refresh"
                  type="button"
                  aria-label="Refresh ready backlog"
                  onClick={() => {
                    setReadyBacklogLoading(true);
                    setReadyBacklogRefreshKey((current) => current + 1);
                  }}
                  disabled={readyBacklogLoading || loadingProjects || projects.length === 0}
                >
                  {readyBacklogLoading ? "Refreshing…" : "Refresh"}
                </button>
                <span className="card-icon blue" aria-hidden="true">≡</span>
              </div>
            </div>
            <strong className="metric">
              {readyBacklogLoading || readyBacklogError ? "—" : readyBacklogCount}
            </strong>
            <div className="metric-meta">
              {readyBacklogLoading
                ? "Loading project tasks…"
                : readyBacklogError
                  ? "Unable to load backlog"
                  : readyBacklogCount === 0
                    ? "No tasks ready to start"
                    : `Ready to start across ${readyBacklogProjectCount} project${readyBacklogProjectCount === 1 ? "" : "s"}`}
            </div>
            {readyBacklogError && <div className="pipeline-health-error" role="alert" title={readyBacklogError}>
              Could not load backlog for one or more projects
            </div>}
          </article>
          <article className="summary-card">
            <div className="card-heading">
              <span>PIPELINE HEALTH</span>
              <div className="pipeline-health-actions">
                <button
                  className="pipeline-health-refresh"
                  type="button"
                  aria-label="Refresh pipeline health"
                  onClick={() => {
                    setPipelineHealthLoading(true);
                    setPipelineRefreshKey((current) => current + 1);
                  }}
                  disabled={pipelineHealthLoading || loadingProjects || projects.length === 0}
                >
                  {pipelineHealthLoading ? "Refreshing…" : "Refresh"}
                </button>
                <span className="card-icon green" aria-hidden="true">↗</span>
              </div>
            </div>
            <strong className="metric">{pipelineHealthLoading ? "…" : pipelineHealthPercent === null ? "—" : <>{pipelineHealthPercent}<small>%</small></>}</strong>
            <div className="metric-meta">
              {pipelineHealthLoading
                ? "Loading recent workflow runs…"
                : completedPipelineRuns.length > 0
                  ? `${pipelineSuccessCount} of ${completedPipelineRuns.length} recent runs succeeded`
                  : "No completed workflow runs available"}
            </div>
            {pipelineHealthErrors.length > 0 && <div className="pipeline-health-error" role="status" title={pipelineHealthErrors.join("\n")}>
              Could not load runs for {pipelineHealthErrors.length} project{pipelineHealthErrors.length === 1 ? "" : "s"}
            </div>}
            {completedPipelineRuns.length > 0 && <div className="sparkline" aria-label="Recent completed pipeline runs">
              {[...completedPipelineRuns].reverse().map((run) => (
                <i
                  key={`${run.projectId}:${run.id}`}
                  className={run.conclusion === "success" ? "success" : "failure"}
                  title={`${run.projectName}: ${run.name} — ${run.conclusion}`}
                  aria-label={`${run.projectName}: ${run.name} — ${run.conclusion}`}
                />
              ))}
            </div>}
          </article>
        </section>

        <section className="section-block projects-section">
          <div className="section-header">
            <div><h2>Projects</h2><span className="section-caption">Live workspace overview</span></div>
            <button className="text-button" onClick={() => setActiveNav("Projects")}>View all projects <span>→</span></button>
          </div>
          <div className="table-card">
            <div className="table-row table-head"><span>PROJECT</span><span>ACTIVE AGENTS</span><span>PROGRESS</span><span>PIPELINE</span><span>GIT STATE</span><span /></div>
            {loadingProjects && <div className="empty-row">Loading local projects…</div>}
            {!loadingProjects && projects.length === 0 && <div className="empty-row">No projects connected yet. Add a local folder to get started.</div>}
            {!loadingProjects && projects.map((project) => (
              <div className="table-row" key={project.name}>
                <div className="project-name"><span className="project-avatar">{project.name.charAt(0)}</span><div><strong>{project.name}</strong><span>{project.gitState === "not-git" ? "Folder" : <code>{project.branch}</code>} · {project.path}</span></div></div>
                <span className="agent-count"><span className="idle-dot" /> No agents</span>
                <div className="progress-cell"><div className="progress-track"><span style={{ width: "0%" }} /></div><small>—</small></div>
                <StatusBadge {...(projectPipelineStatuses[project.id] ?? { status: "unknown", label: pipelineHealthLoading ? "Loading" : "No data" })} />
                <span className={`git-state ${project.gitState}`}><span /> {project.gitState === "clean" ? "Clean" : project.gitState === "dirty" ? "Changes" : "Not a Git repo"}</span>
                <button className="row-action" aria-label={`Open ${project.name}`} onClick={() => openProjectWorkspace(project.id)}>→</button>
              </div>
            ))}
          </div>
        </section>

        <section className="section-block dashboard-schedules-section" aria-label="Upcoming scheduled tasks">
          <div className="section-header">
            <div>
              <h2>Scheduled tasks</h2>
              <span className="section-caption">
                {schedulesLoading && dashboardSchedules.length === 0
                  ? "Checking active schedules…"
                  : `${activeSchedules.length} active schedule${activeSchedules.length === 1 ? "" : "s"} across connected projects`}
              </span>
            </div>
          </div>
          <div className="inbox-card">
            {schedulesLoading && dashboardSchedules.length === 0 ? (
              <div className="empty-card">Loading scheduled tasks…</div>
            ) : upcomingSchedules.length === 0 ? (
              <div className="empty-card">
                No upcoming scheduled runs. Open any project’s Schedules tab to automate recurring or one-time agent tasks.
              </div>
            ) : upcomingSchedules.map((schedule) => (
              <button
                className="inbox-item dashboard-schedule-item"
                key={schedule.id}
                type="button"
                onClick={() => openProjectSchedules(schedule.projectId)}
              >
                <span className="inbox-icon task-turn" aria-hidden="true">◷</span>
                <div>
                  <strong title={schedule.title}>{schedule.title}</strong>
                  <span>{schedule.projectName} · {schedule.scheduleSummary} · {providerLabel(schedule.provider)}</span>
                </div>
                <time>{schedule.nextRunAt ? formatLocalTimestamp(schedule.nextRunAt) : "Paused"}</time>
              </button>
            ))}
          </div>
        </section>

        <div className="lower-grid">
          <section className="section-block">
            <div className="section-header"><div><h2>Attention inbox</h2><span className="section-caption">Items that need your decision</span></div><button className="text-button" onClick={() => setActiveNav("Attention inbox")}>Open inbox <span>→</span></button></div>
            <div className="inbox-card">
              {attentionLoading && attentionItems.length === 0 && <div className="empty-card">Loading attention items…</div>}
              {!attentionLoading && attentionError && attentionItems.length === 0 && <div className="empty-card">{attentionError}</div>}
              {!attentionLoading && !attentionError && attentionItems.length === 0 && <div className="empty-card">You’re all caught up. Finished task turns, new permissions, and failed sessions will appear here.</div>}
              {attentionItems.slice(0, 4).map((item) => (
                <button className="inbox-item" key={item.id} onClick={() => setActiveNav("Attention inbox")}>
                  <span className={`inbox-icon ${item.kind === "failure" ? "failure" : item.kind === "task-turn" ? "task-turn" : "high"}`}>
                    {item.kind === "permission" ? "⌘" : item.kind === "task-turn" ? "◷" : "!"}
                  </span>
                  <div><strong title={item.title}>{item.title}</strong><span>{item.project} · {providerLabel(item.agent)}</span></div>
                  <time>{formatLocalTimestamp(item.updatedAt)}</time>
                </button>
              ))}
            </div>
          </section>
          <section className="section-block activity-section">
            <div className="section-header">
              <div>
                <h2>Live activity</h2>
                <span className={`section-caption live-caption ${activityLoading ? "is-loading" : hasActiveActivity ? "is-streaming" : "is-idle"}`}>
                  {activityLoading ? (
                    <LoadingSpinnerIcon size="xs" className="live-caption-spinner" />
                  ) : (
                    <span className="live-caption-dot" aria-hidden="true" />
                  )}
                  {activityLoading && activitySessions.length === 0
                    ? "Loading activity…"
                    : hasActiveActivity
                      ? "Streaming now"
                      : "Recent activity"}
                </span>
              </div>
              <button className="text-button" type="button" onClick={() => { setSessionToOpen(""); setActiveNav("Agent sessions"); }}>View transcript <span>→</span></button>
            </div>
            <div className="activity-card">
              {activityLoading && activitySessions.length === 0 && (
                <div className="empty-card activity-loading-state" role="status">
                  <LoadingSpinnerIcon size="md" className="activity-loading-spinner" />
                  <span>Loading recent activity…</span>
                </div>
              )}
              {!activityLoading && activitySessions.length === 0 && !activityError && <div className="empty-card">Session activity will appear here when an agent session starts.</div>}
              {!activityLoading && activitySessions.length === 0 && activityError && <div className="empty-card" role="status">{activityError}</div>}
              {activitySessions.slice(0, 5).map((session) => (
                <button className={`activity-item activity-item-${session.status}`} key={session.id} type="button" onClick={() => openAttentionSession(session.id)}>
                  <span className={`activity-status-tile activity-status-tile-${session.status}`} aria-hidden="true">
                    <SessionStatusIcon status={session.status} size="md" />
                  </span>
                  <div className="activity-item-copy">
                    <strong title={stripTaskCompletionProtocol(session.task) || providerLabel(session.provider)}>{stripTaskCompletionProtocol(session.task) || providerLabel(session.provider)}</strong>
                    <span>{session.project} · {session.step || session.lastEvent || session.status}</span>
                    {session.lastEvent && session.lastEvent !== session.step && <span>{session.lastEvent}</span>}
                  </div>
                  <div className="activity-item-meta">
                    <span className={`activity-status-pill session-status-${session.status}`} data-session-status={session.status}>
                      {SESSION_STATUS_LABELS[session.status]}
                    </span>
                    <time>{formatLocalTimestamp(session.updatedAt)}</time>
                  </div>
                </button>
              ))}
              {activityError && activitySessions.length > 0 && <div className="empty-card" role="status">Live activity may be stale: {activityError}</div>}
            </div>
          </section>
        </div>
        </>}
      </main>

      {notificationPromptOpen && (
        <div className="modal-backdrop" role="presentation">
          <section className="modal notification-permission-modal" role="dialog" aria-modal="true" aria-labelledby="notification-permission-title">
            <div className="modal-title"><div><p className="eyebrow">SYSTEM NOTIFICATIONS</p><h2 id="notification-permission-title">Stay informed about agent activity</h2></div></div>
            <p className="modal-copy">Allow Agent Control Plane to notify you when an agent needs your input or a task finishes. Your operating system may ask you to allow notifications.</p>
            <div className="modal-actions">
              <button type="button" className="secondary-button" onClick={dismissNotificationPrompt}>Not now</button>
              <button type="button" className="primary-button" onClick={() => void allowNotificationPrompt()}>Enable notifications</button>
            </div>
          </section>
        </div>
      )}
      {showAddProject && (
        <div className="modal-backdrop" role="presentation" onClick={() => setShowAddProject(false)}>
          <form className="modal" role="dialog" aria-modal="true" aria-labelledby="add-project-title" onSubmit={addProject} onClick={(event) => event.stopPropagation()}>
            <div className="modal-title"><div><p className="eyebrow">PROJECT SETUP</p><h2 id="add-project-title">Add a local project</h2></div><button type="button" className="close-button" onClick={() => setShowAddProject(false)} aria-label="Close">×</button></div>
            <p className="modal-copy">Add any existing local folder. Git branch and working-tree details are shown automatically when it is a repository.</p>
            <label className="field-label" htmlFor="project-path">Folder path</label>
            <div className="path-picker-row"><input id="project-path" className="path-input" value={projectPath} onChange={(event) => setProjectPath(event.currentTarget.value)} placeholder="/Users/you/Projects/my-folder" autoFocus /><button type="button" className="secondary-button browse-button" onClick={() => void chooseProjectFolder()} disabled={pickingProjectFolder}>{pickingProjectFolder ? "Opening…" : "Open folder"}</button></div>
            <div className="modal-actions"><button type="button" className="secondary-button" onClick={() => setShowAddProject(false)}>Cancel</button><button type="submit" className="primary-button" disabled={savingProject || !projectPath.trim()}>{savingProject ? "Adding…" : "Add folder"}</button></div>
          </form>
        </div>
      )}
      {error && <div className="error-toast" role="alert"><strong>Action failed</strong><span>{error}</span><button onClick={() => setError("")} aria-label="Dismiss error">×</button></div>}
    </div>
  );
}

export default App;
