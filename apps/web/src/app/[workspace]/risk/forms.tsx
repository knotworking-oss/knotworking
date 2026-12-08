"use client";

import { assessRisk, type RiskMatrix, type RiskRating } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { RiskScore } from "@/components/risk-register";
import { browserApi, errorMessage } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

export const control = "h-9 min-w-0 rounded-md border border-input bg-background px-2 text-sm";
export const textarea = "min-h-20 w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm";
export const riskApi = () => browserApi().v1.workspaces[":slug"].risk;
export const labelFor = (value: string) => value.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
export const valueOf = (data: FormData, name: string) => String(data.get(name) ?? "").trim();
export const ratingOf = (data: FormData, name: string) => ({
  likelihood: Number(data.get(`${name}Likelihood`)),
  impact: Number(data.get(`${name}Impact`)),
});

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-sm font-medium">
      {label}
      {children}
    </label>
  );
}

export function OwnerSelect({ current, required = true }: { current?: string | null; required?: boolean }) {
  const { idx } = useWorkspace();
  const users = [...idx.users.values()].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <select name="ownerId" className={control} defaultValue={current ?? ""} required={required}>
      <option value="">{required ? "Choose a member" : "All owners"}</option>
      {current && !idx.users.has(current) && <option value={current}>Former member</option>}
      {users.map((user) => (
        <option key={user.id} value={user.id}>
          {user.name}
        </option>
      ))}
    </select>
  );
}

export function RatingFields({
  name,
  label,
  matrix,
  initial,
}: {
  name: string;
  label: string;
  matrix: RiskMatrix;
  initial: RiskRating;
}) {
  const [rating, setRating] = useState(initial);
  return (
    <fieldset className="min-w-0 space-y-2 rounded-lg border p-3">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        {(["likelihood", "impact"] as const).map((axis) => (
          <Field key={axis} label={labelFor(axis)}>
            <select
              className={control}
              name={name + labelFor(axis)}
              value={rating[axis]}
              onChange={(e) => setRating({ ...rating, [axis]: Number(e.target.value) })}
            >
              {matrix[axis].map((text, i) => (
                <option value={i + 1} key={i}>
                  {i + 1} · {text}
                </option>
              ))}
            </select>
          </Field>
        ))}
      </div>
      <div aria-live="polite">
        <RiskScore assessment={assessRisk(matrix, rating)} />
      </div>
    </fieldset>
  );
}

export function WriteForm({
  children,
  submit,
  onSave,
  onCancel,
}: {
  children: ReactNode;
  submit: string;
  onSave: (data: FormData) => Promise<void>;
  onCancel?: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const input = new FormData(form);
    setBusy(true);
    setError(null);
    try {
      await onSave(input);
      form.reset();
      router.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={save}>
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        {children}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm">
            {busy ? "Saving…" : submit}
          </Button>
          {onCancel && (
            <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
              Cancel
            </Button>
          )}
        </div>
      </fieldset>
    </form>
  );
}
