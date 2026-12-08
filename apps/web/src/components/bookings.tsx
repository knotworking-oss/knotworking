"use client";

import {
  addDays,
  bookingResourceKindLabels,
  bookingResourceKinds,
  bookingStatusLabels,
  dateInZone,
  timeInZone,
  zonedInstant,
  type BookingResourceKind,
  type BookingStatus,
} from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import { Checkbox } from "@knotworking/ui/components/checkbox";
import { Field, FieldDescription, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import { cn } from "@knotworking/ui/lib/utils";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { HaccpDialog, SelectField } from "@/components/haccp-forms";
import { browserApi, unwrap } from "@/lib/auth-client";
import { formatBookingTime, resourceRules } from "@/lib/bookings";

export { formatBookingTime, resourceRules };

const NONE = "none";
const bookingsApi = () => browserApi().v1.workspaces[":slug"].bookings;

/** A resource as the dialogs and the timeline need it (a row of `GET /bookings/resources`). */
export interface BookableResource {
  id: string;
  name: string;
  kind: BookingResourceKind;
  assetId: string | null;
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
}

/** A booking on the timeline (a row of `GET /bookings/timeline`). */
export interface TimelineBooking {
  id: string;
  resourceId: string;
  title: string;
  startsAt: string;
  endsAt: string;
  status: BookingStatus;
  bookedBy: string | null;
  createdBy: string | null;
  bookedByName: string | null;
}

/** A booking as the edit dialog changes it. */
export interface EditableBooking {
  id: string;
  resourceId: string;
  title: string;
  startsAt: string;
  endsAt: string;
  attendeeIds: string[];
  notes: string | null;
  meetingId: string | null;
  revision: number;
}

type Person = { id: string; name: string };
type MeetingChoice = { id: string; title: string; startsAt: string };

export function BookingStatusBadge({ status }: { status: BookingStatus }) {
  return (
    <Badge
      variant={status === "confirmed" ? "secondary" : "outline"}
      className={cn(
        status === "pending" && "border-amber-500/60 text-amber-700 dark:text-amber-400",
        (status === "rejected" || status === "cancelled") && "text-muted-foreground line-through",
      )}
    >
      {bookingStatusLabels[status]}
    </Badge>
  );
}

export function ResourceKindBadge({ kind, archived }: { kind: BookingResourceKind; archived?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Badge variant="outline">{bookingResourceKindLabels[kind]}</Badge>
      {archived && <Badge variant="secondary">Archived</Badge>}
    </span>
  );
}

// ─── Booking dialog ──────────────────────────────────────────────────────────

/**
 * Books a resource, or changes a booking (`booking`). Start and end are picked as dates and times
 * in the workspace's zone and sent as instants.
 */
export function BookingDialog({
  slug,
  timeZone,
  resources,
  members,
  meetings = [],
  booking,
  defaults,
  canBookForOthers = false,
  viewerId,
  onClose,
  onSaved,
  save,
}: {
  slug: string;
  timeZone: string;
  resources: readonly BookableResource[];
  members: readonly Person[];
  /** Meetings to link (only while Calendar is readable). */
  meetings?: readonly MeetingChoice[];
  booking?: EditableBooking;
  defaults?: { resourceId?: string; startsAt?: string; endsAt?: string };
  canBookForOthers?: boolean;
  viewerId: string;
  onClose: () => void;
  onSaved?: (saved: { id: string; status: BookingStatus }) => void;
  /** Replaces the API call (the design page's demo sends nothing). */
  save?: (fields: Record<string, unknown>) => Promise<{ id: string; status: BookingStatus }>;
}) {
  const startIso = booking?.startsAt ?? defaults?.startsAt ?? nextHalfHour().toISOString();
  const endIso =
    booking?.endsAt ?? defaults?.endsAt ?? new Date(Date.parse(startIso) + 3_600_000).toISOString();
  const [resourceId, setResourceId] = useState(
    booking?.resourceId ?? defaults?.resourceId ?? resources[0]?.id ?? "",
  );
  const [title, setTitle] = useState(booking?.title ?? "");
  const [startDate, setStartDate] = useState(dateInZone(startIso, timeZone));
  const [startTime, setStartTime] = useState(timeInZone(startIso, timeZone));
  const [endDate, setEndDate] = useState(dateInZone(endIso, timeZone));
  const [endTime, setEndTime] = useState(timeInZone(endIso, timeZone));
  const [attendees, setAttendees] = useState<string[]>(booking?.attendeeIds ?? []);
  const [notes, setNotes] = useState(booking?.notes ?? "");
  const [meetingId, setMeetingId] = useState(booking?.meetingId ?? NONE);
  const [bookedById, setBookedById] = useState(viewerId);
  const resource = resources.find((r) => r.id === resourceId);
  const rules = resource ? resourceRules(resource) : [];

  return (
    <HaccpDialog
      title={booking ? `Change "${booking.title}"` : "Book a resource"}
      description={
        <>
          Times are in {timeZone}.
          {resource?.requiresApproval &&
            " This resource needs a manager's approval: the booking holds the time until then."}
        </>
      }
      submitLabel={booking ? "Save" : "Book"}
      disabled={!resourceId || !title.trim()}
      onClose={onClose}
      onSubmit={async () => {
        const startsAt = zonedInstant(startDate, startTime, timeZone).toISOString();
        const endsAt = zonedInstant(endDate, endTime, timeZone).toISOString();
        const fields = {
          resourceId,
          title: title.trim(),
          startsAt,
          endsAt,
          attendeeIds: attendees,
          notes: notes.trim() || null,
          meetingId: meetingId === NONE ? null : meetingId,
        };
        const saved = save
          ? await save(fields)
          : booking
            ? await unwrap(
                bookingsApi()[":id"].$patch({
                  param: { slug, id: booking.id },
                  json: { ...fields, expectedRevision: booking.revision },
                }),
              )
            : await unwrap(
                bookingsApi().$post({
                  param: { slug },
                  json: { ...fields, ...(bookedById !== viewerId ? { bookedById } : {}) },
                }),
              );
        onSaved?.(saved);
        if (saved.status === "pending") return "Booked: waiting for approval";
        return booking ? "Booking saved" : "Booked";
      }}
    >
      <SelectField
        id="booking-resource"
        label="Resource"
        value={resourceId}
        onChange={setResourceId}
        options={resources.map((r) => [r.id, `${r.name} (${bookingResourceKindLabels[r.kind]})`] as const)}
        description={rules.length ? rules.join(" · ") : undefined}
      />
      <Field>
        <FieldLabel htmlFor="booking-title">Title</FieldLabel>
        <Input id="booking-title" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="booking-start-date">Starts</FieldLabel>
          <div className="flex gap-2">
            <Input
              id="booking-start-date"
              type="date"
              value={startDate}
              onChange={(e) => {
                // Keep the end on the same day when the start moves.
                if (endDate === startDate) setEndDate(e.target.value);
                setStartDate(e.target.value);
              }}
            />
            <Input
              aria-label="Start time"
              type="time"
              step={300}
              value={startTime}
              onChange={(e) => setStartTime(e.target.value)}
            />
          </div>
        </Field>
        <Field>
          <FieldLabel htmlFor="booking-end-date">Ends</FieldLabel>
          <div className="flex gap-2">
            <Input
              id="booking-end-date"
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
            <Input
              aria-label="End time"
              type="time"
              step={300}
              value={endTime}
              onChange={(e) => setEndTime(e.target.value)}
            />
          </div>
        </Field>
      </div>
      {canBookForOthers && !booking && (
        <SelectField
          id="booking-for"
          label="Booked for"
          value={bookedById}
          onChange={setBookedById}
          options={members.map((m) => [m.id, m.id === viewerId ? `${m.name} (you)` : m.name] as const)}
        />
      )}
      <Field>
        <FieldLabel>Attendees</FieldLabel>
        <div className="grid max-h-32 gap-1.5 overflow-y-auto rounded-md border p-2 sm:grid-cols-2">
          {members
            .filter((m) => m.id !== (booking ? null : bookedById))
            .map((m) => (
              <label key={m.id} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={attendees.includes(m.id)}
                  onCheckedChange={(checked) =>
                    setAttendees((list) => (checked ? [...list, m.id] : list.filter((id) => id !== m.id)))
                  }
                />
                {m.name}
              </label>
            ))}
        </div>
      </Field>
      {meetings.length > 0 && (
        <SelectField
          id="booking-meeting"
          label="Meeting"
          value={meetingId}
          onChange={setMeetingId}
          options={[
            [NONE, "No meeting"] as const,
            ...meetings.map(
              (m) =>
                [
                  m.id,
                  `${m.title} · ${formatBookingTime(m.startsAt, m.startsAt, timeZone).split(",")[0]}`,
                ] as const,
            ),
          ]}
        />
      )}
      <Field>
        <FieldLabel htmlFor="booking-notes">Notes</FieldLabel>
        <Textarea
          id="booking-notes"
          value={notes}
          maxLength={4000}
          onChange={(e) => setNotes(e.target.value)}
        />
      </Field>
    </HaccpDialog>
  );
}

function nextHalfHour(now = new Date()) {
  const step = 30 * 60_000;
  return new Date(Math.ceil(now.getTime() / step) * step);
}

// ─── Resource dialog ─────────────────────────────────────────────────────────

const minutesOrNull = (v: string) => (v.trim() ? Math.round(Number(v)) : null);

/** Adds a bookable resource, or edits one, with its booking rules. */
export function ResourceDialog({
  slug,
  resource,
  assets = [],
  onClose,
  save,
}: {
  slug: string;
  resource?: BookableResource;
  /** Assets it can be linked to (only while Assets is readable). */
  assets?: readonly { id: string; name: string; code: string | null }[];
  onClose: () => void;
  save?: (fields: Record<string, unknown>) => Promise<{ name: string }>;
}) {
  const [name, setName] = useState(resource?.name ?? "");
  const [kind, setKind] = useState<BookingResourceKind>(resource?.kind ?? "room");
  const [assetId, setAssetId] = useState(resource?.assetId ?? NONE);
  const [capacity, setCapacity] = useState(resource?.capacity?.toString() ?? "");
  const [location, setLocation] = useState(resource?.location ?? "");
  const [description, setDescription] = useState(resource?.description ?? "");
  const [requiresApproval, setRequiresApproval] = useState(resource?.requiresApproval ?? false);
  const [min, setMin] = useState(resource?.minDurationMinutes?.toString() ?? "");
  const [max, setMax] = useState(resource?.maxDurationMinutes?.toString() ?? "");
  const [advance, setAdvance] = useState(resource?.maxAdvanceDays?.toString() ?? "");
  const [buffer, setBuffer] = useState(resource?.bufferMinutes.toString() ?? "0");
  const api = () => bookingsApi().resources;

  return (
    <HaccpDialog
      title={resource ? `Edit ${resource.name}` : "Add a bookable resource"}
      description="A room, piece of equipment or vehicle people can book. Rules left empty don't apply."
      submitLabel={resource ? "Save" : "Add"}
      disabled={!name.trim()}
      onClose={onClose}
      onSubmit={async () => {
        const fields = {
          name: name.trim(),
          kind,
          assetId: assetId === NONE ? null : assetId,
          capacity: capacity.trim() ? Math.round(Number(capacity)) : null,
          location: location.trim() || null,
          description: description.trim() || null,
          requiresApproval,
          minDurationMinutes: minutesOrNull(min),
          maxDurationMinutes: minutesOrNull(max),
          maxAdvanceDays: minutesOrNull(advance),
          bufferMinutes: Math.max(0, Math.round(Number(buffer) || 0)),
        };
        const saved = save
          ? await save(fields)
          : resource
            ? await unwrap(
                api()[":id"].$patch({
                  param: { slug, id: resource.id },
                  json: {
                    ...fields,
                    ...(assets.length ? {} : { assetId: undefined }),
                    expectedRevision: resource.revision,
                  },
                }),
              )
            : await unwrap(api().$post({ param: { slug }, json: fields }));
        return resource ? `${saved.name} saved` : `${saved.name} added`;
      }}
    >
      <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
        <Field>
          <FieldLabel htmlFor="resource-name">Name</FieldLabel>
          <Input id="resource-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
        </Field>
        <SelectField
          id="resource-kind"
          label="Type"
          value={kind}
          onChange={(v) => setKind(v as BookingResourceKind)}
          options={bookingResourceKinds.map((k) => [k, bookingResourceKindLabels[k]] as const)}
        />
      </div>
      {assets.length > 0 && (
        <SelectField
          id="resource-asset"
          label="Asset"
          value={assetId}
          onChange={(v) => {
            setAssetId(v);
            const asset = assets.find((a) => a.id === v);
            if (asset && !name.trim()) setName(asset.name);
          }}
          options={[
            [NONE, "Not in the asset register"] as const,
            ...assets.map((a) => [a.id, a.code ? `${a.name} (${a.code})` : a.name] as const),
          ]}
          description="Link it to the asset it is, so both registers stay in step."
        />
      )}
      <div className="grid gap-4 sm:grid-cols-[8rem_1fr]">
        <Field>
          <FieldLabel htmlFor="resource-capacity">Capacity</FieldLabel>
          <Input
            id="resource-capacity"
            type="number"
            min={1}
            value={capacity}
            onChange={(e) => setCapacity(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="resource-location">Location</FieldLabel>
          <Input
            id="resource-location"
            value={location}
            maxLength={200}
            onChange={(e) => setLocation(e.target.value)}
          />
        </Field>
      </div>
      <Field>
        <FieldLabel htmlFor="resource-description">Description</FieldLabel>
        <Textarea
          id="resource-description"
          value={description}
          maxLength={4000}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="resource-min">Shortest booking (minutes)</FieldLabel>
          <Input
            id="resource-min"
            type="number"
            min={1}
            value={min}
            onChange={(e) => setMin(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="resource-max">Longest booking (minutes)</FieldLabel>
          <Input
            id="resource-max"
            type="number"
            min={1}
            value={max}
            onChange={(e) => setMax(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="resource-advance">Bookable up to (days ahead)</FieldLabel>
          <Input
            id="resource-advance"
            type="number"
            min={1}
            value={advance}
            onChange={(e) => setAdvance(e.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="resource-buffer">Gap between bookings (minutes)</FieldLabel>
          <Input
            id="resource-buffer"
            type="number"
            min={0}
            value={buffer}
            onChange={(e) => setBuffer(e.target.value)}
          />
        </Field>
      </div>
      <Field orientation="horizontal">
        <Checkbox
          id="resource-approval"
          checked={requiresApproval}
          onCheckedChange={(checked) => setRequiresApproval(checked === true)}
        />
        <FieldLabel htmlFor="resource-approval">Bookings need a manager&apos;s approval</FieldLabel>
      </Field>
      <FieldDescription>
        Booking managers are exempt from the duration and window rules, never from overlaps or the gap.
      </FieldDescription>
    </HaccpDialog>
  );
}

// ─── Timeline ────────────────────────────────────────────────────────────────

/** Minutes per grid cell: half hours in a day, hours in a week. */
const SLOT = { day: 30, week: 60 } as const;
/** Pixel width of a cell. */
const CELL = { day: 28, week: 10 } as const;

/**
 * A row per resource, time across, for one day or one week in the workspace's zone. Bookings show
 * as blocks (pending ones dashed). Dragging across a row's free time, or clicking a cell, opens
 * the booking dialog for that resource and time; clicking a block opens the booking.
 */
export function BookingTimeline({
  slug,
  view,
  date,
  timeZone,
  resources,
  bookings,
  members,
  meetings,
  viewerId,
  canBook,
  canBookForOthers,
  onOpenBooking,
}: {
  slug: string;
  view: "day" | "week";
  /** The first day shown (`YYYY-MM-DD`). */
  date: string;
  timeZone: string;
  resources: readonly BookableResource[];
  bookings: readonly TimelineBooking[];
  members: readonly Person[];
  meetings?: readonly MeetingChoice[];
  viewerId: string;
  canBook: boolean;
  canBookForOthers: boolean;
  onOpenBooking?: (id: string) => void;
}) {
  const router = useRouter();
  const days = view === "day" ? 1 : 7;
  const slotMinutes = SLOT[view];
  const cell = CELL[view];
  const columns = useMemo(() => {
    // Real instants for each cell, so a day with a clock change has 23 or 25 hours.
    const cols: { start: number; dayStart: boolean; label: string | null }[] = [];
    for (let d = 0; d < days; d++) {
      const day = addDays(date, d);
      const start = zonedInstant(day, "00:00", timeZone).getTime();
      const end = zonedInstant(addDays(day, 1), "00:00", timeZone).getTime();
      for (let t = start, i = 0; t < end; t += slotMinutes * 60_000, i++) {
        const time = timeInZone(new Date(t), timeZone);
        const label =
          view === "day"
            ? time.endsWith(":00")
              ? time
              : null
            : i === 0
              ? new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", timeZone }).format(t)
              : time === "12:00"
                ? "12"
                : null;
        cols.push({ start: t, dayStart: i === 0, label });
      }
    }
    return cols;
  }, [date, days, slotMinutes, timeZone, view]);
  const rangeStart = columns[0]?.start ?? 0;
  const rangeEnd = (columns.at(-1)?.start ?? 0) + slotMinutes * 60_000;
  const width = columns.length * cell;
  const toX = (ms: number) => {
    // Position by column so clock changes line up with the labels.
    const clamped = Math.min(Math.max(ms, rangeStart), rangeEnd);
    const idx = columns.findIndex((c, i) => (columns[i + 1]?.start ?? rangeEnd) > clamped);
    if (idx < 0) return width;
    const col = columns[idx]!;
    return idx * cell + ((clamped - col.start) / (slotMinutes * 60_000)) * cell;
  };

  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Start the day view at 07:00, where most bookings are.
    if (view === "day" && scroller.current) scroller.current.scrollLeft = (7 * 60 * cell) / slotMinutes;
  }, [view, cell, slotMinutes, date]);

  const [drag, setDrag] = useState<{ resourceId: string; from: number; to: number } | null>(null);
  const [dialog, setDialog] = useState<{ resourceId: string; startsAt: string; endsAt: string } | null>(null);
  const colAt = (e: ReactPointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(columns.length - 1, Math.floor((e.clientX - rect.left) / cell)));
  };
  const finish = () => {
    if (!drag) return;
    const a = Math.min(drag.from, drag.to);
    const b = Math.max(drag.from, drag.to);
    // A click books an hour; a drag books what it covered.
    const end = a === b ? Math.min(a + 60 / slotMinutes, columns.length) : b + 1;
    setDialog({
      resourceId: drag.resourceId,
      startsAt: new Date(columns[a]!.start).toISOString(),
      endsAt: new Date(columns[end]?.start ?? rangeEnd).toISOString(),
    });
    setDrag(null);
  };

  if (!resources.length)
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
        Nothing to book here yet.
      </p>
    );

  return (
    <>
      <div className="flex overflow-hidden rounded-lg border">
        <div className="w-40 shrink-0 border-r bg-muted/30 sm:w-52">
          <div className="h-8 border-b" />
          {resources.map((r) => (
            <div
              key={r.id}
              className="flex h-12 flex-col justify-center border-b px-2 text-sm last:border-b-0"
            >
              <a
                href={`/${slug}/bookings/resources/${r.id}`}
                className="truncate font-medium hover:underline"
              >
                {r.name}
              </a>
              <span className="truncate text-xs text-muted-foreground">
                {[
                  r.capacity ? `${r.capacity} people` : null,
                  r.location,
                  r.requiresApproval ? "approval" : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || bookingResourceKindLabels[r.kind]}
              </span>
            </div>
          ))}
        </div>
        <div ref={scroller} className="min-w-0 flex-1 overflow-x-auto">
          <div style={{ width }} className="relative select-none">
            <div className="flex h-8 border-b text-[11px] text-muted-foreground">
              {columns.map((c) => (
                <div
                  key={c.start}
                  style={{ width: cell }}
                  className={cn("relative shrink-0", c.dayStart && "border-l border-foreground/20")}
                >
                  {c.label && <span className="absolute top-1.5 left-1 whitespace-nowrap">{c.label}</span>}
                </div>
              ))}
            </div>
            {resources.map((r) => {
              const rowBookings = bookings.filter((b) => b.resourceId === r.id);
              const selecting = drag?.resourceId === r.id;
              return (
                <div
                  key={r.id}
                  role="group"
                  aria-label={canBook ? `${r.name}: drag across free time to book it` : r.name}
                  className={cn("relative h-12 border-b last:border-b-0", canBook && "cursor-crosshair")}
                  onPointerDown={(e) => {
                    if (!canBook || e.button !== 0 || (e.target as HTMLElement).closest("[data-booking]"))
                      return;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    const col = colAt(e);
                    setDrag({ resourceId: r.id, from: col, to: col });
                  }}
                  onPointerMove={(e) => {
                    if (selecting) setDrag({ ...drag!, to: colAt(e) });
                  }}
                  onPointerUp={finish}
                  onPointerCancel={() => setDrag(null)}
                >
                  <div className="pointer-events-none absolute inset-0 flex">
                    {columns.map((c) => (
                      <div
                        key={c.start}
                        style={{ width: cell }}
                        className={cn(
                          "shrink-0",
                          c.dayStart
                            ? "border-l border-foreground/20"
                            : c.label && "border-l border-border/60",
                        )}
                      />
                    ))}
                  </div>
                  {selecting && (
                    <div
                      className="pointer-events-none absolute inset-y-1 rounded bg-primary/20 ring-1 ring-primary"
                      style={{
                        left: Math.min(drag!.from, drag!.to) * cell,
                        width: (Math.abs(drag!.to - drag!.from) + 1) * cell,
                      }}
                    />
                  )}
                  {rowBookings.map((b) => {
                    const left = toX(Date.parse(b.startsAt));
                    const right = toX(Date.parse(b.endsAt));
                    const mine = b.bookedBy === viewerId || b.createdBy === viewerId;
                    return (
                      <button
                        key={b.id}
                        type="button"
                        data-booking
                        title={`${b.title} · ${formatBookingTime(b.startsAt, b.endsAt, timeZone)}${b.bookedByName ? ` · ${b.bookedByName}` : ""}`}
                        onClick={() =>
                          onOpenBooking ? onOpenBooking(b.id) : router.push(`/${slug}/bookings/${b.id}`)
                        }
                        className={cn(
                          "absolute inset-y-1 overflow-hidden rounded border px-1.5 text-left text-xs leading-tight",
                          mine ? "border-primary/50 bg-primary/15" : "border-border bg-muted",
                          b.status === "pending" && "border-dashed",
                        )}
                        style={{ left, width: Math.max(4, right - left) }}
                      >
                        <span className="block truncate font-medium">{b.title}</span>
                        <span className="block truncate text-muted-foreground">
                          {b.status === "pending" ? "Awaiting approval" : (b.bookedByName ?? "")}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      {dialog && (
        <BookingDialog
          slug={slug}
          timeZone={timeZone}
          resources={resources}
          members={members}
          meetings={meetings}
          defaults={dialog}
          viewerId={viewerId}
          canBookForOthers={canBookForOthers}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  );
}
