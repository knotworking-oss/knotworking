import { describe, expect, it } from "vitest";
import { newId } from "./ids";
import {
  defaultServiceDeskSchedule,
  defaultServiceDeskTargets,
  SERVICE_DESK_REPLY_MARKER,
  serviceDeskClocks,
  serviceDeskPublicStatus,
  serviceDeskPublicTicketStatus,
  serviceDeskQueueSchema,
  serviceDeskScheduleSchema,
  serviceDeskWorkingMs,
  stripQuotedReply,
  type ServiceDeskSchedule,
} from "./service-desk";

const createdAt = new Date("2026-03-01T09:00:00Z");
const at = (minutes: number) => new Date(createdAt.getTime() + minutes * 60_000);
const clocks = (input: Partial<Parameters<typeof serviceDeskClocks>[0]>) =>
  serviceDeskClocks({
    targets: defaultServiceDeskTargets,
    priority: 1,
    createdAt,
    firstRespondedAt: null,
    resolvedAt: null,
    now: at(0),
    ...input,
  });

describe("serviceDeskClocks", () => {
  it("derives due times from the current priority's targets", () => {
    const urgent = clocks({ now: at(10) });
    expect(urgent.firstResponse).toEqual({ dueAt: at(60).toISOString(), state: "on_track" });
    expect(urgent.resolution).toEqual({ dueAt: at(480).toISOString(), state: "on_track" });
    expect(clocks({ priority: 4, now: at(10) }).firstResponse.dueAt).toBe(at(24 * 60).toISOString());
  });

  it("is at risk in the last quarter of a target and breached after it", () => {
    expect(clocks({ now: at(44) }).firstResponse.state).toBe("on_track");
    expect(clocks({ now: at(45) }).firstResponse.state).toBe("at_risk");
    expect(clocks({ now: at(60) }).firstResponse.state).toBe("at_risk");
    expect(clocks({ now: at(61) }).firstResponse.state).toBe("breached");
  });

  it("stops the clock when the target is met, on time or late", () => {
    expect(clocks({ firstRespondedAt: at(59), now: at(600) }).firstResponse.state).toBe("met");
    expect(clocks({ firstRespondedAt: at(61), now: at(600) }).firstResponse.state).toBe("breached");
    expect(clocks({ resolvedAt: at(100), now: at(600) }).resolution.state).toBe("met");
    // Declined or closed without a reply: no response was owed.
    expect(clocks({ resolvedAt: at(30), now: at(600) }).firstResponse.state).toBe("none");
    expect(clocks({ resolvedAt: at(100), now: at(600) }).firstResponse.state).toBe("breached");
  });

  it("has no clock for a priority without a target", () => {
    expect(clocks({ priority: 0 }).resolution).toEqual({ dueAt: null, state: "none" });
    expect(clocks({ priority: 0, resolvedAt: at(5) }).resolution).toEqual({ dueAt: null, state: "met" });
  });
});

