import { describe, expect, it } from "vitest";
import {
  canMoveFieldJob,
  describeNotification,
  dueFieldOccurrences,
  fieldDoubleBookings,
  fieldInstant,
  fieldJobScheduleSchema,
  fieldJobSignOffSchema,
  fieldWallClock,
  nextFieldOccurrence,
  notificationPath,
} from "./index";

const job = (
  id: string,
  start: string,
  end: string,
  technicianIds: string[],
  status = "scheduled" as const,
) => ({
  id,
  status,
  scheduledStart: start,
  scheduledEnd: end,
  technicianIds,
});

describe("field job status", () => {
  it("moves forward through the visit and is final once signed off or cancelled", () => {
    expect(canMoveFieldJob("unscheduled", "scheduled")).toBe(true);
    expect(canMoveFieldJob("scheduled", "on_site")).toBe(true);
    expect(canMoveFieldJob("unscheduled", "on_site")).toBe(false);
    expect(canMoveFieldJob("completed", "on_site")).toBe(true);
    expect(canMoveFieldJob("completed", "cancelled")).toBe(false);
    expect(canMoveFieldJob("signed_off", "on_site")).toBe(false);
    expect(canMoveFieldJob("cancelled", "scheduled")).toBe(false);
  });
});

describe("double bookings", () => {
  it("flags overlapping windows per technician, not touching ones or finished jobs", () => {
    const clashes = fieldDoubleBookings([
      job("a", "2026-12-08T09:00:00Z", "2026-12-08T11:00:00Z", ["t1", "t2"]),
      job("b", "2026-12-08T10:00:00Z", "2026-12-08T12:00:00Z", ["t1"]),
      job("c", "2026-12-08T11:00:00Z", "2026-12-08T12:00:00Z", ["t2"]),
      { ...job("d", "2026-12-08T09:30:00Z", "2026-12-08T10:30:00Z", ["t2"]), status: "completed" as const },
    ]);
    expect(clashes).toEqual([{ technicianId: "t1", jobIds: ["a", "b"] }]);
  });
});

describe("recurring occurrences", () => {
  it("steps by days, weeks and months", () => {
    expect(nextFieldOccurrence("2026-01-31", 1, "month")).toBe("2026-02-28");
    expect(nextFieldOccurrence("2026-12-08", 2, "week")).toBe("2026-12-22");
    expect(nextFieldOccurrence("2026-12-08", 3, "day")).toBe("2026-12-11");
  });

  it("generates what falls within the lead time, up to the end date", () => {
    const plan = { nextDueOn: "2026-12-01", every: 1, unit: "week" as const, endsOn: null, leadDays: 7 };
    expect(dueFieldOccurrences(plan, "2026-12-08")).toEqual({
      occurrences: ["2026-12-01", "2026-12-08", "2026-12-15"],
      next: "2026-12-22",
    });
    expect(dueFieldOccurrences({ ...plan, endsOn: "2026-12-10" }, "2026-12-08").occurrences).toEqual([
      "2026-12-01",
      "2026-12-08",
    ]);
    expect(dueFieldOccurrences({ ...plan, nextDueOn: "2027-01-01" }, "2026-12-08").occurrences).toEqual([]);
    expect(dueFieldOccurrences({ ...plan, every: 1, unit: "day" }, "2026-12-08", 3).occurrences).toHaveLength(
      3,
    );
  });
});

describe("wall clock", () => {
  it("converts between a zone's wall clock and instants, across a clock change", () => {
    expect(fieldInstant("2026-07-01", "09:30", "Europe/London").toISOString()).toBe(
      "2026-07-01T08:30:00.000Z",
    );
    expect(fieldInstant("2026-12-08", "09:30", "Europe/London").toISOString()).toBe(
      "2026-12-08T09:30:00.000Z",
    );
    expect(fieldWallClock("2026-07-01T08:30:00Z", "Europe/London")).toEqual({
      date: "2026-07-01",
      time: "09:30",
    });
    expect(fieldWallClock("2026-12-08T23:30:00Z", "Asia/Tokyo")).toEqual({
      date: "2026-12-09",
      time: "08:30",
    });
  });
});

describe("field job input", () => {
  it("needs both ends of a window, in order, and a technician", () => {
    const base = { expectedRevision: 1, technicianIds: ["0196a5a0-0000-7000-8000-000000000001"] };
    expect(
      fieldJobScheduleSchema.safeParse({
        ...base,
        scheduledStart: "2026-12-08T09:00:00Z",
        scheduledEnd: null,
      }).success,
    ).toBe(false);
    expect(
      fieldJobScheduleSchema.safeParse({
        ...base,
        scheduledStart: "2026-12-08T09:00:00Z",
        scheduledEnd: "2026-12-08T08:00:00Z",
      }).success,
    ).toBe(false);
    expect(
      fieldJobScheduleSchema.safeParse({
        ...base,
        technicianIds: [],
        scheduledStart: "2026-12-08T09:00:00Z",
        scheduledEnd: "2026-12-08T10:00:00Z",
      }).success,
    ).toBe(false);
    expect(
      fieldJobScheduleSchema.safeParse({ expectedRevision: 1, scheduledStart: null, scheduledEnd: null })
        .success,
    ).toBe(true);
  });

  it("takes a PNG signature only", () => {
    const sign = (signature: string) =>
      fieldJobSignOffSchema.safeParse({ expectedRevision: 1, signedName: "Sam", signature }).success;
    expect(sign("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==")).toBe(true);
    expect(sign("data:image/jpeg;base64,/9j/4AAQ")).toBe(false);
    expect(sign("data:image/png;base64,PHN2Zz4=")).toBe(false);
  });
});

describe("field job notifications", () => {
  it("link to the job and say what happened", () => {
    const data = { title: "FJ-1 Boiler", subjectId: "abc", snippet: "Tue 8 Dec 09:00–11:00" };
    expect(notificationPath({ type: "field_job_assigned", data })).toBe("/field-service/jobs/abc");
    expect(describeNotification("field_job_assigned", "Ada", data)).toBe(
      "Ada put you on FJ-1 Boiler (Tue 8 Dec 09:00–11:00)",
    );
    expect(describeNotification("field_job_rescheduled", "Ada", { ...data, stateName: "unassigned" })).toBe(
      "Ada took you off FJ-1 Boiler",
    );
    expect(describeNotification("field_job_signed_off", "Ada", { ...data, snippet: "Sam Reed" })).toBe(
      "FJ-1 Boiler was signed off by Sam Reed",
    );
  });
});
