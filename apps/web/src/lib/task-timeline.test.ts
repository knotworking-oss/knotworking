import { describe, expect, it } from "vitest";
import {
  activityActor,
  buildTimeline,
  describeEntry,
  type ActivityEntry,
  type ActivityEvent,
  type ActivityNames,
} from "./task-timeline";

const ada = "00000000-0000-7000-8000-00000000000a";
const bo = "00000000-0000-7000-8000-00000000000b";
let seq = 0;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 9, minute)).toISOString();
const event = (minute: number, details: ActivityEvent["details"], extra: Partial<ActivityEvent> = {}) => ({
  id: `00000000-0000-7000-8000-${String(++seq).padStart(12, "0")}`,
  actorId: ada,
  source: "session" as const,
  createdAt: at(minute),
  details,
  ...extra,
});
const comment = (minute: number, id = `c${minute}`) => ({ id, createdAt: at(minute) });
const names: ActivityNames = {
  state: (id) => ({ todo: "Todo", doing: "In Progress", done: "Done" })[id],
  user: (id) => (id === ada ? "Ada" : id === bo ? "Bo" : undefined),
  project: (id) => (id === "p1" ? "Launch" : undefined),
  milestone: () => undefined,
  section: () => undefined,
  team: () => undefined,
  label: (id) => ({ l1: "Bug", l2: "Urgent" })[id],
  task: (id) => (id === "t2" ? "Write copy" : undefined),
  cycle: () => undefined,
  date: (value) => value.split("-").reverse().join("/"),
};
const text = (entry: unknown) => describeEntry(entry as ActivityEntry, names, "t1").map((line) => line.text);

describe("task timeline", () => {
  it("interleaves comments and activity oldest first", () => {
    const timeline = buildTimeline(
      [comment(5), comment(30)],
      [
        event(40, { kind: "updated", changes: { priority: { from: 0, to: 2 } } }),
        event(0, { kind: "created" }),
      ],
    );
    expect(timeline.map((item) => item.kind)).toEqual(["activity", "comment", "comment", "activity"]);
    expect(text(timeline[3])).toEqual(["set priority to High"]);
  });

  it("batches rapid changes by one actor and nets them out", () => {
    const timeline = buildTimeline(
      [],
      [
        event(1, { kind: "updated", changes: { stateId: { from: "todo", to: "doing" } } }),
        event(2, { kind: "updated", changes: { assigneeId: { from: null, to: bo } } }),
        event(3, { kind: "updated", changes: { stateId: { from: "doing", to: "done" } } }),
        event(4, { kind: "updated", changes: { labelIds: { from: ["l1"], to: ["l2"] } } }),
      ],
    );
    expect(timeline).toHaveLength(1);
    expect(text(timeline[0])).toEqual([
      "changed status from Todo to Done",
      "assigned to Bo",
      "added label Urgent and removed label Bug",
    ]);
  });

  it("splits batches by actor, source, time gap, comments and creation", () => {
    const change = { kind: "updated", changes: { priority: { from: 0, to: 1 } } } as const;
    const timeline = buildTimeline(
      [comment(12)],
      [
        event(0, { kind: "created" }),
        event(1, change),
        event(2, change, { actorId: bo }),
        event(3, change, { actorId: null, source: "automation" }),
        event(10, change, { actorId: null, source: "automation" }),
        event(11, change, { actorId: null, source: "automation" }),
        event(13, change, { actorId: null, source: "automation" }),
      ],
    );
    expect(timeline.map((item) => (item.kind === "activity" ? item.events.length : "comment"))).toEqual([
      1,
      1,
      1,
      1,
      2,
      "comment",
      1,
    ]);
  });

  it("drops reordering and batches whose edits cancel out", () => {
    const timeline = buildTimeline(
      [],
      [
        event(0, { kind: "updated", changes: { sortOrder: { from: "a", to: "b" } } }),
        event(20, { kind: "updated", changes: { stateId: { from: "todo", to: "doing" } } }),
        event(21, { kind: "updated", changes: { stateId: { from: "doing", to: "todo" } } }),
      ],
    );
    expect(timeline).toEqual([]);
  });

  it("describes relations from this task's side and names who acted", () => {
    const [entry] = buildTimeline(
      [],
      [
        event(0, { kind: "dependency_added", blockingTaskId: "t2", blockedTaskId: "t1" }),
        event(1, { kind: "link_added", link: "duplicate_of", fromTaskId: "t1", toTaskId: "t2" }),
        event(2, { kind: "updated", changes: { dueDate: { from: null, to: "2026-12-24" } } }),
        event(3, { kind: "updated", changes: { projectId: { from: "p1", to: null } } }),
      ],
    );
    expect(text(entry)).toEqual([
      "removed the task from Launch",
      "set the due date to 24/12/2026",
      "marked the task as blocked by “Write copy”",
      "marked the task as a duplicate of “Write copy”",
    ]);
    expect(activityActor({ actorId: null, source: "automation" }, names.user)).toBe("Automation");
    expect(activityActor({ actorId: null, source: "form" }, names.user)).toBe("Intake form");
    expect(activityActor({ actorId: ada, source: "token" }, names.user)).toBe("Ada");
  });
});
