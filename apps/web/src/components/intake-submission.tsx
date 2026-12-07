"use client";

import { newId, type IntakeSubmitInput } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, browserApi, errorMessage, unwrap } from "@/lib/auth-client";

export const intakeControl = "min-h-9 rounded-md border border-input bg-background px-3 py-1.5 text-sm";

type Question = {
  target: string;
  label: string;
  required: boolean;
  type: string;
  options: { id: string; label: string }[];
};
type Form = { name: string; revision: string; fields: Question[]; challenge?: string };

export function IntakeSubmission({
  slug,
  formId,
  publicForm = false,
}: {
  slug: string;
  formId: string;
  publicForm?: boolean;
}) {
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [received, setReceived] = useState(false);
  const busyRef = useRef(false);
  const pendingKey = useRef<string | null>(null);
  const storageKey = `knotworking:intake:${publicForm ? "public" : "member"}:${slug}:${formId}`;
  useEffect(() => {
    const params = { slug, formId };
    const controller = new AbortController();
    const options = { init: { signal: controller.signal } };
    const api = browserApi().v1;
    void (
      publicForm
        ? unwrap(api.public.intake[":slug"][":formId"].$get({ param: params }, options))
        : unwrap(api.workspaces[":slug"].intake.forms[":formId"].$get({ param: params }, options))
    )
      .then((data) => {
        if (!controller.signal.aborted) setForm(data);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(err));
      });
    return () => controller.abort();
  }, [slug, formId, publicForm]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!form || busyRef.current) return;
    const data = new FormData(event.currentTarget);
    const answers: IntakeSubmitInput["answers"] = {};
    for (const field of form.fields) {
      const value = String(data.get(field.target) ?? "");
      if (field.type === "checkbox") {
        if (value) answers[field.target] = value === "yes";
      } else if (field.type === "multi_select") answers[field.target] = data.getAll(field.target).map(String);
      else if (value) answers[field.target] = field.type === "number" ? Number(value) : value;
    }
    // Keep only the key across reloads. A dropped response must not turn the retry into a new request.
    if (!pendingKey.current) {
      try {
        pendingKey.current = sessionStorage.getItem(storageKey);
      } catch {
        // Storage may be disabled. Retain the key in the current form in that case.
      }
      pendingKey.current ??= newId();
      try {
        sessionStorage.setItem(storageKey, pendingKey.current);
      } catch {
        // The mounted form can still retry.
      }
    }
    const json = { key: pendingKey.current, revision: form.revision, answers };
    const param = { slug, formId };
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const api = browserApi().v1;
      if (publicForm && form.challenge) {
        await unwrap(
          api.public.intake[":slug"][":formId"].$post({
            param,
            json: { ...json, challenge: form.challenge, website: String(data.get("website") ?? "") },
          }),
        );
      } else {
        await unwrap(api.workspaces[":slug"].intake.forms[":formId"].submit.$post({ param, json }));
      }
      pendingKey.current = null;
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        // Receipt was confirmed even when storage is unavailable.
      }
      setReceived(true);
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === "form_changed"
          ? "The form changed. Reload it before submitting."
          : err instanceof ApiError && err.code === "delivery_conflict"
            ? "This request was already received with different answers."
            : errorMessage(err),
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  if (received) return <p role="status">Your request was received.</p>;
  if (!form) return <p role={error ? "alert" : "status"}>{error || "Loading form…"}</p>;
  return (
    <form className="grid max-w-xl gap-4 rounded-lg border bg-card p-5" onSubmit={submit}>
      <h2 className="font-semibold">{form.name}</h2>
      {form.fields.map((field) => (
        <IntakeQuestionInput key={field.target} field={field} />
      ))}
      {publicForm && (
        <label className="absolute left-[-9999px]" aria-hidden>
          Leave this empty
          <input name="website" tabIndex={-1} autoComplete="off" />
        </label>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button className="justify-self-start" type="submit" disabled={busy}>
        {busy ? "Submitting…" : "Submit request"}
      </Button>
    </form>
  );
}

export function IntakeQuestionInput({ field }: { field: Question }) {
  const props = { name: field.target, required: field.required, className: intakeControl };
  return (
    <label className="grid gap-1.5 text-sm font-medium">
      {field.label}
      {field.required && <span className="sr-only"> (required)</span>}
      {field.target === "description" ? (
        <textarea {...props} rows={5} maxLength={10000} />
      ) : field.target === "priority" ? (
        <select {...props}>
          <option value="">Choose priority</option>
          {["None", "Urgent", "High", "Medium", "Low"].map((label, value) => (
            <option key={label} value={value}>
              {label}
            </option>
          ))}
        </select>
      ) : field.type === "single_select" || field.type === "multi_select" ? (
        <select {...props} multiple={field.type === "multi_select"}>
          {field.type === "single_select" && <option value="">Choose…</option>}
          {field.options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      ) : field.type === "checkbox" ? (
        <select {...props} defaultValue="">
          <option value="">Choose…</option>
          <option value="yes">Yes</option>
          <option value="no">No</option>
        </select>
      ) : field.target === "requesterEmail" ? (
        <input {...props} type="email" maxLength={254} autoComplete="email" />
      ) : field.target === "requesterName" ? (
        <input {...props} type="text" maxLength={200} autoComplete="name" />
      ) : (
        <input
          {...props}
          type={["date", "url", "number"].includes(field.type) ? field.type : "text"}
          step={field.target === "estimateMinutes" ? 1 : "any"}
          maxLength={field.target === "title" ? 512 : field.type === "url" ? 2048 : 10000}
        />
      )}
    </label>
  );
}
