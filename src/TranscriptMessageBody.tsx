import {
  Children,
  ComponentPropsWithoutRef,
  createContext,
  isValidElement,
  ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown, { Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  getAttachmentDisplayName,
  isSafeExternalUrl,
  parseTranscriptAttachments,
  shouldCollapseTranscriptMessage,
} from "./transcriptFormat";

export type TranscriptMessageBodyProps = {
  content: string;
  role: "user" | "assistant";
  collapsible?: boolean;
};

const InsideCodeBlockContext = createContext(false);

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [[rehypeHighlight, { detect: false, ignoreMissing: true }]] as ComponentPropsWithoutRef<
  typeof ReactMarkdown
>["rehypePlugins"];

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractPlainText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return "";
}

function extractLanguageLabel(children: ReactNode): string {
  const childArray = Children.toArray(children);
  for (const child of childArray) {
    if (isValidElement<{ className?: string }>(child)) {
      const className = child.props.className ?? "";
      const match = className.match(/language-([a-zA-Z0-9_+-]+)/);
      if (match?.[1]) {
        return match[1].toLowerCase();
      }
    }
  }
  return "text";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const language = useMemo(() => extractLanguageLabel(children), [children]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopyCode() {
    if (!navigator.clipboard?.writeText) return;
    const rawCode = extractPlainText(children).replace(/\n$/, "");
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 2000);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  return (
    <div className="transcript-code-block">
      <div className="transcript-code-header">
        <span className="transcript-code-lang">{language}</span>
        <button
          type="button"
          className="transcript-copy-btn"
          aria-label="Copy code"
          onClick={() => void handleCopyCode()}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <InsideCodeBlockContext.Provider value={true}>
        <pre>{children}</pre>
      </InsideCodeBlockContext.Provider>
    </div>
  );
}

function MarkdownCode({ className, children, ...props }: ComponentPropsWithoutRef<"code">) {
  const insideCodeBlock = useContext(InsideCodeBlockContext);
  if (insideCodeBlock) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  }
  const mergedClassName = className ? `transcript-inline-code ${className}` : "transcript-inline-code";
  return (
    <code className={mergedClassName} {...props}>
      {children}
    </code>
  );
}

function MarkdownLink({ href, children, ...props }: ComponentPropsWithoutRef<"a">) {
  if (!isSafeExternalUrl(href) || !href) {
    return <span className="transcript-unsafe-link">{children}</span>;
  }
  return (
    <a
      href={href}
      className="transcript-link"
      onClick={(event) => {
        event.preventDefault();
        void openUrl(href).catch(() => {
          // Ignore opener failures.
        });
      }}
      {...props}
    >
      {children}
    </a>
  );
}

function MarkdownTable({ children, ...props }: ComponentPropsWithoutRef<"table">) {
  return (
    <div className="transcript-table-wrap">
      <table {...props}>{children}</table>
    </div>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  code: MarkdownCode,
  a: MarkdownLink,
  table: MarkdownTable,
};

export function TranscriptMessageBody({
  content,
  role,
  collapsible = false,
}: TranscriptMessageBodyProps) {
  const [showRaw, setShowRaw] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copiedMessage, setCopiedMessage] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const { body, attachments } = useMemo(() => parseTranscriptAttachments(content), [content]);
  const isCollapsible = collapsible && !showRaw && shouldCollapseTranscriptMessage(body);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  async function handleCopyMessage() {
    if (!navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedMessage(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedMessage(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  }

  const renderedMarkdown = body.length > 0 && (
    <div className="transcript-markdown">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={MARKDOWN_COMPONENTS}
      >
        {body}
      </ReactMarkdown>
    </div>
  );

  return (
    <div className={`transcript-message-body transcript-message-${role}`}>
      <div className="transcript-message-actions">
        <button
          type="button"
          className={`transcript-action-btn ${showRaw ? "active" : ""}`}
          aria-label="Toggle raw message"
          aria-pressed={showRaw}
          onClick={() => setShowRaw((prev) => !prev)}
        >
          {showRaw ? "Rendered" : "Raw"}
        </button>
        <button
          type="button"
          className="transcript-action-btn"
          aria-label="Copy message"
          onClick={() => void handleCopyMessage()}
        >
          {copiedMessage ? "Copied" : "Copy"}
        </button>
      </div>
      {showRaw ? (
        <pre className="transcript-raw">{content}</pre>
      ) : (
        <>
          {isCollapsible ? (
            <>
              <div
                className={`transcript-collapsible ${expanded ? "" : "transcript-collapsible-clamped"}`}
              >
                {renderedMarkdown}
              </div>
              <button
                type="button"
                className="transcript-expand-btn"
                aria-expanded={expanded}
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? "Show less" : "Show more"}
              </button>
            </>
          ) : (
            renderedMarkdown
          )}
          {attachments.length > 0 && (
            <ul className="transcript-attachments" aria-label="Message attachments">
              {attachments.map((filePath, index) => (
                <li
                  className="attachment-chip transcript-attachment-chip"
                  key={`${filePath}-${index}`}
                  title={filePath}
                >
                  <span>{getAttachmentDisplayName(filePath)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
