import {
  canMoveFieldJob,
  fieldDispatchSchema,
  fieldDoubleBookings,
  fieldJobCancelSchema,
  fieldJobCreateSchema,
  fieldJobListSchema,
  fieldJobPartSchema,
  fieldJobScheduleSchema,
  fieldJobStepSchema,
  fieldJobUpdateSchema,
  fieldScheduleCreateSchema,
  fieldScheduleListSchema,
  fieldScheduleUpdateSchema,
  newId,
  type FieldJobStatus,
} from "@knotworking/core";
import type { Context, Hono } from "hono";

type Job = Record<string, unknown> & {
  id: string;
  reference: string;
  title: string;
  status: FieldJobStatus;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  technicianIds: string[];
  signature: string | null;
  parts: Record<string, unknown>[];
  revision: number;
};
type Schedule = Record<string, unknown> & { id: string; status: string; revision: number };

const err = (code: string, message: string) => ({ error: { code, message } });

/**
 * In-memory field service routes for the MCP tools: the shared schemas, the status machine and
 * revisions as in apps/server/src/services/field-service.ts (without sites, links or notifications).
 */
export function mountFakeFieldService(app: Hono, ws: string, me: string) {
  const prefix = `${ws}/field-service`;
  const typeId = newId();
  const types = [
    { id: typeId, name: "Service visit", defaultDurationMinutes: 60, status: "active", revision: 1 },
  ];
  const jobs: Job[] = [];
  const schedules: Schedule[] = [];
  const find = (c: Context) => jobs.find((j) => j.id === c.req.param("id"));
  const missing = (c: Context) => c.json(err("not_found", "Field job not found"), 404);
  const invalid = (c: Context, message: string) => c.json(err("invalid_input", message), 400);
  const stale = (c: Context) => c.json(err("revision_conflict", "This job changed"), 409);
  const closed = (c: Context, job: Job) =>
    job.status === "signed_off" || job.status === "cancelled"
      ? c.json(
          err(job.status === "signed_off" ? "job_signed_off" : "job_cancelled", "This job is closed"),
          409,
        )
      : null;
  const summary = ({ parts: _parts, signature: _signature, ...job }: Job) => job;
  const detail = (job: Job) => ({ ...job, doubleBookings: [] });
  const body = async (c: Context) => c.req.json().catch(() => ({}));

  app.get(`${prefix}/types`, (c) => c.json({ types }));
  app.get(`${prefix}/my-jobs`, (c) =>
    c.json({
      jobs: jobs
        .filter(
          (j) =>
            j.technicianIds.includes(me) &&
            ["scheduled", "en_route", "on_site", "completed"].includes(j.status),
        )
        .map(summary),
    }),
  );
  app.get(`${prefix}/dispatch`, (c) => {
    const query = fieldDispatchSchema.safeParse(c.req.query());
    if (!query.success) return invalid(c, query.error.issues[0]!.message);
    const scheduled = jobs.filter((j) => j.scheduledStart && j.status !== "cancelled");
    return c.json({
      from: query.data.from,
      timeZone: "UTC",
      technicians: [{ id: me, name: "Me" }],
      jobs: scheduled.map(summary),
      doubleBookings: fieldDoubleBookings(scheduled),
      unscheduled: jobs.filter((j) => j.status === "unscheduled").map(summary),
    });
  });
  app.get(`${prefix}/jobs`, (c) => {
    const query = fieldJobListSchema.parse(c.req.query());
    const matches = jobs.filter((j) => {
      if (query.status === "open" && (j.status === "signed_off" || j.status === "cancelled")) return false;
      if (!["open", "all"].includes(query.status) && j.status !== query.status) return false;
      if (query.technicianId && !j.technicianIds.includes(query.technicianId)) return false;
      if (query.q && !`${j.reference} ${j.title}`.toLowerCase().includes(query.q.toLowerCase())) return false;
      return true;
    });
    const page = matches.slice(query.offset, query.offset + query.limit);
    return c.json({
      jobs: page.map(summary),
      nextOffset: matches.length > query.offset + query.limit ? query.offset + query.limit : null,
    });
  });
  app.post(`${prefix}/jobs`, async (c) => {
    const parsed = fieldJobCreateSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    if (!types.some((t) => t.id === parsed.data.typeId)) return invalid(c, "Choose a job type");
    const { commandId: _command, ...fields } = parsed.data;
    const id = newId();
    const job: Job = {
      siteName: "Customer",
      siteAddress: "1 High Street",
      workNotes: "",
      ...fields,
      id,
      reference: `FJ-${id.slice(-12).toUpperCase()}`,
      status: "unscheduled",
      scheduledStart: null,
      scheduledEnd: null,
      technicianIds: [],
      signature: null,
      parts: [],
      revision: 1,
    };
    jobs.push(job);
    return c.json(detail(job), 201);
  });
  app.get(`${prefix}/jobs/:id`, (c) => {
    const job = find(c);
    return job ? c.json(detail(job)) : missing(c);
  });
  app.patch(`${prefix}/jobs/:id`, async (c) => {
    const job = find(c);
    if (!job) return missing(c);
    const parsed = fieldJobUpdateSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    const { expectedRevision, ...fields } = parsed.data;
    if (expectedRevision !== job.revision) return stale(c);
    const refused = closed(c, job);
    if (refused) return refused;
    Object.assign(job, fields, { revision: job.revision + 1 });
    return c.json(detail(job));
  });
  app.post(`${prefix}/jobs/:id/schedule`, async (c) => {
    const job = find(c);
    if (!job) return missing(c);
    const parsed = fieldJobScheduleSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    if (parsed.data.expectedRevision !== job.revision) return stale(c);
    if (job.status !== "unscheduled" && job.status !== "scheduled")
      return c.json(err("job_status", "Only a job that hasn't started can be rescheduled"), 409);
    Object.assign(job, {
      scheduledStart: parsed.data.scheduledStart,
      scheduledEnd: parsed.data.scheduledEnd,
      technicianIds: parsed.data.technicianIds,
      status: parsed.data.scheduledStart ? "scheduled" : "unscheduled",
      revision: job.revision + 1,
    });
    return c.json(detail(job));
  });
  app.post(`${prefix}/jobs/:id/en-route`, async (c) => {
    const job = find(c);
    if (!job) return missing(c);
    const parsed = fieldJobStepSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    if (parsed.data.expectedRevision !== job.revision) return stale(c);
    if (!canMoveFieldJob(job.status, "en_route"))
      return c.json(err("job_status", "Only a scheduled job can be en route"), 409);
    Object.assign(job, {
      status: "en_route",
      enRouteAt: parsed.data.at ?? new Date().toISOString(),
      revision: job.revision + 1,
    });
    return c.json(detail(job));
  });
  app.post(`${prefix}/jobs/:id/cancel`, async (c) => {
    const job = find(c);
    if (!job) return missing(c);
    const parsed = fieldJobCancelSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    if (parsed.data.expectedRevision !== job.revision) return stale(c);
    const refused = closed(c, job);
    if (refused) return refused;
    if (!canMoveFieldJob(job.status, "cancelled"))
      return c.json(err("job_status", "A completed job can't be cancelled"), 409);
    Object.assign(job, { status: "cancelled", cancelReason: parsed.data.reason, revision: job.revision + 1 });
    return c.json(detail(job));
  });
  app.post(`${prefix}/jobs/:id/parts`, async (c) => {
    const job = find(c);
    if (!job) return missing(c);
    const parsed = fieldJobPartSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    if (parsed.data.expectedRevision !== job.revision) return stale(c);
    const refused = closed(c, job);
    if (refused) return refused;
    const { expectedRevision: _r, ...part } = parsed.data;
    job.parts.push({ id: newId(), ...part, quantity: String(part.quantity), removedAt: null });
    job.revision += 1;
    return c.json(detail(job), 201);
  });
  app.get(`${prefix}/schedules`, (c) => {
    const query = fieldScheduleListSchema.parse(c.req.query());
    return c.json({
      schedules: schedules.filter((s) => query.status === "all" || s.status === query.status),
    });
  });
  app.post(`${prefix}/schedules`, async (c) => {
    const parsed = fieldScheduleCreateSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    const { commandId: _command, ...fields } = parsed.data;
    const row: Schedule = {
      ...fields,
      id: newId(),
      status: "active",
      nextDueOn: fields.startsOn,
      revision: 1,
    };
    schedules.push(row);
    return c.json({ schedules }, 201);
  });
  app.patch(`${prefix}/schedules/:id`, async (c) => {
    const row = schedules.find((s) => s.id === c.req.param("id"));
    if (!row) return c.json(err("not_found", "Recurring job not found"), 404);
    const parsed = fieldScheduleUpdateSchema.safeParse(await body(c));
    if (!parsed.success) return invalid(c, parsed.error.issues[0]!.message);
    const { expectedRevision, ...fields } = parsed.data;
    if (expectedRevision !== row.revision)
      return c.json(err("revision_conflict", "This schedule changed"), 409);
    Object.assign(row, fields, { revision: row.revision + 1 });
    return c.json({ schedules });
  });
  return { jobs, schedules, typeId };
}
