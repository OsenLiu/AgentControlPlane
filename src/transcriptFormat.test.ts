import { describe, expect, it } from "vitest";
import {
  getAttachmentDisplayName,
  getTranscriptDisplayContent,
  isSafeExternalUrl,
  parseTranscriptAttachments,
  shouldCollapseTranscriptMessage,
  stripTaskCompletionProtocol,
} from "./transcriptFormat";

describe("transcriptFormat", () => {
  describe("stripTaskCompletionProtocol & getTranscriptDisplayContent", () => {
    it("strips fenced apt-status blocks case-insensitively for assistant messages", () => {
      const content = [
        "Implemented the feature.",
        "",
        "```APT-STATUS",
        '{"state":"complete","note":"Done","gatePassed":true}',
        "```",
      ].join("\n");

      expect(
        getTranscriptDisplayContent({
          role: "assistant",
          content,
          timestamp: "2026-11-12 10:00:00",
        }),
      ).toBe("Implemented the feature.");
    });

    it("strips task completion protocol suffix for user messages", () => {
      const content =
        'Ship the fix\n\n# Task completion protocol\nEnd your response with one fenced apt-status JSON block. Example...';

      expect(stripTaskCompletionProtocol(content)).toBe("Ship the fix");
      expect(
        getTranscriptDisplayContent({
          role: "user",
          content,
          timestamp: "2026-11-12 10:00:00",
        }),
      ).toBe("Ship the fix");
    });

    it("preserves activity content without stripping apt-status blocks", () => {
      const content = "Ran command ```apt-status\n{}\n```";
      expect(
        getTranscriptDisplayContent({
          role: "activity",
          content,
          timestamp: "2026-11-12 10:00:00",
        }),
      ).toBe(content);
    });
  });

  describe("parseTranscriptAttachments", () => {
    it("returns untouched content when no attachment suffix exists", () => {
      const content = "Please review this pull request.";
      expect(parseTranscriptAttachments(content)).toEqual({
        body: content,
        attachments: [],
      });
    });

    it("parses POSIX, spaces, Unicode, and Windows JSON-quoted paths", () => {
      const content = [
        "Review these specs.",
        "",
        "Attached files:",
        '- "/tmp/notes file.txt"',
        '- "/Users/demo/素材/規格.md"',
        '- "C:\\\\Users\\\\demo\\\\file.txt"',
      ].join("\n");

      expect(parseTranscriptAttachments(content)).toEqual({
        body: "Review these specs.",
        attachments: [
          "/tmp/notes file.txt",
          "/Users/demo/素材/規格.md",
          "C:\\Users\\demo\\file.txt",
        ],
      });
    });

    it("handles CRLF line endings cleanly", () => {
      const content = 'Check this file\r\n\r\nAttached files:\r\n- "/tmp/spec.md"';
      expect(parseTranscriptAttachments(content)).toEqual({
        body: "Check this file",
        attachments: ["/tmp/spec.md"],
      });
    });

    it("extracts only the trailing valid attachment block when body also mentions Attached files", () => {
      const content = 'Example:\n\nAttached files:\n- example\n\nAttached files:\n- "/tmp/real.md"';
      expect(parseTranscriptAttachments(content)).toEqual({
        body: "Example:\n\nAttached files:\n- example",
        attachments: ["/tmp/real.md"],
      });
    });

    it("preserves text intact when Attached files block is not valid JSON-quoted bullets", () => {
      const content = "Summary:\n\nAttached files:\n- not quoted\n- also plain";
      expect(parseTranscriptAttachments(content)).toEqual({
        body: content,
        attachments: [],
      });
    });

    it("preserves text intact when any trailing bullet line is malformed", () => {
      const content = 'Summary:\n\nAttached files:\n- "/tmp/valid.txt"\n- not quoted';
      expect(parseTranscriptAttachments(content)).toEqual({
        body: content,
        attachments: [],
      });
    });

    it("preserves text intact when a quoted attachment path is empty", () => {
      const content = 'Summary:\n\nAttached files:\n- ""';
      expect(parseTranscriptAttachments(content)).toEqual({
        body: content,
        attachments: [],
      });
    });
  });

  describe("getAttachmentDisplayName", () => {
    it("extracts basename for POSIX, Windows, and bare filenames", () => {
      expect(getAttachmentDisplayName("/tmp/notes file.txt")).toBe("notes file.txt");
      expect(getAttachmentDisplayName("C:\\work\\spec.md")).toBe("spec.md");
      expect(getAttachmentDisplayName("README.md")).toBe("README.md");
      expect(getAttachmentDisplayName("/tmp/folder/")).toBe("folder");
    });
  });

  describe("isSafeExternalUrl", () => {
    it("allows http, https, and mailto URLs", () => {
      expect(isSafeExternalUrl("https://example.com/docs?q=1#top")).toBe(true);
      expect(isSafeExternalUrl("http://localhost:3000")).toBe(true);
      expect(isSafeExternalUrl("mailto:dev@example.com")).toBe(true);
    });

    it("rejects javascript, data, file, relative, malformed, and empty URLs", () => {
      expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
      expect(isSafeExternalUrl("JAVASCRIPT:alert(1)")).toBe(false);
      expect(isSafeExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
      expect(isSafeExternalUrl("file:///etc/passwd")).toBe(false);
      expect(isSafeExternalUrl("/relative/path")).toBe(false);
      expect(isSafeExternalUrl("not a url")).toBe(false);
      expect(isSafeExternalUrl("")).toBe(false);
      expect(isSafeExternalUrl(undefined)).toBe(false);
    });
  });

  describe("shouldCollapseTranscriptMessage", () => {
    it("returns false for short messages", () => {
      expect(shouldCollapseTranscriptMessage("Short message")).toBe(false);
      expect(shouldCollapseTranscriptMessage(Array(14).fill("line").join("\n"))).toBe(false);
      expect(shouldCollapseTranscriptMessage("a".repeat(900))).toBe(false);
    });

    it("returns true when line count exceeds 14 or length exceeds 900", () => {
      expect(shouldCollapseTranscriptMessage(Array(15).fill("line").join("\n"))).toBe(true);
      expect(shouldCollapseTranscriptMessage("a".repeat(901))).toBe(true);
    });
  });
});
