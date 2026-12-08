"use client";

import { SERVICE_DESK_MAX_FILES } from "@knotworking/core";
import { useId, useRef } from "react";

export function ReplyFiles({
  files,
  onChange,
  disabled,
}: {
  files: File[];
  onChange: (files: File[]) => void;
  disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const limitId = useId();
  const overLimit = files.length > SERVICE_DESK_MAX_FILES;

  return (
    <div className="grid gap-1">
      <label className="grid gap-1 text-sm">
        Attach files
        <input
          ref={input}
          type="file"
          multiple
          disabled={disabled}
          aria-invalid={overLimit}
          aria-describedby={overLimit ? limitId : undefined}
          onChange={(event) => onChange(Array.from(event.target.files ?? []))}
          className="max-w-full text-sm"
        />
      </label>
      {overLimit && (
        <p id={limitId} role="alert" className="text-sm text-destructive">
          Choose up to {SERVICE_DESK_MAX_FILES} files.
        </p>
      )}
      {!!files.length && (
        <button
          className="justify-self-start text-sm underline"
          type="button"
          disabled={disabled}
          onClick={() => {
            if (input.current) input.current.value = "";
            onChange([]);
          }}
        >
          Clear files
        </button>
      )}
    </div>
  );
}

export function replyFormData(reply: object, files: File[]) {
  const form = new FormData();
  form.set("reply", JSON.stringify(reply));
  for (const file of files) form.append("file", file);
  return form;
}
