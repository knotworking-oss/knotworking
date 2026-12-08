"use client";

import {
  fieldInstant,
  fieldJobCancelSchema,
  fieldJobCreateSchema,
  fieldJobPriorities,
  fieldJobPriorityLabels,
  fieldJobScheduleSchema,
  fieldJobUpdateSchema,
  fieldWallClock,
  newId,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Field, FieldGroup, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import type { FieldJobDetail, FieldJobType } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { SalesPicker } from "../sales/sales-picker";
import { fieldApi, FormDialog, firstIssue, selectClass, useSubmit } from "./field-ui";

export type Option = { id: string; label: string };
type Site = { id: string; code: string; name: string; address: string; status: string };

const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();
const orNull = (value: string) => (value === "" ? null : value);

/** The customer's delivery sites, loaded when a customer is chosen. */
function useSites(slug: string, customerId: string) {
  const [sites, setSites] = useState<Site[]>([]);
  useEffect(() => {
    let live = true;
    if (!customerId) {
      setSites([]);
      return;
    }
    unwrap(
      browserApi().v1.workspaces[":slug"].customers[":id"].sites.$get({ param: { slug, id: customerId } }),
    )
      .then((r) => live && setSites(r.sites.filter((s) => s.status === "active")))
      .catch(() => live && setSites([]));
    return () => {
      live = false;
    };
  }, [slug, customerId]);
  return sites;
}

/**
 * A new job, or the editable details of an open one. The site, address and contact are copied from
 * the chosen delivery site (or the customer's own address) unless typed here.
 */
export function JobForm({
  job,
  types,
  assets,
  contracts,
  ticket,
  onDone,
}: {
  job?: FieldJobDetail;
  types: FieldJobType[];
  /** Assets the job can name (null without Assets). */
  assets: Option[] | null;
  /** Contracts the job can name (null without Contracts). */
  contracts: Option[] | null;
  /** The service desk ticket the job is raised from. */
  ticket?: { taskId: string; label: string; customerId: string | null } | null;
  onDone?: () => void;
}) {
  const { slug } = useWorkspace();
  const { pending, run, router } = useSubmit();
  const [commandId] = useState(newId);
  const [customer, setCustomer] = useState({
    id: job?.customerId ?? ticket?.customerId ?? "",
    label: job?.customer?.name ?? "",
  });
  const [siteId, setSiteId] = useState(job?.siteId ?? "");
  const [chosenAssets, setChosenAssets] = useState<string[]>(job?.assetIds ?? []);
  const sites = useSites(slug, customer.id);
  const activeTypes = types.filter((t) => t.status === "active" || t.id === job?.typeId);
  const siteChanged = (job?.siteId ?? "") !== siteId;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const typed = {
      siteName: orNull(text(form, "siteName")),
      siteAddress: orNull(text(form, "siteAddress")),
      contactName: orNull(text(form, "contactName")),
      contactPhone: orNull(text(form, "contactPhone")),
      contactEmail: orNull(text(form, "contactEmail")),
    };
    const fields = {
      typeId: text(form, "typeId"),
      title: text(form, "title"),
      description: text(form, "description"),
      priority: text(form, "priority"),
      dueOn: orNull(text(form, "dueOn")),
      ...(assets ? { assetIds: chosenAssets } : {}),
      ...(contracts ? { contractId: orNull(text(form, "contractId")) } : {}),
    };
    if (job) {
      // A new site brings its own address and contact; otherwise what's typed is the snapshot.
      const site = siteChanged
        ? {
            siteId: orNull(siteId),
            ...Object.fromEntries(Object.entries(typed).filter(([, v]) => v !== null)),
          }
        : typed;
      const parsed = fieldJobUpdateSchema.safeParse({
        ...fields,
        ...site,
        expectedRevision: job.revision,
      });
      if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the job"));
      await run(
        () => unwrap(fieldApi().jobs[":id"].$patch({ param: { slug, id: job.id }, json: parsed.data })),
        "Job saved",
        onDone,
      );
      return;
    }
    if (!customer.id) return void toast.error("Choose the customer");
    const parsed = fieldJobCreateSchema.safeParse({
      ...fields,
      commandId,
      customerId: customer.id,
      siteId: orNull(siteId),
      // Only what's typed overrides the site's (or customer's) own details.
      ...Object.fromEntries(Object.entries(typed).filter(([, v]) => v !== null)),
      ticketTaskId: ticket?.taskId ?? null,
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the job"));
    try {
      const created = await unwrap(fieldApi().jobs.$post({ param: { slug }, json: parsed.data }));
      toast.success("Job created");
      router.push(`/${slug}/field-service/jobs/${created.id}`);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <FieldGroup>
        {ticket && (
          <p className="text-sm text-muted-foreground">
            Raised from ticket <span className="text-foreground">{ticket.label}</span>
          </p>
        )}
        <Field>
          <FieldLabel>Customer</FieldLabel>
          {job ? (
            <p className="text-sm">{job.customer?.name ?? "Unknown customer"}</p>
          ) : (
            <SalesPicker
              slug={slug}
              kind="customers"
              value={customer.id}
              label={customer.label}
              onChange={(id, label) => {
                setCustomer({ id, label });
                setSiteId("");
              }}
            />
          )}
        </Field>
        <Field>
          <FieldLabel htmlFor="field-site">Site</FieldLabel>
          <select
            id="field-site"
            value={siteId}
            onChange={(e) => setSiteId(e.target.value)}
            className={selectClass}
            disabled={!customer.id}
          >
            <option value="">The customer&rsquo;s own address</option>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.code} {s.name}
              </option>
            ))}
            {job?.site && !sites.some((s) => s.id === job.site!.id) && (
              <option value={job.site.id}>
                {job.site.code} {job.site.name}
              </option>
            )}
          </select>
        </Field>
        <details className="rounded-md border p-3 text-sm" open={!!job && !siteChanged}>
          <summary className="cursor-pointer">
            {job ? "Site name, address and contact" : "A different address or contact"}
          </summary>
          <p className="mt-2 text-muted-foreground">
            {job && !siteChanged
              ? "As copied onto this job. Edits here stay on the job only."
              : "Left blank, the site's (or customer's) details are copied in."}
          </p>
          <div className="mt-3 grid gap-3">
            <Input
              name="siteName"
              placeholder="Site name"
              defaultValue={siteChanged ? "" : (job?.siteName ?? "")}
            />
            <Textarea
              name="siteAddress"
              placeholder="Address"
              rows={3}
              defaultValue={siteChanged ? "" : (job?.siteAddress ?? "")}
            />
            <div className="grid gap-3 sm:grid-cols-3">
              <Input
                name="contactName"
                placeholder="Contact"
                defaultValue={siteChanged ? "" : (job?.contactName ?? "")}
              />
              <Input
                name="contactPhone"
                placeholder="Phone"
                defaultValue={siteChanged ? "" : (job?.contactPhone ?? "")}
              />
              <Input
                name="contactEmail"
                type="email"
                placeholder="Email"
                defaultValue={siteChanged ? "" : (job?.contactEmail ?? "")}
              />
            </div>
          </div>
        </details>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="field-type">Job type</FieldLabel>
            <select
              id="field-type"
              name="typeId"
              required
              defaultValue={job?.typeId ?? activeTypes[0]?.id ?? ""}
              className={selectClass}
            >
              {activeTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </Field>
          <Field>
            <FieldLabel htmlFor="field-priority">Priority</FieldLabel>
            <select
              id="field-priority"
              name="priority"
              defaultValue={job?.priority ?? "normal"}
              className={selectClass}
            >
              {fieldJobPriorities.map((p) => (
                <option key={p} value={p}>
                  {fieldJobPriorityLabels[p]}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor="field-title">Title</FieldLabel>
          <Input id="field-title" name="title" required maxLength={200} defaultValue={job?.title ?? ""} />
        </Field>
        <Field>
          <FieldLabel htmlFor="field-description">What needs doing</FieldLabel>
          <Textarea
            id="field-description"
            name="description"
            rows={4}
            defaultValue={job?.description ?? ""}
          />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="field-due">Due by</FieldLabel>
            <Input id="field-due" name="dueOn" type="date" defaultValue={job?.dueOn ?? ""} />
          </Field>
          {contracts && (
            <Field>
              <FieldLabel htmlFor="field-contract">Maintenance contract</FieldLabel>
              <select
                id="field-contract"
                name="contractId"
                defaultValue={job?.contractId ?? ""}
                className={selectClass}
              >
                <option value="">None</option>
                {contracts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        {assets && (
          <Field>
            <FieldLabel>Equipment serviced</FieldLabel>
            {assets.length ? (
              <div className="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2 text-sm">
                {assets.map((a) => (
                  <label key={a.id} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={chosenAssets.includes(a.id)}
                      onChange={(e) =>
                        setChosenAssets((list) =>
                          e.target.checked ? [...list, a.id] : list.filter((id) => id !== a.id),
                        )
                      }
                    />
                    {a.label}
                  </label>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No assets in the register.</p>
            )}
          </Field>
        )}
      </FieldGroup>
      <div className="flex justify-end gap-2">
        <Button type="submit" disabled={pending || !activeTypes.length}>
          {job ? "Save job" : "Create job"}
        </Button>
      </div>
      {!activeTypes.length && (
        <p className="text-sm text-muted-foreground">
          Add a job type first, under{" "}
          <Link className="underline" href={`/${slug}/field-service/types`}>
            Job types
          </Link>
          .
        </p>
      )}
    </form>
  );
}

/** Edit an open job's details in a dialog. */
export function JobEditButton(props: {
  job: FieldJobDetail;
  types: FieldJobType[];
  assets: Option[] | null;
  contracts: Option[] | null;
}) {
  const { can, viewer } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (viewer.role === "guest" || !can("field_service", "write")) return null;
  if (props.job.status === "signed_off" || props.job.status === "cancelled") return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Edit
      </Button>
      <FormDialog open={open} onClose={() => setOpen(false)} title={`Edit ${props.job.reference}`}>
        <JobForm {...props} onDone={() => setOpen(false)} />
      </FormDialog>
    </>
  );
}

/**
 * Sets the window and technicians, or unschedules. Times are the workspace's wall clock: a
 * technician in another zone still sees the customer's local time.
 */
export function ScheduleButton({
  job,
  technicians,
  timeZone,
  defaultDurationMinutes,
  label,
}: {
  job: Pick<
    FieldJobDetail,
    "id" | "revision" | "status" | "scheduledStart" | "scheduledEnd" | "technicianIds"
  >;
  technicians: { id: string; name: string }[];
  timeZone: string;
  defaultDurationMinutes: number;
  label?: string;
}) {
  const { slug, can, viewer } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string[]>(job.technicianIds);
  const { pending, run } = useSubmit();
  if (viewer.role === "guest" || !can("field_service", "write")) return null;
  if (job.status !== "unscheduled" && job.status !== "scheduled") return null;
  const start = job.scheduledStart ? fieldWallClock(job.scheduledStart, timeZone) : null;
  const end = job.scheduledEnd ? fieldWallClock(job.scheduledEnd, timeZone) : null;
  const defaultEnd = () => {
    const [h, m] = (start?.time ?? "09:00").split(":").map(Number);
    const minutes = Math.min(h! * 60 + m! + defaultDurationMinutes, 23 * 60 + 59);
    return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const day = text(form, "day");
    const endDay = text(form, "endDay") || day;
    let from: Date;
    let to: Date;
    try {
      from = fieldInstant(day, text(form, "from"), timeZone);
      to = fieldInstant(endDay, text(form, "to"), timeZone);
    } catch {
      return void toast.error("Give the day and times");
    }
    const parsed = fieldJobScheduleSchema.safeParse({
      expectedRevision: job.revision,
      scheduledStart: from.toISOString(),
      scheduledEnd: to.toISOString(),
      technicianIds: chosen,
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the window"));
    await run(
      () => unwrap(fieldApi().jobs[":id"].schedule.$post({ param: { slug, id: job.id }, json: parsed.data })),
      "Job scheduled",
      () => setOpen(false),
    );
  }

  async function unschedule() {
    await run(
      () =>
        unwrap(
          fieldApi().jobs[":id"].schedule.$post({
            param: { slug, id: job.id },
            json: {
              expectedRevision: job.revision,
              scheduledStart: null,
              scheduledEnd: null,
              technicianIds: [],
            },
          }),
        ),
      "Job unscheduled",
      () => setOpen(false),
    );
  }

  return (
    <>
      <Button
        size="sm"
        variant={job.status === "unscheduled" ? "default" : "outline"}
        onClick={() => setOpen(true)}
      >
        {label ?? (job.status === "unscheduled" ? "Schedule" : "Reschedule")}
      </Button>
      <FormDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Schedule the visit"
        description={`Times are in ${timeZone}. Technicians hear about it in their notifications.`}
      >
        <form onSubmit={submit} className="space-y-4">
          <FieldGroup>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field>
                <FieldLabel htmlFor="sched-day">Day</FieldLabel>
                <Input id="sched-day" name="day" type="date" required defaultValue={start?.date ?? ""} />
              </Field>
              <Field>
                <FieldLabel htmlFor="sched-from">From</FieldLabel>
                <Input
                  id="sched-from"
                  name="from"
                  type="time"
                  required
                  defaultValue={start?.time ?? "09:00"}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="sched-to">To</FieldLabel>
                <Input
                  id="sched-to"
                  name="to"
                  type="time"
                  required
                  defaultValue={end?.time ?? defaultEnd()}
                />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="sched-end-day">Ends on a later day</FieldLabel>
              <Input
                id="sched-end-day"
                name="endDay"
                type="date"
                defaultValue={end && start && end.date !== start.date ? end.date : ""}
              />
            </Field>
            <Field>
              <FieldLabel>Technicians</FieldLabel>
              {technicians.length ? (
                <div className="grid max-h-48 gap-1 overflow-y-auto rounded-md border p-2 text-sm">
                  {technicians.map((t) => (
                    <label key={t.id} className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={chosen.includes(t.id)}
                        onChange={(e) =>
                          setChosen((list) =>
                            e.target.checked ? [...list, t.id] : list.filter((id) => id !== t.id),
                          )
                        }
                      />
                      {t.name}
                    </label>
                  ))}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No one has write access to Field service yet. Give technicians access in the workspace
                  settings.
                </p>
              )}
            </Field>
          </FieldGroup>
          <div className="flex flex-wrap justify-end gap-2">
            {job.status === "scheduled" && (
              <Button type="button" variant="ghost" disabled={pending} onClick={unschedule}>
                Unschedule
              </Button>
            )}
            <Button type="submit" disabled={pending}>
              Save schedule
            </Button>
          </div>
        </form>
      </FormDialog>
    </>
  );
}

/** Cancels a job that hasn't been completed, with a reason. */
export function CancelJobButton({ job }: { job: Pick<FieldJobDetail, "id" | "revision" | "status"> }) {
  const { slug, can, viewer } = useWorkspace();
  const [open, setOpen] = useState(false);
  const { pending, run } = useSubmit();
  if (viewer.role === "guest" || !can("field_service", "write")) return null;
  if (!["unscheduled", "scheduled", "en_route", "on_site"].includes(job.status)) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = fieldJobCancelSchema.safeParse({
      expectedRevision: job.revision,
      reason: text(new FormData(event.currentTarget), "reason"),
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Say why"));
    await run(
      () => unwrap(fieldApi().jobs[":id"].cancel.$post({ param: { slug, id: job.id }, json: parsed.data })),
      "Job cancelled",
      () => setOpen(false),
    );
  }

  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        Cancel job
      </Button>
      <FormDialog
        open={open}
        onClose={() => setOpen(false)}
        title="Cancel this job"
        description="Assigned technicians are told. A cancelled job can't be reopened."
      >
        <form onSubmit={submit} className="space-y-4">
          <Field>
            <FieldLabel htmlFor="cancel-reason">Reason</FieldLabel>
            <Textarea id="cancel-reason" name="reason" required rows={3} maxLength={2000} />
          </Field>
          <div className="flex justify-end">
            <Button type="submit" variant="destructive" disabled={pending}>
              Cancel job
            </Button>
          </div>
        </form>
      </FormDialog>
    </>
  );
}

/**
 * The visit's next step: en route, arrived, departed, or reopen a completed job. Arrival and
 * departure are recorded now, by the signed-in person.
 */
export function StepButtons({
  job,
  compact = false,
}: {
  job: Pick<FieldJobDetail, "id" | "revision" | "status">;
  compact?: boolean;
}) {
  const { slug, can, viewer } = useWorkspace();
  const { pending, run } = useSubmit();
  if (viewer.role === "guest" || !can("field_service", "write")) return null;
  const json = { expectedRevision: job.revision };
  const param = { slug, id: job.id };
  const api = fieldApi().jobs[":id"];
  const size = compact ? "sm" : "default";
  return (
    <div className="flex flex-wrap gap-2">
      {job.status === "scheduled" && (
        <Button
          size={size}
          variant="outline"
          disabled={pending}
          onClick={() => run(() => unwrap(api["en-route"].$post({ param, json })), "On the way")}
        >
          On my way
        </Button>
      )}
      {(job.status === "scheduled" || job.status === "en_route") && (
        <Button
          size={size}
          disabled={pending}
          onClick={() => run(() => unwrap(api.arrive.$post({ param, json })), "Arrival recorded")}
        >
          Arrived
        </Button>
      )}
      {job.status === "on_site" && (
        <Button
          size={size}
          disabled={pending}
          onClick={() => run(() => unwrap(api.depart.$post({ param, json })), "Departure recorded")}
        >
          Work done, leaving
        </Button>
      )}
      {job.status === "completed" && (
        <Button
          size={size}
          variant="outline"
          disabled={pending}
          onClick={() => run(() => unwrap(api.reopen.$post({ param, json })), "Job reopened")}
        >
          Reopen
        </Button>
      )}
    </div>
  );
}