describe("business hours and pauses", () => {
  // Monday 2 March 2026, 09:00 in London (GMT): office hours Monday to Friday, 09:00–17:00.
  const office = defaultServiceDeskSchedule("Europe/London");
  const monday = new Date("2026-03-02T09:00:00Z");
  const iso = (s: string) => new Date(s).toISOString();
  const run = (input: Partial<Parameters<typeof serviceDeskClocks>[0]>) =>
    serviceDeskClocks({
      targets: defaultServiceDeskTargets,
      priority: 1,
      createdAt: monday,
      firstRespondedAt: null,
      resolvedAt: null,
      now: monday,
      schedule: office,
      ...input,
    });

  it("counts targets in open hours, over nights, weekends and closed dates", () => {
    // Urgent: response in 1 hour, resolution in 8 hours: a whole working day.
    expect(run({}).firstResponse.dueAt).toBe(iso("2026-03-02T10:00:00Z"));
    expect(run({}).resolution.dueAt).toBe(iso("2026-03-02T17:00:00Z"));
    // Opened Friday at 16:30: half an hour on Friday, half an hour on Monday.
    const friday = new Date("2026-03-06T16:30:00Z");
    expect(run({ createdAt: friday, now: friday }).firstResponse.dueAt).toBe(iso("2026-03-09T09:30:00Z"));
    // Opened on Saturday: the clock starts on Monday morning.
    const saturday = new Date("2026-03-07T12:00:00Z");
    expect(run({ createdAt: saturday, now: saturday }).firstResponse.dueAt).toBe(iso("2026-03-09T10:00:00Z"));
    const holiday = { ...office, closedDates: ["2026-03-09"] };
    expect(run({ createdAt: friday, now: friday, schedule: holiday }).firstResponse.dueAt).toBe(
      iso("2026-03-10T09:30:00Z"),
    );
  });

  it("follows the queue's time zone across a clock change", () => {
    // London moves to BST on Sunday 29 March 2026: 09:00 local is 08:00 UTC from then on.
    const friday = new Date("2026-03-27T16:30:00Z");
    expect(run({ createdAt: friday, now: friday }).firstResponse.dueAt).toBe(iso("2026-03-30T08:30:00Z"));
    const tokyo: ServiceDeskSchedule = { ...office, timezone: "Asia/Tokyo" };
    // 09:00 UTC is 18:00 in Tokyo: the clock starts at 09:00 Tokyo time (00:00 UTC) the next day.
    expect(run({ schedule: tokyo }).firstResponse.dueAt).toBe(iso("2026-03-03T01:00:00Z"));
  });

  it("is at risk on a quarter of the working time left, and breached after it", () => {
    // Resolution due at 17:00 Monday; at risk from 15:00.
    expect(run({ now: new Date("2026-03-02T14:59:00Z") }).resolution.state).toBe("on_track");
    expect(run({ now: new Date("2026-03-02T15:00:00Z") }).resolution.state).toBe("at_risk");
    expect(run({ now: new Date("2026-03-02T17:01:00Z") }).resolution.state).toBe("breached");
    expect(
      serviceDeskWorkingMs(office, new Date("2026-03-06T16:00:00Z"), new Date("2026-03-09T10:00:00Z")),
    ).toBe(2 * 3_600_000);
  });

  it("pauses the resolution clock while waiting on the requester", () => {
    const pauses = [
      { startedAt: new Date("2026-03-02T10:00:00Z"), endedAt: new Date("2026-03-02T12:00:00Z") },
    ];
    const noon = new Date("2026-03-02T12:00:00Z");
    const paused = run({ pauses, now: noon });
    expect(paused.resolution.dueAt).toBe(iso("2026-03-03T11:00:00Z"));
    // The first response never pauses.
    expect(paused.firstResponse.dueAt).toBe(iso("2026-03-02T10:00:00Z"));
    // Still waiting: the pause runs until now, so the due time moves with it.
    const open = [{ startedAt: new Date("2026-03-02T10:00:00Z"), endedAt: null }];
    expect(run({ pauses: open, now: new Date("2026-03-02T16:00:00Z") }).resolution.dueAt).toBe(
      iso("2026-03-03T15:00:00Z"),
    );
    // Calendar time pauses too, and a pause after the due time doesn't move it.
    const calendar = run({ schedule: null, pauses, now: noon });
    expect(calendar.resolution.dueAt).toBe(iso("2026-03-02T19:00:00Z"));
    const late = [{ startedAt: new Date("2026-03-02T20:00:00Z"), endedAt: null }];
    expect(run({ schedule: null, pauses: late, now: new Date("2026-03-03T09:00:00Z") }).resolution).toEqual({
      dueAt: iso("2026-03-02T17:00:00Z"),
      state: "breached",
    });
  });

  it("validates schedules", () => {
    expect(serviceDeskScheduleSchema.safeParse(office).success).toBe(true);
    const closedAllWeek = {
      ...office,
      week: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
    };
    expect(serviceDeskScheduleSchema.safeParse(closedAllWeek).success).toBe(false);
    const backwards = { ...office, week: { ...office.week, mon: [{ start: "17:00", end: "09:00" }] } };
    expect(serviceDeskScheduleSchema.safeParse(backwards).success).toBe(false);
    const overlapping = {
      ...office,
      week: {
        ...office.week,
        mon: [
          { start: "09:00", end: "13:00" },
          { start: "12:00", end: "17:00" },
        ],
      },
    };
    expect(serviceDeskScheduleSchema.safeParse(overlapping).success).toBe(false);
    const allDay = { ...office, week: { ...office.week, sat: [{ start: "00:00", end: "24:00" }] } };
    expect(serviceDeskScheduleSchema.safeParse(allDay).success).toBe(true);
    expect(serviceDeskScheduleSchema.safeParse({ ...office, timezone: "Mars/Olympus" }).success).toBe(false);
  });
});

