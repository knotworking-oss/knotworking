import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { ReplyFiles, replyFormData } from "./service-desk-files";

function Composer() {
  const [files, setFiles] = useState<File[]>([]);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const data = replyFormData({ body: "", website: "" }, files);
        event.currentTarget.dataset.reply = String(data.get("reply"));
        event.currentTarget.dataset.files = data
          .getAll("file")
          .map((file) => (file as File).name)
          .join(", ");
      }}
      aria-label="Reply"
    >
      <ReplyFiles files={files} onChange={setFiles} disabled={false} />
      <button type="submit">Send</button>
    </form>
  );
}

describe("service desk reply files", () => {
  it("sends repeated file parts with a JSON reply and lets the requester clear their selection", () => {
    render(<Composer />);
    const input = screen.getByLabelText("Attach files");
    fireEvent.change(input, {
      target: { files: [new File(["log"], "error.txt"), new File(["notes"], "notes.txt")] },
    });
    const form = screen.getByRole("form", { name: "Reply" });
    fireEvent.submit(form);
    expect(form.dataset.reply).toBe('{"body":"","website":""}');
    expect(form.dataset.files).toBe("error.txt, notes.txt");
    fireEvent.click(screen.getByRole("button", { name: "Clear files" }));
    fireEvent.submit(form);
    expect(form.dataset.files).toBe("");
  });

  it("shows the limit for an oversized selection", () => {
    render(<Composer />);
    fireEvent.change(screen.getByLabelText("Attach files"), {
      target: { files: Array.from({ length: 6 }, (_, i) => new File(["file"], `file-${i}.txt`)) },
    });
    expect(screen.getByRole("alert").textContent).toContain("Choose up to 5 files");
  });
});
