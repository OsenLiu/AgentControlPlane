export type TranscriptMessage = {
  role: "user" | "assistant" | "activity";
  content: string;
  timestamp: string;
  eventType?: string;
  status?: string;
  details?: string;
};

export type ParsedTranscriptAttachments = {
  body: string;
  attachments: string[];
};

const ATTACHMENT_HEADER_PATTERN = /(?:\r\n|\n){2}Attached files:(?:\r\n|\n)/g;
const ATTACHMENT_LINE_PATTERN = /^- ("(?:\\.|[^"\\])*")$/;
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function stripTaskCompletionProtocol(content: string): string {
  return content.replace(
    /\n\n# Task completion protocol\nEnd your response with one fenced apt-status JSON block\.[\s\S]*$/,
    "",
  );
}

export function getTranscriptDisplayContent(message: TranscriptMessage): string {
  if (message.role === "assistant") {
    return message.content.replace(/```apt-status\b[\s\S]*?```/gi, "").trim();
  }
  return stripTaskCompletionProtocol(message.content);
}

export function parseTranscriptAttachments(content: string): ParsedTranscriptAttachments {
  let lastMatch: RegExpExecArray | null = null;
  ATTACHMENT_HEADER_PATTERN.lastIndex = 0;
  for (let current = ATTACHMENT_HEADER_PATTERN.exec(content); current; current = ATTACHMENT_HEADER_PATTERN.exec(content)) {
    lastMatch = current;
  }
  if (!lastMatch) {
    return { body: content, attachments: [] };
  }

  const body = content.slice(0, lastMatch.index);
  const rawLines = content.slice(lastMatch.index + lastMatch[0].length);
  if (!rawLines) {
    return { body: content, attachments: [] };
  }
  const lines = rawLines.split(/\r?\n/);
  const attachments: string[] = [];

  for (const line of lines) {
    const lineMatch = line.match(ATTACHMENT_LINE_PATTERN);
    if (!lineMatch) {
      return { body: content, attachments: [] };
    }
    try {
      const parsed: unknown = JSON.parse(lineMatch[1]);
      if (typeof parsed !== "string" || parsed.length === 0) {
        return { body: content, attachments: [] };
      }
      attachments.push(parsed);
    } catch {
      return { body: content, attachments: [] };
    }
  }

  if (attachments.length === 0) {
    return { body: content, attachments: [] };
  }

  return { body, attachments };
}

export function getAttachmentDisplayName(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/, "");
  if (!trimmed) {
    return filePath;
  }
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

export function isSafeExternalUrl(href: string | undefined): boolean {
  if (!href) {
    return false;
  }
  const trimmed = href.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

export function shouldCollapseTranscriptMessage(content: string): boolean {
  return content.split("\n").length > 14 || content.length > 900;
}
