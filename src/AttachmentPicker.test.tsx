import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { open } from "@tauri-apps/plugin-dialog";
import { AttachmentPicker } from "./AttachmentPicker";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

const openMock = vi.mocked(open);

describe("AttachmentPicker", () => {
  beforeEach(() => {
    openMock.mockReset();
  });

  it("adds selected paths without duplicating existing paths", async () => {
    const onChange = vi.fn();
    openMock.mockResolvedValue(["/tmp/素材 file.txt", "/tmp/existing.txt"]);

    render(<AttachmentPicker paths={["/tmp/existing.txt"]} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));

    await waitFor(() => expect(onChange).toHaveBeenCalledWith([
      "/tmp/existing.txt",
      "/tmp/素材 file.txt",
    ]));
    expect(openMock).toHaveBeenCalledWith({ multiple: true });
  });

  it("leaves the selection unchanged when the picker is cancelled", async () => {
    const onChange = vi.fn();
    openMock.mockResolvedValue(null);

    render(<AttachmentPicker paths={["/tmp/existing.txt"]} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Attach files" }));

    await waitFor(() => expect(openMock).toHaveBeenCalled());
    expect(onChange).not.toHaveBeenCalled();
  });

  it("removes a selected path from its chip", () => {
    const onChange = vi.fn();
    render(<AttachmentPicker paths={["/tmp/first.txt", "/tmp/second.txt"]} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Remove attachment /tmp/first.txt" }));

    expect(onChange).toHaveBeenCalledWith(["/tmp/second.txt"]);
  });
});
