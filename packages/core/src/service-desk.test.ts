import { describe, expect, it } from "vitest";
import { newId } from "./ids";
import {
  defaultServiceDeskTargets,
  serviceDeskClocks,
  serviceDeskPublicStatus,
  serviceDeskQueueSchema,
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
  });
});
