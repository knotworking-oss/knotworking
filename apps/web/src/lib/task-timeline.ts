import {
  formatMinutes,
  priorityLabels,
  taskActivityFields,
  type Priority,
  type TaskActivityChange,
  type TaskActivityDetails,
  type TaskActivityField,
  type TaskActivitySource,
} from "@knotworking/core";

/**
 * The task's comment stream: comments interleaved with compact system entries built from
 * `task_events`, the way Linear and Asana show history beside the conversation.
 */

export type ActivityEvent = {
  id: string;
  actorId: string | null;
  source: TaskActivitySource;
  createdAt: string;
  details: TaskActivityDetails;
};

type FieldChanges = Partial<Record<TaskActivityField, TaskActivityChange>>;

/** One system entry: one event, or a run of rapid changes by the same actor merged into one. */
export type ActivityEntry = {
  kind: "activity";
  id: string;
  at: string;
  actorId: string | null;
  source: TaskActivitySource;
  /** The events in the entry, oldest first, with their field changes netted out. */
  events: ActivityEvent[];
};

export type TimelineEntry<C> = { kind: "comment"; id: string; at: string; comment: C } | ActivityEntry;

/** Consecutive changes by the same actor within this window read as one edit. */
export const ACTIVITY_BATCH_MS = 5 * 60_000;

/** Fields whose changes aren't worth a line in the stream (manual ordering). */
const quietFields: readonly TaskActivityField[] = ["sortOrder"];

