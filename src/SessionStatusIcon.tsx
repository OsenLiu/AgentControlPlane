export type SessionStatus =
  | "starting"
  | "running"
  | "waiting"
  | "idle"
  | "paused"
  | "completed"
  | "failed"
  | "orphaned"
  | "unknown";

export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  starting: "Starting",
  running: "Running",
  waiting: "Waiting for you",
  idle: "Ready",
  paused: "Paused",
  completed: "Completed",
  failed: "Failed",
  orphaned: "Orphaned",
  unknown: "Unknown",
};

export function isActiveSessionStatus(status: SessionStatus): boolean {
  return status === "starting" || status === "running" || status === "waiting";
}

export function isAnimatedSessionStatus(status: SessionStatus): boolean {
  return status === "starting" || status === "running" || status === "waiting" || status === "idle";
}

export function LoadingSpinnerIcon({
  size = "sm",
  className = "",
  label,
}: {
  size?: "xs" | "sm" | "md";
  className?: string;
  label?: string;
}) {
  return (
    <span
      className={`status-icon status-icon-${size} status-icon-loading${className ? ` ${className}` : ""}`}
      data-loading-icon="true"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <svg viewBox="0 0 16 16" fill="none" focusable="false">
        <circle className="status-icon-track" cx="8" cy="8" r="5.5" strokeWidth="1.6" />
      </svg>
      <svg className="status-icon-layer status-icon-spin" viewBox="0 0 16 16" fill="none" focusable="false">
        <path
          className="status-icon-arc"
          d="M8 2.5A5.5 5.5 0 0 1 13.5 8"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
        <circle className="status-icon-head" cx="13.5" cy="8" r="1.15" />
      </svg>
    </span>
  );
}

export function SessionStatusIcon({
  status,
  size = "sm",
  className = "",
}: {
  status: SessionStatus;
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const animated = isAnimatedSessionStatus(status);

  return (
    <span
      className={`status-icon status-icon-${size} status-icon-${status}${className ? ` ${className}` : ""}`}
      data-status-icon={status}
      data-animated={animated ? "true" : "false"}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16" fill="none" focusable="false">
        {status === "starting" && (
          <>
            <circle className="status-icon-track" cx="8" cy="8" r="5.5" strokeWidth="1.4" />
            <circle className="status-icon-core status-icon-core-pulse" cx="8" cy="8" r="1.65" />
          </>
        )}

        {status === "running" && (
          <>
            <circle className="status-icon-track" cx="8" cy="8" r="5.5" strokeWidth="1.45" />
            <circle className="status-icon-core status-icon-core-pulse" cx="8" cy="8" r="1.75" />
          </>
        )}

        {status === "waiting" && (
          <>
            <circle className="status-icon-halo status-icon-waiting-ring" cx="8" cy="8" r="5.8" strokeWidth="1.2" />
            <circle className="status-icon-ring" cx="8" cy="8" r="5.6" strokeWidth="1.35" />
            <path
              className="status-icon-glyph"
              d="M6.55 6.25a1.55 1.55 0 0 1 3 .55c0 .95-1.55 1.25-1.55 2.2"
              strokeWidth="1.45"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle className="status-icon-core" cx="8" cy="11.3" r="0.85" />
          </>
        )}

        {status === "idle" && (
          <>
            <circle className="status-icon-ring" cx="8" cy="8" r="5.5" strokeWidth="1.4" />
            <circle className="status-icon-core status-icon-idle-breathe" cx="8" cy="8" r="2.2" />
          </>
        )}

        {status === "paused" && (
          <>
            <circle className="status-icon-ring" cx="8" cy="8" r="5.5" strokeWidth="1.35" />
            <path
              className="status-icon-glyph"
              d="M6.4 5.5v5M9.6 5.5v5"
              strokeWidth="1.55"
              strokeLinecap="round"
            />
          </>
        )}

        {status === "completed" && (
          <>
            <circle className="status-icon-ring status-icon-filled-ring" cx="8" cy="8" r="5.5" strokeWidth="1.4" />
            <path
              className="status-icon-glyph"
              d="M5.35 8.15 7.2 10l3.55-3.8"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        )}

        {status === "failed" && (
          <>
            <circle className="status-icon-ring status-icon-filled-ring" cx="8" cy="8" r="5.5" strokeWidth="1.4" />
            <path
              className="status-icon-glyph"
              d="M5.75 5.75 10.25 10.25M10.25 5.75 5.75 10.25"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </>
        )}

        {status === "orphaned" && (
          <>
            <circle
              className="status-icon-ring"
              cx="8"
              cy="8"
              r="5.5"
              strokeWidth="1.35"
              strokeDasharray="2.8 2.1"
            />
            <path
              className="status-icon-glyph"
              d="M5.75 10.25 10.25 5.75"
              strokeWidth="1.45"
              strokeLinecap="round"
            />
          </>
        )}

        {status === "unknown" && (
          <>
            <circle
              className="status-icon-ring"
              cx="8"
              cy="8"
              r="5.5"
              strokeWidth="1.35"
              strokeDasharray="2 2.2"
            />
            <path
              className="status-icon-glyph"
              d="M6.1 8h3.8"
              strokeWidth="1.45"
              strokeLinecap="round"
            />
          </>
        )}
      </svg>
      {status === "starting" && (
        <svg className="status-icon-layer status-icon-spin-slow" viewBox="0 0 16 16" fill="none" focusable="false">
          <path
            className="status-icon-arc"
            d="M8 2.5A5.5 5.5 0 0 1 12.76 5.25"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
          <path
            className="status-icon-arc status-icon-arc-secondary"
            d="M8 13.5A5.5 5.5 0 0 1 3.24 10.75"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
      )}
      {status === "running" && (
        <svg className="status-icon-layer status-icon-spin" viewBox="0 0 16 16" fill="none" focusable="false">
          <path
            className="status-icon-arc"
            d="M8 2.5A5.5 5.5 0 1 1 3.24 10.75"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      )}
    </span>
  );
}

export function SessionStatusBadge({ status }: { status: SessionStatus }) {
  return (
    <span className={`session-status session-status-${status}`} data-session-status={status}>
      <SessionStatusIcon status={status} size="sm" />
      <span className="session-status-label">{SESSION_STATUS_LABELS[status]}</span>
    </span>
  );
}
