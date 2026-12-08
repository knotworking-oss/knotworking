import {
  bookingResourceCreateSchema,
  bookingResourceUpdateSchema,
  freeBookingSlots,
  newId,
} from "@knotworking/core";
import type { Hono } from "hono";

const err = (code: string, message: string, details?: unknown) => ({ error: { code, message, details } });

type Resource = {
  id: string;
  name: string;
  kind: string;
  assetId: string | null;
  asset: null;
  capacity: number | null;
  location: string | null;
  description: string | null;
  status: "active" | "archived";
  requiresApproval: boolean;
  minDurationMinutes: number | null;
  maxDurationMinutes: number | null;
  maxAdvanceDays: number | null;
  bufferMinutes: number;
  revision: number;
};
type Booking = {
  id: string;
  resourceId: string;
  resourceName: string;
  title: string;
  startsAt: string;
  endsAt: string;
  status: "pending" | "confirmed" | "rejected" | "cancelled";
  attendeeIds: string[];
  notes: string | null;
  meetingId: string | null;
  revision: number;
  cancelReason: string | null;
};

/**
 * The bookings routes the MCP tools call: one meeting room with a booking. Overlaps, revisions and
 * free slots follow apps/server/src/services/bookings.ts (without the rules or approval).
 */
export function mountFakeBookings(app: Hono, ws: string) {
  const resource: Resource = {
    id: newId(),
    name: "Meeting room 2",
    kind: "room",
    assetId: null,
    asset: null,
    capacity: 8,
    location: "First floor",
    description: null,
    status: "active",
    requiresApproval: false,
    minDurationMinutes: null,
    maxDurationMinutes: null,
    maxAdvanceDays: null,
    bufferMinutes: 0,
    revision: 1,
  };
  const resources: Resource[] = [resource];
  const bookings: Booking[] = [
    {
      id: newId(),
      resourceId: resource.id,
      resourceName: resource.name,
      title: "Launch review",
      startsAt: "2026-12-08T10:00:00.000Z",
      endsAt: "2026-12-08T11:00:00.000Z",
      status: "confirmed",
      attendeeIds: [],
      notes: null,
      meetingId: null,
      revision: 1,
      cancelReason: null,
    },
  ];
  /** The query of every booking list call, so tests can check what the tools forward. */
  const listQueries: Record<string, string>[] = [];
  const holds = (b: Booking) => b.status === "pending" || b.status === "confirmed";
  const clash = (resourceId: string, startsAt: string, endsAt: string, exceptId?: string) =>
    bookings.find(
      (b) =>
        b.resourceId === resourceId &&
        b.id !== exceptId &&
        holds(b) &&
        Date.parse(b.startsAt) < Date.parse(endsAt) &&
        Date.parse(startsAt) < Date.parse(b.endsAt),
    );

  app.get(`${ws}/bookings/resources`, (c) => {
    const { kind, q } = c.req.query();
    const rows = resources.filter(
      (r) => (!kind || r.kind === kind) && (!q || r.name.toLowerCase().includes(q.toLowerCase())),
    );
    return c.json({ resources: rows, total: rows.length, limit: 200, offset: 0 });
  });
  app.get(`${ws}/bookings/resources/:id`, (c) => {
    const row = resources.find((r) => r.id === c.req.param("id"));
    return row ? c.json(row) : c.json(err("not_found", "Resource not found"), 404);
  });
  app.post(`${ws}/bookings/resources`, async (c) => {
    const parsed = bookingResourceCreateSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json(err("invalid_input", "Invalid body"), 400);
    const row = {
      ...resource,
      ...parsed.data,
      assetId: parsed.data.assetId ?? null,
      capacity: parsed.data.capacity ?? null,
      location: parsed.data.location ?? null,
      description: parsed.data.description ?? null,
      minDurationMinutes: parsed.data.minDurationMinutes ?? null,
      maxDurationMinutes: parsed.data.maxDurationMinutes ?? null,
      maxAdvanceDays: parsed.data.maxAdvanceDays ?? null,
      id: newId(),
      revision: 1,
    };
    resources.push(row);
    return c.json(row, 201);
  });
  app.patch(`${ws}/bookings/resources/:id`, async (c) => {
    const row = resources.find((r) => r.id === c.req.param("id"));
    if (!row) return c.json(err("not_found", "Resource not found"), 404);
    const parsed = bookingResourceUpdateSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json(err("invalid_input", "Invalid body"), 400);
    const { expectedRevision, ...patch } = parsed.data;
    if (expectedRevision !== undefined && expectedRevision !== row.revision)
      return c.json(err("resource_changed", "This resource changed since you opened it"), 409);
    Object.assign(row, patch, { revision: row.revision + 1 });
    return c.json(row);
  });

  app.get(`${ws}/bookings/free-slots`, (c) => {
    const q = c.req.query();
    const results = resources
      .filter(
        (r) =>
          r.status === "active" && (!q.resourceId || r.id === q.resourceId) && (!q.kind || r.kind === q.kind),
      )
      .map((r) => ({
        resource: { id: r.id, name: r.name, kind: r.kind, capacity: r.capacity },
        slots: freeBookingSlots(
          bookings
            .filter((b) => b.resourceId === r.id && holds(b))
            .map((b) => ({ startsAt: new Date(b.startsAt), endsAt: new Date(b.endsAt) })),
          { from: new Date(q.from!), to: new Date(q.to!) },
          Number(q.durationMinutes),
          r.bufferMinutes,
        ).map((s) => ({ startsAt: s.startsAt.toISOString(), endsAt: s.endsAt.toISOString() })),
      }))
      .filter((r) => r.slots.length);
    return c.json({ from: q.from, to: q.to, durationMinutes: Number(q.durationMinutes), results });
  });
  app.get(`${ws}/bookings`, (c) => {
    const q = c.req.query();
    listQueries.push(q);
    const rows = bookings.filter(
      (b) =>
        (!q.resourceId || b.resourceId === q.resourceId) &&
        (!q.status || (q.status === "active" ? holds(b) : b.status === q.status)) &&
        (!q.from || Date.parse(b.endsAt) > Date.parse(q.from)) &&
        (!q.to || Date.parse(b.startsAt) < Date.parse(q.to)),
    );
    return c.json({ bookings: rows, total: rows.length, limit: 100, offset: 0 });
  });
  app.get(`${ws}/bookings/:id`, (c) => {
    const row = bookings.find((b) => b.id === c.req.param("id"));
    return row ? c.json(row) : c.json(err("not_found", "Booking not found"), 404);
  });
  app.post(`${ws}/bookings`, async (c) => {
    const json = (await c.req.json()) as {
      resourceId: string;
      title: string;
      startsAt: string;
      endsAt: string;
      attendeeIds?: string[];
      notes?: string;
      meetingId?: string;
    };
    const target = resources.find((r) => r.id === json.resourceId);
    if (!target) return c.json(err("not_found", "Resource not found"), 404);
    const other = clash(target.id, json.startsAt, json.endsAt);
    if (other)
      return c.json(
        err("booking_conflict", "That time overlaps another booking", { bookingId: other.id }),
        409,
      );
    const row: Booking = {
      id: newId(),
      resourceId: target.id,
      resourceName: target.name,
      title: json.title,
      startsAt: json.startsAt,
      endsAt: json.endsAt,
      status: target.requiresApproval ? "pending" : "confirmed",
      attendeeIds: json.attendeeIds ?? [],
      notes: json.notes ?? null,
      meetingId: json.meetingId ?? null,
      revision: 1,
      cancelReason: null,
    };
    bookings.push(row);
    return c.json(row, 201);
  });
  app.patch(`${ws}/bookings/:id`, async (c) => {
    const row = bookings.find((b) => b.id === c.req.param("id"));
    if (!row) return c.json(err("not_found", "Booking not found"), 404);
    const json = (await c.req.json()) as Partial<Booking> & { expectedRevision?: number };
    if (json.expectedRevision !== undefined && json.expectedRevision !== row.revision)
      return c.json(err("booking_changed", "This booking changed since you opened it"), 409);
    const startsAt = json.startsAt ?? row.startsAt;
    const endsAt = json.endsAt ?? row.endsAt;
    const resourceId = json.resourceId ?? row.resourceId;
    const other = clash(resourceId, startsAt, endsAt, row.id);
    if (other)
      return c.json(
        err("booking_conflict", "That time overlaps another booking", { bookingId: other.id }),
        409,
      );
    const { expectedRevision: _r, ...patch } = json;
    Object.assign(row, patch, { revision: row.revision + 1 });
    return c.json(row);
  });
  app.post(`${ws}/bookings/:id/cancel`, async (c) => {
    const row = bookings.find((b) => b.id === c.req.param("id"));
    if (!row) return c.json(err("not_found", "Booking not found"), 404);
    if (!holds(row)) return c.json(err("booking_closed", "This booking is already cancelled"), 409);
    const json = (await c.req.json()) as { reason?: string };
    Object.assign(row, {
      status: "cancelled",
      cancelReason: json.reason ?? null,
      revision: row.revision + 1,
    });
    return c.json(row);
  });
  return { resource, resources, bookings, listQueries };
}