describe("email replies", () => {
  it("keeps only the requester's new text", () => {
    expect(
      stripQuotedReply(`Thanks, that worked.\n\n${SERVICE_DESK_REPLY_MARKER}\nHello,\nWe are on it.`),
    ).toBe("Thanks, that worked.");
    expect(
      stripQuotedReply(
        "Still broken.\n\nOn Mon, 2 Mar 2026 at 10:00, Support <support@example.com> wrote:\n> Try again",
      ),
    ).toBe("Still broken.");
    expect(
      stripQuotedReply("Fine\nOn Mon, 2 Mar 2026, Support\n<support@example.com> wrote:\n> quoted"),
    ).toBe("Fine");
    expect(
      stripQuotedReply(
        "See below\n\nFrom: Support <support@example.com>\nSent: Monday\nTo: me\nSubject: Re: Help\n\nOld text",
      ),
    ).toBe("See below");
    expect(stripQuotedReply("Yes\n-----Original Message-----\nold")).toBe("Yes");
    expect(stripQuotedReply("Answer inline:\n> question?\nYes.\n\n> trailing quote")).toBe(
      "Answer inline:\n> question?\nYes.",
    );
    expect(stripQuotedReply("Thanks\n-- \nRobin\nSent from my phone")).toBe("Thanks");
    // Nothing new: keep it all rather than lose the message.
    expect(stripQuotedReply("> only a quote")).toBe("> only a quote");
  });
});

describe("service desk schemas and status", () => {
  it("bounds targets and maps workflow categories for requesters", () => {
    const queue = {
      name: "Support",
      teamId: newId(),
      enabled: true,
      targets: defaultServiceDeskTargets,
    };
    expect(serviceDeskQueueSchema.safeParse(queue).success).toBe(true);
    const tooLong = {
      ...defaultServiceDeskTargets,
      low: { firstResponseMinutes: 525_601, resolutionMinutes: null },
    };
    expect(serviceDeskQueueSchema.safeParse({ ...queue, targets: tooLong }).success).toBe(false);
    expect(
      ["triage", "backlog", "unstarted", "started", "completed", "canceled"].map(serviceDeskPublicStatus),
    ).toEqual(["received", "received", "received", "in_progress", "resolved", "closed"]);
    expect(serviceDeskPublicTicketStatus("started", true)).toBe("waiting");
    expect(serviceDeskPublicTicketStatus("completed", true)).toBe("resolved");
  });

  it("limits reply addresses to room for the thread reference", () => {
    const queue = { name: "Support", teamId: newId(), enabled: true, targets: defaultServiceDeskTargets };
    const ok = (replyAddress: string) => serviceDeskQueueSchema.safeParse({ ...queue, replyAddress }).success;
    expect(ok("support@example.com")).toBe(true);
    expect(ok("a".repeat(19) + "@example.com")).toBe(true);
    expect(ok("a".repeat(20) + "@example.com")).toBe(false);
    expect(ok("help+desk@example.com")).toBe(false);
  });
});
