import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";

export function AttachmentPicker({
  paths,
  onChange,
  disabled = false,
}: {
  paths: string[];
  onChange: (paths: string[]) => void;
  disabled?: boolean;
}) {
  const [error, setError] = useState("");

  async function addFiles() {
    setError("");
    try {
      const selected = await open({ multiple: true });
      if (!selected) return;
      const selectedPaths = Array.isArray(selected) ? selected : [selected];
      onChange([...new Set([...paths, ...selectedPaths])]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  return (
    <div className="attachment-picker">
      <button className="secondary-button attachment-add-button" type="button" onClick={() => void addFiles()} disabled={disabled}>
        Attach files
      </button>
      {paths.length > 0 && (
        <ul className="attachment-list" aria-label="Attached files">
          {paths.map((path) => (
            <li className="attachment-chip" key={path}>
              <span title={path}>{path}</span>
              <button
                type="button"
                aria-label={`Remove attachment ${path}`}
                disabled={disabled}
                onClick={() => onChange(paths.filter((attachedPath) => attachedPath !== path))}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="attachment-help" role="note">
        Files stay in place. Agent access to files outside its workspace depends on the provider&apos;s local permissions.
      </p>
      {error && <p className="attachment-error" role="alert">{error}</p>}
    </div>
  );
}
