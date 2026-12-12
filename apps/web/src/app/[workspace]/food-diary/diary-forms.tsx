"use client";

import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import type { getKitchenChecks, getKitchenDay } from "@/lib/api";
import { browserApi, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

export function DiaryForms({
  slug,
  data,
  checks,
}: {
  slug: string;
  data: Awaited<ReturnType<typeof getKitchenDay>>;
  checks: Awaited<ReturnType<typeof getKitchenChecks>>["checks"];
}) {
  const { can, canInFacility } = useWorkspace();
  const router = useRouter();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const day = data.day;
  const param = { slug, day };
  const api = () => browserApi().v1.workspaces[":slug"]["food-diary"][":day"];
  async function submit(event: FormEvent<HTMLFormElement>, save: (form: FormData) => Promise<unknown>) {
    event.preventDefault();
    const form = event.currentTarget;
    setSaving(true);
    setError("");
    try {
      await save(new FormData(form));
      form.reset();
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to save");
    } finally {
      setSaving(false);
    }
  }
  // One diary per outlet per day: writing needs write access at this outlet too.
  if (!can("food_diary", "write") || !canInFacility("food_diary", "write", data.facilityId)) return null;
  const slots = [
    ["openingId", "Opening check", data.snapshot.opening],
    ["closingId", "Closing check", data.snapshot.closing],
  ] as const;
  return (
    <div className="space-y-4">
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <form
        className="space-y-3 rounded-md border p-4"
        onSubmit={(e) =>
          submit(e, (fd) =>
            unwrap(
              api().checks.$put({
                param,
                json: {
                  facilityId: data.facilityId,
                  evidence: data.evidence,
                  openingId: String(fd.get("openingId")) || null,
                  closingId: String(fd.get("closingId")) || null,
                },
              }),
            ),
          )
        }
      >
        <h2 className="font-semibold">Link completed checks</h2>
        <p>
          Record opening and closing results in{" "}
          <Link className="underline" href={`/${slug}/checklists`}>
            Checklists
          </Link>
          , then select them here.
        </p>
        {slots.map(([name, label, current]) => (
          <label className="block space-x-2" key={name}>
            <span>{label}</span>
            <select
              className="max-w-full rounded border bg-background p-2"
              name={name}
              defaultValue={current?.id ?? ""}
            >
              <option value="">None selected</option>
              {current && !checks.some(({ id }) => id === current.id) && (
                <option value={current.id}>{current.templateName} (linked)</option>
              )}
              {checks.map((check) => (
                <option key={check.id} value={check.id}>
                  {check.templateName} · {check.performedAt} · {check.outcome}
                </option>
              ))}
            </select>
          </label>
        ))}
        <Button type="submit" disabled={saving}>
          Save checks
        </Button>
      </form>
      <form
        className="space-y-3 rounded-md border p-4"
        onSubmit={(e) =>
          submit(e, (fd) => {
            const timestamp = String(fd.get("measuredAt") ?? "").trim();
            return unwrap(
              api().probes.$post({
                param,
                json: {
                  facilityId: data.facilityId,
                  subject: String(fd.get("subject")),
                  celsius: Number(fd.get("celsius")),
                  measuredAt: timestamp || undefined,
                  note: String(fd.get("note")).trim() || undefined,
                },
              }),
            );
          })
        }
      >
        <h2 className="font-semibold">Log a probe reading</h2>
        <label className="block">
          Food, batch or location
          <Input name="subject" required maxLength={160} />
        </label>
        <label className="block">
          Measured temperature (°C)
          <Input name="celsius" type="number" step="0.01" min={-273.15} max={1000} required />
        </label>
        <label className="block">
          Measured at (ISO time with offset, optional for a reading taken now)
          <Input name="measuredAt" placeholder="2026-11-29T16:30:00+00:00" />
        </label>
        <label className="block">
          Note
          <Input name="note" maxLength={2000} />
        </label>
        <Button type="submit" disabled={saving}>
          Record reading
        </Button>
      </form>
      {canInFacility("food_diary", "manage", data.facilityId) && data.ready && !data.reviewed && (
        <form
          className="space-y-3 rounded-md border p-4"
          onSubmit={(e) =>
            submit(e, (fd) =>
              unwrap(
                api().reviews.$post({
                  param,
                  json: {
                    facilityId: data.facilityId,
                    evidence: data.evidence,
                    note: String(fd.get("note")),
                  },
                }),
              ),
            )
          }
        >
          <h2 className="font-semibold">Review and sign off</h2>
          <label className="block">
            Review note and any outstanding actions
            <Input name="note" required maxLength={2000} />
          </label>
          <Button type="submit" disabled={saving}>
            Sign off reviewed evidence
          </Button>
        </form>
      )}
    </div>
  );
}
