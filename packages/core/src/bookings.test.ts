import { describe, expect, it } from "vitest";
import {
  bookingCreateSchema,
  bookingFreeSlotsQuerySchema,
  bookingResourceCreateSchema,
  bookingRuleProblem,
  bookingsClash,
  formatBookingMinutes,
  freeBookingSlots,
  timeInZone,
  zonedInstant,
} from "./bookings";

const at = (iso: string) => new Date(iso);
const span = (from: string, to: string) => ({ startsAt: at(from), endsAt: at(to) });

describe("booking schemas", () => {
  it("needs instants with an offset and an end after the start", () => {
    const base = { resourceId: "3f1c2a4e-8b7d-4c6e-9a0f-1b2c3d4e5f60", title: "Standup" };
    expect(
      bookingCreateSchema.safeParse({
        ...base,
        startsAt: "2026-12-08T09:00:00Z",
        endsAt: "2026-12-08T09:30:00+00:00",
      }).success,
    ).toBe(true);
    expect(
      bookingCreateSchema.safeParse({
        ...base,
        startsAt: "2026-12-08T09:00:00",
        endsAt: "2026-12-08T10:00:00",
      }).success,
    ).toBe(false);
    expect(
      bookingCreateSchema.safeParse({
        ...base,
        startsAt: "2026-12-08T10:00:00Z",
        endsAt: "2026-12-08T10:00:00Z",
      }).success,
    ).toBe(false);
  });

  it("keeps a resource's shortest booking no longer than its longest", () => {
    expect(
      bookingResourceCreateSchema.safeParse({
        name: "Van",
        kind: "vehicle",
        minDurationMinutes: 120,
        maxDurationMinutes: 60,
      }).success,
    ).toBe(false);
    const ok = bookingResourceCreateSchema.parse({ name: " Board room ", kind: "room", location: "" });
    expect(ok).toMatchObject({
      name: "Board room",
      location: null,
      requiresApproval: false,
      bufferMinutes: 0,
    });
  });

  it("limits free-slot searches to 31 days", () => {
    const query = { durationMinutes: "30", from: "2026-12-01T00:00:00Z" };
    expect(bookingFreeSlotsQuerySchema.safeParse({ ...query, to: "2026-12-31T00:00:00Z" }).success).toBe(
      true,
    );
    expect(bookingFreeSlotsQuerySchema.safeParse({ ...query, to: "2027-01-15T00:00:00Z" }).success).toBe(
      false,
    );
  });
});

describe("booking rules", () => {
  const now = at("2026-12-08T08:00:00Z");
  const rules = { minDurationMinutes: 30, maxDurationMinutes: 240, maxAdvanceDays: 14 };

  it("checks duration, window and the past", () => {
    expect(bookingRuleProblem(rules, span("2026-12-08T09:00:00Z", "2026-12-08T10:00:00Z"), now)).toBeNull();
    expect(bookingRuleProblem(rules, span("2026-12-08T09:00:00Z", "2026-12-08T09:15:00Z"), now)?.code).toBe(
      "too_short",
    );
    expect(bookingRuleProblem(rules, span("2026-12-08T09:00:00Z", "2026-12-08T14:00:00Z"), now)?.code).toBe(
      "too_long",
    );
    expect(bookingRuleProblem(rules, span("2026-12-23T09:00:00Z", "2026-12-23T10:00:00Z"), now)?.code).toBe(
      "too_far_ahead",
    );
    expect(bookingRuleProblem(rules, span("2026-12-08T07:00:00Z", "2026-12-08T09:00:00Z"), now)?.code).toBe(
      "in_the_past",
    );
    // Within the grace period is fine.
    expect(bookingRuleProblem(rules, span("2026-12-08T07:58:00Z", "2026-12-08T09:00:00Z"), now)).toBeNull();
  });

  it("lets managers past the rules but never past 31 days", () => {
    expect(
      bookingRuleProblem(rules, span("2026-12-01T07:00:00Z", "2026-12-02T09:00:00Z"), now, true),
    ).toBeNull();
    expect(
      bookingRuleProblem(rules, span("2026-12-01T00:00:00Z", "2027-01-05T00:00:00Z"), now, true)?.code,
    ).toBe("too_long");
  });

  it("words durations", () => {
    expect(formatBookingMinutes(45)).toBe("45 minutes");
    expect(formatBookingMinutes(60)).toBe("1 hour");
    expect(formatBookingMinutes(90)).toBe("1 hour 30 minutes");
    expect(formatBookingMinutes(2880)).toBe("2 days");
  });
});

describe("overlap and free slots", () => {
  it("treats touching bookings as free unless there is a buffer", () => {
    const a = span("2026-12-08T09:00:00Z", "2026-12-08T10:00:00Z");
    const b = span("2026-12-08T10:00:00Z", "2026-12-08T11:00:00Z");
    expect(bookingsClash(a, b)).toBe(false);
    expect(bookingsClash(a, b, 15)).toBe(true);
    expect(bookingsClash(a, span("2026-12-08T09:30:00Z", "2026-12-08T09:45:00Z"))).toBe(true);
  });

  it("finds free stretches between bookings, keeping the buffer", () => {
    const busy = [
      span("2026-12-08T10:00:00Z", "2026-12-08T11:00:00Z"),
      span("2026-12-08T09:00:00Z", "2026-12-08T09:30:00Z"),
      span("2026-12-08T13:00:00Z", "2026-12-08T17:00:00Z"),
    ];
    const range = { from: at("2026-12-08T08:00:00Z"), to: at("2026-12-08T18:00:00Z") };
    const iso = (slots: { startsAt: Date; endsAt: Date }[]) =>
      slots.map((s) => [s.startsAt.toISOString().slice(11, 16), s.endsAt.toISOString().slice(11, 16)]);
    expect(iso(freeBookingSlots(busy, range, 30))).toEqual([
      ["08:00", "09:00"],
      ["09:30", "10:00"],
      ["11:00", "13:00"],
      ["17:00", "18:00"],
    ]);
    // A 15-minute buffer leaves no room between 09:30 and 10:00, and aligns starts to the quarter hour.
    expect(iso(freeBookingSlots(busy, range, 30, 15))).toEqual([
      ["08:00", "08:45"],
      ["11:15", "12:45"],
      ["17:15", "18:00"],
    ]);
    expect(iso(freeBookingSlots(busy, range, 180))).toEqual([]);
  });
});

describe("zoned times", () => {
  it("turns a local time into an instant across daylight-saving changes", () => {
    expect(zonedInstant("2026-07-01", "09:00", "Europe/London").toISOString()).toBe(
      "2026-07-01T08:00:00.000Z",
    );
    expect(zonedInstant("2026-12-01", "09:00", "Europe/London").toISOString()).toBe(
      "2026-12-01T09:00:00.000Z",
    );
    // 01:30 doesn't exist on 29 March 2026 in London: it moves on by the hour skipped.
    expect(zonedInstant("2026-03-29", "01:30", "Europe/London").toISOString()).toBe(
      "2026-03-29T01:30:00.000Z",
    );
    // 01:30 happens twice on 25 October 2026: the first.
    expect(zonedInstant("2026-10-25", "01:30", "Europe/London").toISOString()).toBe(
      "2026-10-25T00:30:00.000Z",
    );
    expect(zonedInstant("2026-12-08", "09:00", "America/New_York").toISOString()).toBe(
      "2026-12-08T14:00:00.000Z",
    );
    expect(timeInZone("2026-07-01T08:00:00Z", "Europe/London")).toBe("09:00");
  });
});
