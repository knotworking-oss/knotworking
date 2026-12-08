import { z } from "zod";

export const taskActivityFields = [
  "title",
  "teamId",
  "description",
  "stateId",
  "priority",
  "estimateMinutes",
  "assigneeId",
  "projectId",
  "milestoneId",
  "sectionId",
  "parentId",
  "startDate",
  "dueDate",
  "sortOrder",
  "labelIds",
] as const;

export type TaskActivityField = (typeof taskActivityFields)[number];
export type TaskActivitySource = "session" | "token" | "internal" | "automation" | "form" | "email";
export type TaskActivityValue = string | number | boolean | null | string[];
export type TaskActivityChange = { from: TaskActivityValue; to: TaskActivityValue };
export type TaskActivityDetails =
  | { kind: "created" | "deleted" }
  | { kind: "cycle_changed"; from: string | null; to: string | null; rollover: boolean }
  | { kind: "updated"; changes: Partial<Record<TaskActivityField, TaskActivityChange>> }
  | { kind: "dependency_added" | "dependency_removed"; blockingTaskId: string; blockedTaskId: string }
  /** A related or duplicate link. For `duplicate_of`, `fromTaskId` is the duplicate and `toTaskId` the original. */
  | {
      kind: "link_added" | "link_removed";
      link: "related" | "duplicate_of";
      fromTaskId: string;
      toTaskId: string;
    };

export const taskActivityQuerySchema = z.object({
  before: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
