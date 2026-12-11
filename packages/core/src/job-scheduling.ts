import { z } from "zod";
import {
  DEFAULT_DAY_START_MINUTE,
  MINUTES_PER_DAY,
  shiftWindows,
  type LineShift,
} from "./production-scheduling";
import type { WorkingCalendar } from "./production-calendar";
import type { JobCardStatus } from "./routings";
import { isIsoDateInRange } from "./sops";
import { addDays, facilityIdsQuery } from "./stock";

const day = z.iso.date().refine(isIsoDateInRange);
const range = { from: day, to: day, facilityIds: facilityIdsQuery };
const validRange = ({ from, to }: { from: string; to: string }) => to >= from && to <= addDays(from, 30);

export const jobSchedulePreviewSchema = z.object(range).strict().refine(validRange, "Choose up to 31 days");
export const jobScheduleApplySchema = z
  .object({ ...range, revision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict()
  .refine(validRange, "Choose up to 31 days");
export type JobScheduleRange = z.infer<typeof jobSchedulePreviewSchema>;

interface PlanningCard {
  id: string;
  name: string;
  batchId: string;
  batchCode: string;
  position: number;
  plannedOn: string;
  batchOpen: boolean;
  centreId: string;
  lineId: string | null;
  status: JobCardStatus;
  scheduledOn: string | null;
  minutes: number;
}

interface PlanningCentre {
  id: string;
  code: string;
  hoursPerDay: number;
  stations: number;
  active: boolean;
}

interface PlanningLine {
  id: string;
  active: boolean;
  hoursPerDay: number;
  shifts: readonly LineShift[];
}

type Interval = { start: number; end: number };
type Station = { occupied: Interval[]; used: Map<string, number> };
const units = (minutes: number) => Math.round(minutes * 100);
const dayStart = (date: string) => (Date.parse(date) / 60_000) * 100;

export const workCentreStationMinutes = (centre: Pick<PlanningCentre, "hoursPerDay" | "active">) =>
  centre.active ? Math.round(centre.hoursPerDay * 6000) / 100 : 0;

/** Plans at day granularity. In-memory station slots prove capacity but are never stored. */
export function planJobSchedule(
  range: JobScheduleRange,
  cards: readonly PlanningCard[],
  centres: readonly PlanningCentre[],
  lines: readonly PlanningLine[],
  calendar: WorkingCalendar,
) {
  const centreById = new Map(centres.map((c) => [c.id, c]));
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const stationsByCentre = new Map<string, Station[]>();
  const assignment = (card: PlanningCard, day: string | null) => ({
    id: card.id,
    name: card.name,
    batchCode: card.batchCode,
    centreCode: centreById.get(card.centreId)?.code ?? "Unknown work centre",
    day,
    minutes: card.minutes,
  });
  type Assignment = ReturnType<typeof assignment>;
  const proposals: (Assignment & { day: string })[] = [];
  const issues: (Assignment & { reason: string; existing: boolean })[] = [];
  const blockedDays = new Set<string>();
  const unknownLoad = new Set<string>();
  const key = (card: PlanningCard, date: string) => `${card.centreId}/${date}`;
  const windows = (card: PlanningCard, date: string): Interval[] => {
    const line = card.lineId ? lineById.get(card.lineId) : undefined;
    if (calendar.dayOff(date, card.lineId) || (card.lineId && !line?.active)) return [];
    const start = dayStart(date);
    const periods = line?.shifts.length
      ? shiftWindows(line.shifts, date)
      : line
        ? [{ start: DEFAULT_DAY_START_MINUTE, end: DEFAULT_DAY_START_MINUTE + line.hoursPerDay * 60 }]
        : [{ start: 0, end: MINUTES_PER_DAY }];
    if (!periods.length || periods[0]!.start === periods[0]!.end) return [];
    return periods.map((p) => ({ start: start + units(p.start), end: start + units(p.end) }));
  };

  const latestShiftEnd = (periods: Interval[]) => periods.at(-1)?.end ?? Infinity;

  function place(card: PlanningCard, date: string, earliest: number, latest = Infinity) {
    const centre = centreById.get(card.centreId);
    const limit = centre ? units(workCentreStationMinutes(centre)) : 0;
    const duration = units(card.minutes);
    if (!centre || !duration || duration > limit) return;
    const periods = windows(card, date);
    if (!periods.length) return;
    let stations = stationsByCentre.get(centre.id);
    if (!stations) {
      stations = Array.from({ length: centre.stations }, () => ({ occupied: [], used: new Map() }));
      stationsByCentre.set(centre.id, stations);
    }
    for (const station of stations) {
      const used = station.used.get(date) ?? 0;
      if (used + duration > limit) continue;
      for (const period of periods) {
        let start = Math.max(period.start, earliest);
        if (start + duration > period.end) continue;
        for (const slot of station.occupied) {
          if (slot.start >= start + duration) break;
          start = Math.max(start, slot.end);
        }
        const end = start + duration;
        if (end > Math.min(period.end, latest)) continue;
        const next = station.occupied.findIndex((slot) => slot.start > start);
        station.occupied.splice(next === -1 ? station.occupied.length : next, 0, { start, end });
        station.used.set(date, used + duration);
        return end;
      }
    }
  }

  const live = cards.filter((c) => c.status !== "cancelled");
  const previousDay = addDays(range.from, -1);
  const nextDayAfterRange = addDays(range.to, 1);
  const fixed = live.filter(
    (c) => c.scheduledOn && c.scheduledOn >= previousDay && c.scheduledOn <= nextDayAfterRange,
  );
  fixed.sort(
    (a, b) =>
      a.scheduledOn!.localeCompare(b.scheduledOn!) || b.minutes - a.minutes || a.id.localeCompare(b.id),
  );
  const fixedEnds = new Map<string, number>();
  for (const card of fixed) {
    const date = card.scheduledOn!;
    const end = place(card, date, dayStart(date));
    if (end !== undefined) {
      // This assignment has no stored time. Its shift could end later than the virtual slot.
      fixedEnds.set(card.id, latestShiftEnd(windows(card, date)));
      continue;
    }
    blockedDays.add(key(card, date));
    if (windows(card, date).some((window) => window.end > dayStart(addDays(date, 1)))) {
      blockedDays.add(key(card, addDays(date, 1)));
    }
    if (date < range.from && !blockedDays.has(key(card, range.from))) continue;
    issues.push({
      ...assignment(card, date),
      existing: true,
      reason:
        card.minutes <= 0
          ? "Existing assignment has no estimated duration."
          : "Existing assignment exceeds available station or shift capacity.",
    });
  }

  for (const card of live) {
    if (
      card.batchOpen &&
      card.status === "in_progress" &&
      (!card.scheduledOn || card.scheduledOn < range.from)
    ) {
      unknownLoad.add(card.centreId);
      issues.push({
        ...assignment(card, card.scheduledOn),
        existing: true,
        reason: "Work in progress has no current assignment. New work at this centre is paused.",
      });
    }
  }

  // Input order is batch planned date, batch code, then operation position.
  const followingFixed = new Map<string, PlanningCard>();
  const nextByBatch = new Map<string, PlanningCard>();
  for (const card of [...live].reverse()) {
    const next = nextByBatch.get(card.batchId);
    if (next) followingFixed.set(card.id, next);
    if (card.status === "completed") nextByBatch.delete(card.batchId);
    else if (card.scheduledOn) nextByBatch.set(card.batchId, card);
  }
  const previousByBatch = new Map<string, PlanningCard>();
  const ends = new Map<string, { day: string; end: number }>();
  for (const card of live) {
    if (!card.batchOpen || card.plannedOn > range.to) continue;
    const previous = previousByBatch.get(card.batchId);
    previousByBatch.set(card.batchId, card);
    const dependency = previous && previous.status !== "completed" ? ends.get(previous.id) : undefined;
    const blocked = previous && previous.status !== "completed" && !dependency;
    if (card.status === "completed") continue;
    if (card.scheduledOn) {
      const date = card.scheduledOn;
      const end = fixedEnds.get(card.id);
      const tooEarly =
        dependency &&
        (date <= dependency.day || (windows(card, date)[0]?.start ?? -Infinity) < dependency.end);
      if (date < card.plannedOn) {
        issues.push({
          ...assignment(card, date),
          existing: true,
          reason: "Existing assignment is before the batch's planned date.",
        });
      } else if (date >= range.from && date <= range.to && (blocked || tooEarly)) {
        issues.push({
          ...assignment(card, date),
          existing: true,
          reason: `Existing assignment needs an earlier valid date for ${previous!.name}.`,
        });
      } else if (date >= range.from && end !== undefined && !blocked && !tooEarly) {
        // Future dependants cannot use a date outside the requested range anyway.
        ends.set(card.id, { day: date, end });
      }
      continue;
    }
    if (card.status !== "pending") continue;
    const centre = centreById.get(card.centreId);
    const reason = blocked
      ? `Waiting for ${previous!.name} to be completed or scheduled in this plan.`
      : !card.minutes
        ? "Set an estimated duration before scheduling this operation."
        : !centre?.active
          ? "The work centre is unavailable."
          : card.lineId && !lineById.get(card.lineId)?.active
            ? "The batch's production line is unavailable."
            : card.minutes > workCentreStationMinutes(centre)
              ? "This operation takes longer than one station's working day."
              : unknownLoad.has(card.centreId)
                ? "The work centre has in-progress work without a current assignment."
                : null;
    if (reason) {
      issues.push({ ...assignment(card, null), reason, existing: false });
      continue;
    }
    const nextFixed = followingFixed.get(card.id);
    const fixedDate = nextFixed?.scheduledOn;
    const latest =
      fixedDate && nextFixed ? (windows(nextFixed, fixedDate)[0]?.start ?? dayStart(fixedDate)) : Infinity;
    let date = [range.from, card.plannedOn, dependency ? addDays(dependency.day, 1) : range.from]
      .sort()
      .at(-1)!;
    const predecessorOutsideRange = date > range.to;
    let placed = false;
    let hasWorkingWindow = false;
    for (; date <= range.to && (!fixedDate || date < fixedDate); date = addDays(date, 1)) {
      const periods = windows(card, date);
      if (!periods.length) continue;
      hasWorkingWindow = true;
      if (blockedDays.has(key(card, date)) || latestShiftEnd(periods) > latest) continue;
      const nextDay = addDays(date, 1);
      const limit = blockedDays.has(key(card, nextDay)) ? Math.min(latest, dayStart(nextDay)) : latest;
      const end = place(card, date, dependency?.end ?? dayStart(date), limit);
      if (end === undefined) continue;
      proposals.push({ ...assignment(card, date), day: date });
      ends.set(card.id, { day: date, end: latestShiftEnd(periods) });
      placed = true;
      break;
    }
    if (!placed) {
      issues.push({
        ...assignment(card, null),
        existing: false,
        reason:
          fixedDate && fixedDate <= nextDayAfterRange
            ? `No capacity before the existing assignment for ${nextFixed!.name}.`
            : predecessorOutsideRange
              ? "The preceding operation leaves no later day in this planning window."
              : !hasWorkingWindow
                ? "No remaining working day or shift in this planning window."
                : "No station and shift have enough capacity in the remaining planning days.",
      });
    }
  }

  return { proposals, issues };
}
