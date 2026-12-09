"use client";

import {
  checkItemResultLabels,
  checkItemResults,
  FIELD_SIGNATURE_MAX_LENGTH,
  fieldJobChecklistSchema,
  fieldJobPartSchema,
  fieldJobSignOffSchema,
  fieldJobTimeSchema,
  type CheckItemResult,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Field, FieldGroup, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import { useEffect, useRef, useState, type FormEvent, type PointerEvent } from "react";
import { toast } from "sonner";
import type { FieldJobDetail } from "@/lib/api";
import { unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { SalesPicker } from "../sales/sales-picker";
import { fieldApi, FormDialog, firstIssue, selectClass, useSubmit } from "./field-ui";

type Job = FieldJobDetail;
const open = (job: Job) => job.status !== "signed_off" && job.status !== "cancelled";
const useCanWork = () => {
  const { can, viewer } = useWorkspace();
  return viewer.role !== "guest" && can("field_service", "write");
};

/** The technician's notes on the work done. Saved explicitly, like other record notes. */
export function WorkNotes({ job }: { job: Job }) {
  const { slug } = useWorkspace();
  const canWork = useCanWork() && open(job);
  const [notes, setNotes] = useState(job.workNotes);
  const { pending, run } = useSubmit();
  useEffect(() => setNotes(job.workNotes), [job.workNotes]);
  if (!canWork) {
    return job.workNotes ? (
      <p className="text-sm whitespace-pre-wrap">{job.workNotes}</p>
    ) : (
      <p className="text-sm text-muted-foreground">No work notes.</p>
    );
  }
  return (
    <div className="space-y-2">
      <Textarea
        aria-label="Work notes"
        value={notes}
        onChange={(e) => setNotes(e.target.value)}
        rows={5}
        placeholder="What was found and done"
      />
      <div className="flex justify-end">
        <Button
          size="sm"
          variant="outline"
          disabled={pending || notes === job.workNotes}
          onClick={() =>
            run(
              () =>
                unwrap(
                  fieldApi().jobs[":id"].$patch({
                    param: { slug, id: job.id },
                    json: { expectedRevision: job.revision, workNotes: notes },
                  }),
                ),
              "Notes saved",
            )
          }
        >
          Save notes
        </Button>
      </div>
    </div>
  );
}

/** Parts used on the job: a catalogue item (with Items) or a described part. */
export function PartsPanel({ job }: { job: Job }) {
  const { slug, can } = useWorkspace();
  const canWork = useCanWork() && open(job);
  const canItems = can("items", "read");
  const [item, setItem] = useState<{ id: string; label: string; unit: string }>({
    id: "",
    label: "",
    unit: "",
  });
  const [adding, setAdding] = useState(false);
  const { pending, run } = useSubmit();
  const parts = job.parts.filter((p) => !p.removedAt);

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formEl = event.currentTarget;
    const form = new FormData(formEl);
    const parsed = fieldJobPartSchema.safeParse({
      expectedRevision: job.revision,
      itemId: item.id || null,
      description: String(form.get("description") ?? "").trim() || null,
      quantity: Number(form.get("quantity")),
      unit: String(form.get("unit") ?? "").trim() || item.unit,
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the part"));
    await run(
      () => unwrap(fieldApi().jobs[":id"].parts.$post({ param: { slug, id: job.id }, json: parsed.data })),
      "Part added",
      () => {
        formEl.reset();
        setItem({ id: "", label: "", unit: "" });
        setAdding(false);
      },
    );
  }

  return (
    <div className="space-y-3">
      {parts.length ? (
        <ul className="divide-y rounded-md border text-sm">
          {parts.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-3 p-3">
              <span className="min-w-0">
                <span className="block break-words">
                  {p.itemCode && <span className="text-muted-foreground">{p.itemCode} </span>}
                  {p.description}
                </span>
              </span>
              <span className="flex items-center gap-3">
                <span className="tabular-nums">
                  {Number(p.quantity)} {p.unit}
                </span>
                {canWork && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() =>
                      run(
                        () =>
                          unwrap(
                            fieldApi().jobs[":id"].parts[":partId"].$delete({
                              param: { slug, id: job.id, partId: p.id },
                            }),
                          ),
                        "Part removed",
                      )
                    }
                  >
                    Remove
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No parts recorded.</p>
      )}
      {canWork &&
        (adding ? (
          <form onSubmit={add} className="space-y-3 rounded-md border p-3">
            {canItems && (
              <Field>
                <FieldLabel>Item</FieldLabel>
                <SalesPicker
                  slug={slug}
                  kind="items"
                  value={item.id}
                  label={item.label}
                  onChange={(id, label, row) => setItem({ id, label, unit: row?.unit ?? "" })}
                />
              </Field>
            )}
            <Input
              name="description"
              placeholder={item.id ? "Description (optional)" : "What part"}
              maxLength={200}
            />
            <div className="flex gap-2">
              <Input
                name="quantity"
                type="number"
                min="0"
                step="any"
                required
                defaultValue="1"
                aria-label="Quantity"
                className="w-28"
              />
              <Input name="unit" placeholder={item.unit || "Unit"} maxLength={24} className="w-28" />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={pending}>
                Add part
              </Button>
            </div>
          </form>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setAdding(true)}>
            Add part
          </Button>
        ))}
    </div>
  );
}

/** The job type's checklist: results recorded on site (with Checklists). */
export function ChecklistPanel({ job }: { job: Job }) {
  const { slug, can, idx } = useWorkspace();
  const checklist = job.checklist;
  const canRecord = useCanWork() && can("checklists", "write") && job.status === "on_site";
  const [results, setResults] = useState<Record<string, { result: CheckItemResult | ""; note: string }>>({});
  const { pending, run } = useSubmit();
  if (!checklist) return null;
  if (checklist.checkId) {
    return (
      <div className="space-y-2 text-sm">
        <p className="text-muted-foreground">
          {checklist.name}: recorded
          {checklist.performedBy ? ` by ${idx.users.get(checklist.performedBy)?.name ?? "someone"}` : ""}
          {checklist.outcome ? ` (${checklist.outcome})` : ""}
        </p>
        <ul className="divide-y rounded-md border">
          {checklist.items.map((i, n) => (
            <li key={i.itemId ?? n} className="flex items-start justify-between gap-3 p-3">
              <span>
                {i.prompt}
                {i.note && <span className="block text-muted-foreground">{i.note}</span>}
              </span>
              <span className={i.result === "fail" ? "text-destructive" : ""}>
                {i.result ? checkItemResultLabels[i.result as CheckItemResult] : ""}
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  // Template items (not yet recorded) always have their id.
  const items = checklist.items.flatMap((i) => (i.itemId ? [{ ...i, itemId: i.itemId }] : []));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const note = String(new FormData(event.currentTarget).get("note") ?? "").trim();
    const parsed = fieldJobChecklistSchema.safeParse({
      expectedRevision: job.revision,
      results: items.map((i) => ({
        itemId: i.itemId,
        result: results[i.itemId]?.result || undefined,
        note: results[i.itemId]?.note.trim() || undefined,
      })),
      ...(note ? { note } : {}),
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Answer every item"));
    await run(
      () =>
        unwrap(fieldApi().jobs[":id"].checklist.$post({ param: { slug, id: job.id }, json: parsed.data })),
      "Checklist recorded",
    );
  }

  return (
    <form onSubmit={submit} className="space-y-3 text-sm">
      <p className="text-muted-foreground">
        {checklist.name}
        {!canRecord && " (recorded on site, by the technician)"}
      </p>
      <ul className="divide-y rounded-md border">
        {items.map((i) => (
          <li key={i.itemId} className="space-y-2 p-3">
            <p>{i.prompt}</p>
            {"guidance" in i && i.guidance && <p className="text-muted-foreground">{i.guidance}</p>}
            {canRecord && (
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label={`Result for ${i.prompt}`}
                  className={selectClass}
                  value={results[i.itemId]?.result ?? ""}
                  onChange={(e) =>
                    setResults((r) => ({
                      ...r,
                      [i.itemId]: {
                        note: r[i.itemId]?.note ?? "",
                        result: e.target.value as CheckItemResult,
                      },
                    }))
                  }
                >
                  <option value="">Result</option>
                  {checkItemResults.map((r) => (
                    <option key={r} value={r}>
                      {checkItemResultLabels[r]}
                    </option>
                  ))}
                </select>
                <Input
                  aria-label={`Note for ${i.prompt}`}
                  placeholder={results[i.itemId]?.result === "fail" ? "What was found and done" : "Note"}
                  className="min-w-48 flex-1"
                  value={results[i.itemId]?.note ?? ""}
                  onChange={(e) =>
                    setResults((r) => ({
                      ...r,
                      [i.itemId]: { result: r[i.itemId]?.result ?? "", note: e.target.value },
                    }))
                  }
                />
              </div>
            )}
          </li>
        ))}
      </ul>
      {canRecord && (
        <>
          <Textarea name="note" rows={2} placeholder="Overall note (optional)" maxLength={2000} />
          <div className="flex justify-end">
            <Button type="submit" disabled={pending}>
              Record checklist
            </Button>
          </div>
        </>
      )}
    </form>
  );
}

/** Technician time on the job (with Time), logged against the job's task. */
export function TimePanel({ job }: { job: Job }) {
  const { slug, can, idx, viewer } = useWorkspace();
  const canLog = viewer.role !== "guest" && can("time", "write") && can("field_service", "write");
  const [dialog, setDialog] = useState(false);
  const { pending, run } = useSubmit();
  const needsTeam = !job.taskId;
  const teams = [...idx.teams.values()];
  if (!job.time && !canLog) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const hours = Number(form.get("hours") || 0);
    const minutes = Number(form.get("minutes") || 0);
    const parsed = fieldJobTimeSchema.safeParse({
      minutes: Math.round(hours * 60 + minutes),
      entryDate: String(form.get("entryDate") ?? "") || undefined,
      note: String(form.get("note") ?? "").trim() || undefined,
      ...(needsTeam ? { teamId: String(form.get("teamId") ?? "") || undefined } : {}),
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the time"));
    if (needsTeam && !parsed.data.teamId) return void toast.error("Choose the team the job's task goes in");
    await run(
      () => unwrap(fieldApi().jobs[":id"].time.$post({ param: { slug, id: job.id }, json: parsed.data })),
      "Time logged",
      () => setDialog(false),
    );
  }

  const fmt = (m: number) => `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  return (
    <div className="space-y-2 text-sm">
      {job.time && job.time.totalMinutes > 0 ? (
        <ul className="space-y-1">
          {job.time.byUser.map((u) => (
            <li key={u.userId ?? "unknown"} className="flex justify-between">
              <span>{(u.userId && idx.users.get(u.userId)?.name) || "Someone"}</span>
              <span className="tabular-nums">{fmt(u.minutes)}</span>
            </li>
          ))}
          <li className="flex justify-between border-t pt-1 font-medium">
            <span>Total</span>
            <span className="tabular-nums">{fmt(job.time.totalMinutes)}</span>
          </li>
        </ul>
      ) : (
        <p className="text-muted-foreground">No time logged.</p>
      )}
      {canLog && open(job) && (
        <>
          <Button size="sm" variant="outline" onClick={() => setDialog(true)}>
            Log time
          </Button>
          <FormDialog
            open={dialog}
            onClose={() => setDialog(false)}
            title="Log time on this job"
            description={
              needsTeam
                ? "The first time logged creates a task for the job in the team you choose."
                : "Logged on the job's task, as your time."
            }
          >
            <form onSubmit={submit} className="space-y-4">
              <FieldGroup>
                <div className="flex gap-2">
                  <Field>
                    <FieldLabel htmlFor="time-hours">Hours</FieldLabel>
                    <Input id="time-hours" name="hours" type="number" min="0" max="24" defaultValue="1" />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="time-minutes">Minutes</FieldLabel>
                    <Input id="time-minutes" name="minutes" type="number" min="0" max="59" defaultValue="0" />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="time-date">Day</FieldLabel>
                    <Input id="time-date" name="entryDate" type="date" />
                  </Field>
                </div>
                {needsTeam && (
                  <Field>
                    <FieldLabel htmlFor="time-team">Team</FieldLabel>
                    <select id="time-team" name="teamId" className={selectClass} required>
                      {teams.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                )}
                <Field>
                  <FieldLabel htmlFor="time-note">Note</FieldLabel>
                  <Input id="time-note" name="note" maxLength={2000} />
                </Field>
              </FieldGroup>
              <div className="flex justify-end">
                <Button type="submit" disabled={pending}>
                  Log time
                </Button>
              </div>
            </form>
          </FormDialog>
        </>
      )}
    </div>
  );
}

/**
 * A drawing pad for the customer's signature: pointer input (finger, stylus or mouse) on a canvas,
 * exported as a PNG data URL. White background so the image prints.
 */
function SignaturePad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const [empty, setEmpty] = useState(true);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    el.width = el.clientWidth * ratio;
    el.height = el.clientHeight * ratio;
    const ctx = el.getContext("2d")!;
    ctx.scale(ratio, ratio);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, el.width, el.height);
    ctx.lineWidth = 2.2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = "#111";
  }, []);

  const point = (e: PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  function down(e: PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    drawing.current = true;
    const ctx = e.currentTarget.getContext("2d")!;
    const { x, y } = point(e);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + 0.1, y + 0.1);
    ctx.stroke();
  }
  function move(e: PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    const ctx = e.currentTarget.getContext("2d")!;
    const { x, y } = point(e);
    ctx.lineTo(x, y);
    ctx.stroke();
  }
  function up() {
    if (!drawing.current) return;
    drawing.current = false;
    setEmpty(false);
    const url = canvas.current!.toDataURL("image/png");
    onChange(url.length <= FIELD_SIGNATURE_MAX_LENGTH ? url : null);
    if (url.length > FIELD_SIGNATURE_MAX_LENGTH)
      toast.error("That signature is too detailed. Clear it and sign again");
  }
  function clear() {
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, el.width, el.height);
    ctx.restore();
    setEmpty(true);
    onChange(null);
  }

  return (
    <div className="space-y-2">
      <canvas
        ref={canvas}
        aria-label="Signature pad: sign with a finger, stylus or mouse"
        className="h-44 w-full touch-none rounded-md border bg-white"
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onPointerLeave={up}
      />
      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>{empty ? "Sign above" : "Signed"}</span>
        <Button type="button" size="sm" variant="ghost" onClick={clear}>
          Clear
        </Button>
      </div>
    </div>
  );
}

/**
 * The customer's sign-off: their typed name and drawn signature, on the technician's device. Once
 * signed off the job can't be changed.
 */
export function SignOffButton({ job }: { job: Job }) {
  const { slug } = useWorkspace();
  const canWork = useCanWork();
  const [dialog, setDialog] = useState(false);
  const [signature, setSignature] = useState<string | null>(null);
  const { pending, run } = useSubmit();
  if (!canWork || job.status !== "completed") return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!signature) return void toast.error("Ask the customer to sign");
    const parsed = fieldJobSignOffSchema.safeParse({
      expectedRevision: job.revision,
      signedName: String(new FormData(event.currentTarget).get("signedName") ?? "").trim(),
      signature,
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the sign-off"));
    await run(
      () =>
        unwrap(fieldApi().jobs[":id"]["sign-off"].$post({ param: { slug, id: job.id }, json: parsed.data })),
      "Signed off",
      () => setDialog(false),
    );
  }

  return (
    <>
      <Button onClick={() => setDialog(true)}>Customer sign-off</Button>
      <FormDialog
        open={dialog}
        onClose={() => setDialog(false)}
        title="Customer sign-off"
        description="The customer confirms the work was done. After this the job can't be changed."
      >
        <form onSubmit={submit} className="space-y-4">
          <Field>
            <FieldLabel htmlFor="signed-name">Customer&rsquo;s name</FieldLabel>
            <Input id="signed-name" name="signedName" required maxLength={200} autoComplete="off" />
          </Field>
          <SignaturePad onChange={setSignature} />
          <div className="flex justify-end">
            <Button type="submit" disabled={pending || !signature}>
              Sign off
            </Button>
          </div>
        </form>
      </FormDialog>
    </>
  );
}
