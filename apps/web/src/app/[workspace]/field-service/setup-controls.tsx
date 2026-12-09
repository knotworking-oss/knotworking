"use client";

import {
  fieldJobPriorities,
  fieldJobPriorityLabels,
  fieldJobTypeCreateSchema,
  fieldJobTypeUpdateSchema,
  fieldScheduleCreateSchema,
  fieldScheduleUnits,
  fieldScheduleUpdateSchema,
  newId,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Field, FieldGroup, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import type { FieldJobType, FieldSchedule } from "@/lib/api";
import { unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { SalesPicker } from "../sales/sales-picker";
import type { Option } from "./job-controls";
import { fieldApi, FormDialog, firstIssue, selectClass, useSubmit } from "./field-ui";

const unitLabels = { day: "day(s)", week: "week(s)", month: "month(s)" } as const;
const useCanManage = () => {
  const { can, viewer } = useWorkspace();
  return viewer.role !== "guest" && can("field_service", "manage");
};

/** Adds or edits a job type: its default visit length and (with Checklists) its checklist. */
export function JobTypeEditor({
  type,
  templates,
}: {
  type?: FieldJobType;
  /** General checklist templates (null without Checklists). */
  templates: Option[] | null;
}) {
  const { slug } = useWorkspace();
  const [open, setOpen] = useState(false);
  const { pending, run } = useSubmit();
  if (!useCanManage()) return null;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const fields = {
      name: String(form.get("name") ?? "").trim(),
      description: String(form.get("description") ?? "").trim(),
      defaultDurationMinutes: Number(form.get("duration")),
      ...(templates ? { checklistTemplateId: String(form.get("checklist") ?? "") || null } : {}),
    };
    if (type) {
      const parsed = fieldJobTypeUpdateSchema.safeParse({ ...fields, expectedRevision: type.revision });
      if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the job type"));
      await run(
        () => unwrap(fieldApi().types[":id"].$patch({ param: { slug, id: type.id }, json: parsed.data })),
        "Job type saved",
        () => setOpen(false),
      );
      return;
    }
    const parsed = fieldJobTypeCreateSchema.safeParse(fields);
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the job type"));
    await run(
      () => unwrap(fieldApi().types.$post({ param: { slug }, json: parsed.data })),
      "Job type added",
      () => setOpen(false),
    );
  }

  return (
    <>
      <Button size="sm" variant={type ? "ghost" : "default"} onClick={() => setOpen(true)}>
        {type ? "Edit" : "New job type"}
      </Button>
      <FormDialog
        open={open}
        onClose={() => setOpen(false)}
        title={type ? `Edit ${type.name}` : "New job type"}
      >
        <form onSubmit={submit} className="space-y-4">
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="type-name">Name</FieldLabel>
              <Input id="type-name" name="name" required maxLength={120} defaultValue={type?.name ?? ""} />
            </Field>
            <Field>
              <FieldLabel htmlFor="type-description">Description</FieldLabel>
              <Textarea
                id="type-description"
                name="description"
                rows={3}
                defaultValue={type?.description ?? ""}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="type-duration">Usual visit (minutes)</FieldLabel>
              <Input
                id="type-duration"
                name="duration"
                type="number"
                min="5"
                max="1440"
                required
                defaultValue={type?.defaultDurationMinutes ?? 60}
              />
            </Field>
            {templates && (
              <Field>
                <FieldLabel htmlFor="type-checklist">Checklist</FieldLabel>
                <select
                  id="type-checklist"
                  name="checklist"
                  defaultValue={type?.checklistTemplateId ?? ""}
                  className={selectClass}
                >
                  <option value="">None</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </Field>
            )}
          </FieldGroup>
          <div className="flex justify-end">
            <Button type="submit" disabled={pending}>
              Save
            </Button>
          </div>
        </form>
      </FormDialog>
    </>
  );
}

/** Archives or restores a job type (archived types can't be used for new jobs). */
export function JobTypeStatusButton({ type }: { type: FieldJobType }) {
  const { slug } = useWorkspace();
  const { pending, run } = useSubmit();
  if (!useCanManage()) return null;
  const next = type.status === "active" ? "archived" : "active";
  return (
    <Button
      size="sm"
      variant="ghost"
      disabled={pending}
      onClick={() =>
        run(
          () =>
            unwrap(
              fieldApi().types[":id"].$patch({
                param: { slug, id: type.id },
                json: { expectedRevision: type.revision, status: next },
              }),
            ),
          next === "archived" ? "Job type archived" : "Job type restored",
        )
      }
    >
      {next === "archived" ? "Archive" : "Restore"}
    </Button>
  );
}

/**
 * A recurring job: every N days, weeks or months from a start date, optionally tied to a
 * maintenance contract (jobs stop when it's no longer in force).
 */
export function ScheduleEditor({
  schedule,
  types,
  contracts,
}: {
  schedule?: FieldSchedule;
  types: FieldJobType[];
  contracts: Option[] | null;
}) {
  const { slug } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [commandId, setCommandId] = useState(newId);
  const [customer, setCustomer] = useState({
    id: schedule?.customerId ?? "",
    label: schedule?.customer.name ?? "",
  });
  const { pending, run } = useSubmit();
  if (!useCanManage()) return null;
  const activeTypes = types.filter((t) => t.status === "active" || t.id === schedule?.typeId);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const get = (key: string) => String(form.get(key) ?? "").trim();
    const fields = {
      title: get("title"),
      typeId: get("typeId"),
      description: get("description"),
      priority: get("priority"),
      every: Number(get("every")),
      unit: get("unit"),
      endsOn: get("endsOn") || null,
      leadDays: Number(get("leadDays")),
      ...(contracts ? { contractId: get("contractId") || null } : {}),
    };
    if (schedule) {
      const parsed = fieldScheduleUpdateSchema.safeParse({
        ...fields,
        nextDueOn: get("nextDueOn") || undefined,
        expectedRevision: schedule.revision,
      });
      if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the schedule"));
      await run(
        () =>
          unwrap(fieldApi().schedules[":id"].$patch({ param: { slug, id: schedule.id }, json: parsed.data })),
        "Schedule saved",
        () => setOpen(false),
      );
      return;
    }
    if (!customer.id) return void toast.error("Choose the customer");
    const parsed = fieldScheduleCreateSchema.safeParse({
      ...fields,
      commandId,
      customerId: customer.id,
      startsOn: get("startsOn"),
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the schedule"));
    await run(
      () => unwrap(fieldApi().schedules.$post({ param: { slug }, json: parsed.data })),
      "Recurring job added",
      () => {
        setOpen(false);
        setCommandId(newId());
      },
    );
  }

  return (
    <>
      <Button size="sm" variant={schedule ? "ghost" : "default"} onClick={() => setOpen(true)}>
        {schedule ? "Edit" : "New recurring job"}
      </Button>
      <FormDialog
        open={open}
        onClose={() => setOpen(false)}
        title={schedule ? `Edit ${schedule.title}` : "New recurring job"}
        description="Jobs are created unscheduled, the lead time before each date, ready to dispatch."
      >
        <form onSubmit={submit} className="space-y-4">
          <FieldGroup>
            <Field>
              <FieldLabel>Customer</FieldLabel>
              {schedule ? (
                <p className="text-sm">{schedule.customer.name}</p>
              ) : (
                <SalesPicker
                  slug={slug}
                  kind="customers"
                  value={customer.id}
                  label={customer.label}
                  onChange={(id, label) => setCustomer({ id, label })}
                />
              )}
            </Field>
            <Field>
              <FieldLabel htmlFor="sch-title">Title</FieldLabel>
              <Input
                id="sch-title"
                name="title"
                required
                maxLength={200}
                defaultValue={schedule?.title ?? ""}
              />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="sch-type">Job type</FieldLabel>
                <select
                  id="sch-type"
                  name="typeId"
                  required
                  defaultValue={schedule?.typeId ?? activeTypes[0]?.id ?? ""}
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
                <FieldLabel htmlFor="sch-priority">Priority</FieldLabel>
                <select
                  id="sch-priority"
                  name="priority"
                  defaultValue={schedule?.priority ?? "normal"}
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
              <FieldLabel htmlFor="sch-description">What needs doing</FieldLabel>
              <Textarea
                id="sch-description"
                name="description"
                rows={3}
                defaultValue={schedule?.description ?? ""}
              />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor="sch-every">Every</FieldLabel>
                <Input
                  id="sch-every"
                  name="every"
                  type="number"
                  min="1"
                  max="365"
                  required
                  defaultValue={schedule?.every ?? 3}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="sch-unit">Unit</FieldLabel>
                <select
                  id="sch-unit"
                  name="unit"
                  defaultValue={schedule?.unit ?? "month"}
                  className={selectClass}
                >
                  {fieldScheduleUnits.map((u) => (
                    <option key={u} value={u}>
                      {unitLabels[u]}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              {schedule ? (
                <Field>
                  <FieldLabel htmlFor="sch-next">Next date</FieldLabel>
                  <Input id="sch-next" name="nextDueOn" type="date" defaultValue={schedule.nextDueOn} />
                </Field>
              ) : (
                <Field>
                  <FieldLabel htmlFor="sch-start">First date</FieldLabel>
                  <Input id="sch-start" name="startsOn" type="date" required />
                </Field>
              )}
              <Field>
                <FieldLabel htmlFor="sch-ends">Ends on</FieldLabel>
                <Input id="sch-ends" name="endsOn" type="date" defaultValue={schedule?.endsOn ?? ""} />
              </Field>
              <Field>
                <FieldLabel htmlFor="sch-lead">Lead days</FieldLabel>
                <Input
                  id="sch-lead"
                  name="leadDays"
                  type="number"
                  min="0"
                  max="365"
                  defaultValue={schedule?.leadDays ?? 14}
                />
              </Field>
            </div>
            {contracts && (
              <Field>
                <FieldLabel htmlFor="sch-contract">Maintenance contract</FieldLabel>
                <select
                  id="sch-contract"
                  name="contractId"
                  defaultValue={schedule?.contractId ?? ""}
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
          </FieldGroup>
          <div className="flex justify-end">
            <Button type="submit" disabled={pending || !activeTypes.length}>
              Save
            </Button>
          </div>
        </form>
      </FormDialog>
    </>
  );
}

/** Pause, resume or end a recurring job; or create its due jobs now rather than at the next sweep. */
export function ScheduleActions({ schedule }: { schedule: FieldSchedule }) {
  const { slug } = useWorkspace();
  const { pending, run } = useSubmit();
  if (!useCanManage() || schedule.status === "ended") return null;
  const setStatus = (status: "active" | "paused" | "ended", message: string) =>
    run(
      () =>
        unwrap(
          fieldApi().schedules[":id"].$patch({
            param: { slug, id: schedule.id },
            json: { expectedRevision: schedule.revision, status },
          }),
        ),
      message,
    );
  return (
    <span className="flex flex-wrap gap-1">
      {schedule.status === "active" && (
        <Button
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={() =>
            run(
              () => unwrap(fieldApi().schedules[":id"].generate.$post({ param: { slug, id: schedule.id } })),
              "Due jobs created",
            )
          }
        >
          Create due jobs
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        disabled={pending}
        onClick={() =>
          schedule.status === "active" ? setStatus("paused", "Paused") : setStatus("active", "Resumed")
        }
      >
        {schedule.status === "active" ? "Pause" : "Resume"}
      </Button>
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => setStatus("ended", "Ended")}>
        End
      </Button>
    </span>
  );
}
