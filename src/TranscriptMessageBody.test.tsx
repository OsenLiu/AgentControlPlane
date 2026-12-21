import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openUrl } from "@tauri-apps/plugin-opener";
import { TranscriptMessageBody } from "./TranscriptMessageBody";

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(),
}));

const openUrlMock = vi.mocked(openUrl);

describe("TranscriptMessageBody", () => {
  beforeEach(() => {
    openUrlMock.mockReset();
    openUrlMock.mockResolvedValue(undefined);
  });

  it("renders GFM markdown features for both assistant and user roles", () => {
    const markdown = [
      "## Summary",
      "",
      "Updated **bold** and *italic* with `inlineCode()`.",
      "",
      "- Item one",
      "- [x] Completed task",
      "- [ ] Pending task",
      "",
      "> Quoted note",
      "",
      "| Column | Value |",
      "| --- | --- |",
      "| Status | Passing |",
    ].join("\n");

    const { container, rerender } = render(
      <TranscriptMessageBody content={markdown} role="assistant" />,
    );

    expect(screen.getByRole("heading", { level: 2, name: "Summary" })).toBeTruthy();
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("em")?.textContent).toBe("italic");
    expect(container.querySelector("code.transcript-inline-code")?.textContent).toBe("inlineCode()");
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(container.querySelector("blockquote")?.textContent).toContain("Quoted note");
    expect(container.querySelector(".transcript-table-wrap table")).toBeTruthy();

    rerender(<TranscriptMessageBody content={"### User Heading\n\n- **Point**"} role="user" />);
    expect(screen.getByRole("heading", { level: 3, name: "User Heading" })).toBeTruthy();
    expect(container.querySelector("strong")?.textContent).toBe("Point");
  });

  it("renders fenced code blocks with language badge, hljs tokens, and copy button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const content = "Here is code:\n\n```ts\nconst x = 1;\n```";
    const { container } = render(<TranscriptMessageBody content={content} role="assistant" />);

    expect(container.querySelector(".transcript-code-lang")?.textContent).toBe("ts");
    expect(container.querySelector("code.hljs")).toBeTruthy();
    expect(container.querySelector(".hljs-keyword")?.textContent).toBe("const");

    const copyButton = screen.getByRole("button", { name: "Copy code" });
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("const x = 1;");
    });
    expect(copyButton.textContent).toBe("Copied");
  });

  it("falls back to text label for language-less fenced code blocks", () => {
    const content = "```\nplain log line\n```";
    const { container } = render(<TranscriptMessageBody content={content} role="assistant" />);

    expect(container.querySelector(".transcript-code-lang")?.textContent).toBe("text");
    expect(container.querySelector("pre code.transcript-inline-code")).toBeNull();
  });

  it("escapes raw HTML instead of injecting script or img tags", () => {
    const content = 'Safe <script>alert(1)</script><img src="x" onerror="alert(1)" /> text';
    const { container } = render(<TranscriptMessageBody content={content} role="assistant" />);

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("opens safe external links via openUrl and neutralizes unsafe links", async () => {
    const content = [
      "[Docs](https://example.com/docs)",
      "[Mail](mailto:dev@example.com)",
      "[Bad](javascript:alert(1))",
      "[Local](file:///etc/passwd)",
    ].join(" ");

    const { container } = render(<TranscriptMessageBody content={content} role="assistant" />);

    const docsLink = screen.getByRole("link", { name: "Docs" });
    fireEvent.click(docsLink);
    await waitFor(() => {
      expect(openUrlMock).toHaveBeenCalledWith("https://example.com/docs");
    });

    const mailLink = screen.getByRole("link", { name: "Mail" });
    fireEvent.click(mailLink);
    await waitFor(() => {
      expect(openUrlMock).toHaveBeenCalledWith("mailto:dev@example.com");
    });

    expect(screen.queryByRole("link", { name: "Bad" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Local" })).toBeNull();
    const unsafeLinks = container.querySelectorAll(".transcript-unsafe-link");
    expect(unsafeLinks).toHaveLength(2);
    expect(unsafeLinks[0].textContent).toBe("Bad");
    expect(unsafeLinks[1].textContent).toBe("Local");
    expect(openUrlMock).toHaveBeenCalledTimes(2);
  });

  it("renders trailing Attached files paths as attachment chips with basename and full-path tooltip", () => {
    const content = [
      "Please check these files.",
      "",
      "Attached files:",
      '- "/tmp/notes file.txt"',
      '- "C:\\\\work\\\\spec.md"',
    ].join("\n");

    const { container } = render(<TranscriptMessageBody content={content} role="user" />);

    const list = screen.getByRole("list", { name: "Message attachments" });
    const chips = list.querySelectorAll(".transcript-attachment-chip");
    expect(chips).toHaveLength(2);
    expect(chips[0].textContent).toBe("notes file.txt");
    expect(chips[0].getAttribute("title")).toBe("/tmp/notes file.txt");
    expect(chips[1].textContent).toBe("spec.md");
    expect(chips[1].getAttribute("title")).toBe("C:\\work\\spec.md");
    expect(container.querySelector(".transcript-markdown")?.textContent).not.toContain("Attached files:");
  });

  it("toggles between formatted markdown and raw text preserving attachment suffix", () => {
    const content = 'Check **bold** text\n\nAttached files:\n- "/tmp/spec.md"';
    const { container } = render(<TranscriptMessageBody content={content} role="user" />);

    const toggleButton = screen.getByRole("button", { name: "Toggle raw message" });
    expect(toggleButton).toHaveAttribute("aria-pressed", "false");
    expect(toggleButton.textContent).toBe("Raw");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector(".transcript-raw")).toBeNull();

    fireEvent.click(toggleButton);
    expect(toggleButton).toHaveAttribute("aria-pressed", "true");
    expect(toggleButton.textContent).toBe("Rendered");
    const rawBlock = container.querySelector("pre.transcript-raw");
    expect(rawBlock?.textContent).toBe(content);
    expect(screen.queryByRole("list", { name: "Message attachments" })).toBeNull();

    fireEvent.click(toggleButton);
    expect(toggleButton).toHaveAttribute("aria-pressed", "false");
    expect(toggleButton.textContent).toBe("Raw");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(screen.getByRole("list", { name: "Message attachments" })).toBeTruthy();
  });

  it("copies full message content via Copy message button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const content = 'Message with **markdown**\n\nAttached files:\n- "/tmp/a.txt"';
    render(<TranscriptMessageBody content={content} role="user" />);

    const copyButton = screen.getByRole("button", { name: "Copy message" });
    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(content);
    });
    expect(copyButton.textContent).toBe("Copied");
  });

  it("collapses long messages only when collapsible is true and not in raw mode", () => {
    const longBody = Array.from({ length: 18 }, (_, index) => `Line ${index + 1}`).join("\n");
    const content = `${longBody}\n\nAttached files:\n- "/tmp/long.txt"`;

    const { container, rerender } = render(
      <TranscriptMessageBody content={content} role="assistant" collapsible />,
    );

    const collapsibleEl = container.querySelector(".transcript-collapsible");
    expect(collapsibleEl).toHaveClass("transcript-collapsible-clamped");
    // Attachment chips remain visible while collapsed.
    expect(screen.getByRole("list", { name: "Message attachments" })).toBeTruthy();

    const expandButton = screen.getByRole("button", { name: "Show more" });
    expect(expandButton).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(expandButton);
    expect(container.querySelector(".transcript-collapsible")).not.toHaveClass(
      "transcript-collapsible-clamped",
    );
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");

    // Switching to Raw mode bypasses collapse controls.
    fireEvent.click(screen.getByRole("button", { name: "Toggle raw message" }));
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Toggle raw message" }));

    // When collapsible is false, no expand/collapse button renders.
    rerender(<TranscriptMessageBody content={content} role="assistant" collapsible={false} />);
    expect(screen.queryByRole("button", { name: /Show (more|less)/ })).toBeNull();
    expect(container.querySelector(".transcript-collapsible-clamped")).toBeNull();
  });
});