/** Drops what the stream doesn't show: reordering, and edits that leave nothing after that. */
function visible(event: ActivityEvent): ActivityEvent | null {
  if (event.details.kind !== "updated") return event;
  const changes: FieldChanges = { ...event.details.changes };
  for (const field of quietFields) delete changes[field];
  if (Object.keys(changes).length === 0) return null;
  return { ...event, details: { kind: "updated", changes } };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Field changes across several `updated` events, netted: first `from`, last `to`, no-ops dropped. */
export function netChanges(events: ActivityEvent[]): FieldChanges {
  const net: FieldChanges = {};
  for (const event of events) {
    if (event.details.kind !== "updated") continue;
    for (const [field, change] of Object.entries(event.details.changes) as [
      TaskActivityField,
      TaskActivityChange,
    ][]) {
      net[field] = { from: net[field] ? net[field].from : change.from, to: change.to };
    }
  }
  for (const field of Object.keys(net) as TaskActivityField[]) {
    // The description change records only whether text exists, so any edit stays an edit.
    if (field !== "description" && same(net[field]!.from, net[field]!.to)) delete net[field];
  }
  return net;
}

const byTime = (a: { at: string; id: string }, b: { at: string; id: string }) =>
  a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Merges comments and activity into one stream, oldest first. Rapid consecutive changes by the
 * same actor and source batch into one entry, unless a comment falls between them. Creation and
 * deletion always stand alone.
 */
export function buildTimeline<C extends { id: string; createdAt: string }>(
  comments: C[],
  events: ActivityEvent[],
): TimelineEntry<C>[] {
  const items: TimelineEntry<C>[] = [
    ...comments.map((comment) => ({
      kind: "comment" as const,
      id: comment.id,
      at: comment.createdAt,
      comment,
    })),
    ...events.flatMap((event) => {
      const shown = visible(event);
      return shown
        ? [
            {
              kind: "activity" as const,
              id: shown.id,
              at: shown.createdAt,
              actorId: shown.actorId,
              source: shown.source,
              events: [shown],
            },
          ]
        : [];
    }),
  ].sort(byTime);

  const out: TimelineEntry<C>[] = [];
  for (const item of items) {
    const previous = out.at(-1);
    if (
      item.kind === "activity" &&
      previous?.kind === "activity" &&
      previous.actorId === item.actorId &&
      previous.source === item.source &&
      standsAlone(previous.events[0]!) === false &&
      standsAlone(item.events[0]!) === false &&
      Date.parse(item.at) - Date.parse(previous.events.at(-1)!.createdAt) <= ACTIVITY_BATCH_MS
    ) {
      out[out.length - 1] = { ...previous, at: item.at, events: [...previous.events, ...item.events] };
      continue;
    }
    out.push(item);
  }
  // A batch whose edits cancel out (a status changed and changed back) says nothing.
  return out.filter((entry) => entry.kind === "comment" || describeEntry(entry).length > 0);
}

const standsAlone = (event: ActivityEvent) =>
  event.details.kind === "created" || event.details.kind === "deleted";

/** Names for the ids an activity line mentions, resolved from the workspace snapshot. */
export type ActivityNames = {
  state: (id: string) => string | undefined;
  user: (id: string) => string | undefined;
  project: (id: string) => string | undefined;
  milestone: (id: string) => string | undefined;
  section: (id: string) => string | undefined;
  team: (id: string) => string | undefined;
  label: (id: string) => string | undefined;
  task: (id: string) => string | undefined;
  cycle: (id: string) => string | undefined;
  date: (value: string) => string;
};

/** One rendered part of an entry: the summary words, with an optional detail line. */
export type ActivityLine = { field: string; text: string };

const quote = (text: string | undefined, fallback: string) => (text ? `“${text}”` : fallback);

function describeField(field: TaskActivityField, change: TaskActivityChange, names: ActivityNames) {
  const from = change.from as string | number | null;
  const to = change.to as string | number | null;
  const name = (resolve: (id: string) => string | undefined, id: string | number | null, missing: string) =>
    id === null ? null : (resolve(String(id)) ?? missing);
  switch (field) {
    case "title":
      return `renamed the task to ${quote(String(to ?? ""), "an empty title")}`;
    case "description":
      return change.to ? "updated the description" : "cleared the description";
    case "stateId":
      return `changed status from ${name(names.state, from, "a removed state") ?? "none"} to ${name(names.state, to, "a removed state") ?? "none"}`;
    case "priority":
      return to === 0 || to === null
        ? "removed the priority"
        : `set priority to ${priorityLabels[to as Priority] ?? to}`;
    case "assigneeId":
      return to === null
        ? `unassigned ${name(names.user, from, "a former member") ?? ""}`.trim()
        : `assigned to ${name(names.user, to, "a former member")}`;
    case "teamId":
      return `moved the task to ${name(names.team, to, "another team")}`;
    case "projectId":
      return to === null
        ? `removed the task from ${name(names.project, from, "a deleted project")}`
        : `moved the task to ${name(names.project, to, "a project")}`;
    case "milestoneId":
      return to === null
        ? `removed the milestone ${name(names.milestone, from, "") ?? ""}`.trim()
        : `set the milestone to ${name(names.milestone, to, "a milestone")}`;
    case "sectionId":
      return to === null
        ? `removed the section ${name(names.section, from, "") ?? ""}`.trim()
        : `moved the task to section ${name(names.section, to, "a section")}`;
    case "parentId":
      return to === null
        ? "made the task top level"
        : `made the task a subtask of ${quote(names.task(String(to)), "another task")}`;
    case "startDate":
      return to === null ? "removed the start date" : `set the start date to ${names.date(String(to))}`;
    case "dueDate":
      return to === null ? "removed the due date" : `set the due date to ${names.date(String(to))}`;
    case "estimateMinutes":
      return to === null ? "removed the estimate" : `set the estimate to ${formatMinutes(Number(to))}`;
    case "labelIds": {
      const before = (change.from as string[] | null) ?? [];
      const after = (change.to as string[] | null) ?? [];
      const list = (ids: string[]) =>
        new Intl.ListFormat("en", { type: "conjunction" }).format(
          ids.map((id) => names.label(id) ?? "a deleted label"),
        );
      const added = after.filter((id) => !before.includes(id));
      const removed = before.filter((id) => !after.includes(id));
      return [
        added.length ? `added ${added.length === 1 ? "label" : "labels"} ${list(added)}` : null,
        removed.length ? `removed ${removed.length === 1 ? "label" : "labels"} ${list(removed)}` : null,
      ]
        .filter(Boolean)
        .join(" and ");
    }
    case "sortOrder":
      return "";
  }
}

function describeEvent(details: TaskActivityDetails, names: ActivityNames, taskId?: string): string {
  const other = (a: string, b: string) => (a === taskId ? b : a);
  switch (details.kind) {
    case "created":
      return "created the task";
    case "deleted":
      return "deleted the task";
    case "updated":
      return "";
    case "cycle_changed":
      return details.rollover
        ? `rolled the task into ${quote(details.to ? names.cycle(details.to) : undefined, "the current cycle")}`
        : details.to
          ? `moved the task to ${quote(names.cycle(details.to), "a cycle")}`
          : "returned the task to the backlog";
    case "dependency_added":
    case "dependency_removed": {
      const blocked = details.blockedTaskId === taskId;
      const counterpart = quote(
        names.task(blocked ? details.blockingTaskId : details.blockedTaskId),
        "another task",
      );
      if (details.kind === "dependency_added")
        return blocked
          ? `marked the task as blocked by ${counterpart}`
          : `marked the task as blocking ${counterpart}`;
      return blocked ? `removed the block by ${counterpart}` : `removed the block on ${counterpart}`;
    }
    case "link_added":
    case "link_removed": {
      const counterpart = quote(names.task(other(details.fromTaskId, details.toTaskId)), "another task");
      if (details.link === "related")
        return details.kind === "link_added"
          ? `related the task to ${counterpart}`
          : `removed the relation to ${counterpart}`;
      if (details.kind === "link_removed") return `removed the duplicate link with ${counterpart}`;
      return details.fromTaskId === taskId
        ? `marked the task as a duplicate of ${counterpart}`
        : `marked ${counterpart} as a duplicate of this task`;
    }
  }
}

/**
 * The lines of an entry, in field order: one per changed field (netted across the batch) and one
 * per other event. The first line is the summary; the rest show when the entry is expanded.
 */
export function describeEntry(entry: ActivityEntry, names?: ActivityNames, taskId?: string): ActivityLine[] {
  const resolve = names ?? nullNames;
  const lines: ActivityLine[] = [];
  const net = netChanges(entry.events);
  for (const field of taskActivityFields) {
    const change = net[field];
    if (!change) continue;
    const text = describeField(field, change, resolve);
    if (text) lines.push({ field, text });
  }
  for (const event of entry.events) {
    if (event.details.kind === "updated") continue;
    lines.push({ field: event.details.kind, text: describeEvent(event.details, resolve, taskId) });
  }
  return lines;
}

const nullNames: ActivityNames = {
  state: () => undefined,
  user: () => undefined,
  project: () => undefined,
  milestone: () => undefined,
  section: () => undefined,
  team: () => undefined,
  label: () => undefined,
  task: () => undefined,
  cycle: () => undefined,
  date: (value) => value,
};

/** Who an entry is by: the member, or what made the change when no one did. */
export function activityActor(
  entry: Pick<ActivityEntry, "actorId" | "source">,
  userName: (id: string) => string | undefined,
) {
  if (entry.source === "automation") return "Automation";
  const name = entry.actorId ? userName(entry.actorId) : undefined;
  if (name) return name;
  if (entry.source === "form") return "Intake form";
  if (entry.source === "email") return "Inbound email";
  if (entry.source === "internal") return "Knotworking";
  return "Former member";
}
