import { z } from "zod";
import { projectHealths, projectStatuses } from "./enums";
import { isIsoDateInRange } from "./sops";

const roadmapDate = z.iso.date().refine(isIsoDateInRange, "Choose a supported date");

export const initiativeSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(4000).default(""),
  ownerId: z.uuid().nullable().default(null),
  parentId: z.uuid().nullable().default(null),
  status: z.enum(projectStatuses).default("planned"),
  health: z.enum(projectHealths).nullable().default(null),
  targetDate: roadmapDate.nullable().default(null),
  projectIds: z.array(z.uuid()).max(500).default([]),
});

export const roadmapGoalSchema = z.object({ objectiveId: z.uuid().nullable() });
export const roadmapGoalTargetSchema = z.enum(["initiative", "project"]);

export const workingMinutesSchema = z.array(z.number().int().min(0).max(1440)).length(7);
export const roadmapHoursSchema = z.object({ minutes: workingMinutesSchema.nullable() });

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86_400_000;
export const mondayIndex = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;

export const roadmapWorkloadQuerySchema = z
  .object({ teamId: z.uuid(), from: roadmapDate, to: roadmapDate })
  .refine(({ from, to }) => from <= to && dayNumber(to) - dayNumber(from) < 91, {
    message: "Choose an inclusive date range of up to 91 days",
  });

export type InitiativeInput = z.infer<typeof initiativeSchema>;
export type RoadmapGoalTarget = z.infer<typeof roadmapGoalTargetSchema>;
export type RoadmapWorkloadQuery = z.infer<typeof roadmapWorkloadQuerySchema>;

/** Assign whole minutes by cumulative share, so clipped or adjacent reports agree exactly. */
export function assignedMinutes(minutes: number, start: string, end: string, from: string, to: string) {
  const first = dayNumber(start);
  const last = dayNumber(end);
  const length = last - first + 1;
  const before = Math.max(0, dayNumber(from) - first);
  const through = Math.min(length, dayNumber(to) - first + 1);
  if (length <= 0 || through <= before) return 0;
  return Math.floor((through * minutes) / length) - Math.floor((before * minutes) / length);
}
