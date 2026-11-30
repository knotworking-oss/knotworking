"use client";

import {
  cyclePointOptions,
  cycleShirtSizes,
  cycleState,
  hasTeamFeature,
  TASK_ESTIMATE_MAX_MINUTES,
  todayInZone,
} from "@knotworking/core";
import { useState } from "react";
import { toast } from "sonner";
import type { TaskSummary } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

export function TaskCycleEstimate({ task: initial, compact }: { task: TaskSummary; compact?: boolean }) {
  const { slug, idx, can, canEditTasks, sync, updateTask } = useWorkspace();
  const [pending, setPending] = useState(false);
  const task = idx.tasks.get(initial.id) ?? initial;
  const team = idx.teams.get(task.teamId);
  const settings = idx.boot.cycleSettings?.find((row) => row.id === task.teamId);
  if (!can("cycles") || !team || !settings || !hasTeamFeature(team, "cycles")) return null;
  const cycle = idx.boot.cycles?.find((row) => row.id === task.cycleId);
  const scale =
    cycle?.estimateScale ?? (hasTeamFeature(team, "estimates") ? settings.estimateScale : "minutes");
  const readOnly =
    !canEditTasks ||
    !can("cycles", "write") ||
    (cycle && cycleState(cycle, todayInZone(idx.boot.workspace.timeZone)) === "closed");
  const pointLabel = (value: number) =>
    scale === "tshirt" ? (cycleShirtSizes[value - 1] ?? String(value)) : String(value);
  const estimate = task.estimatePoints ?? null;

  async function setPoints(value: number | null) {
    setPending(true);
    try {
      await unwrap(
        browserApi().v1.workspaces[":slug"].cycles[":teamId"].tasks[":taskId"].$patch({
          param: { slug, teamId: task.teamId, taskId: task.id },
          json: { estimatePoints: value },
        }),
      );
      await sync.store.pull();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {!compact && cycle && <span className="text-muted-foreground">{cycle.name}</span>}
      {scale === "minutes" ? (
        // The cycle and Time edit the same minute estimate.
        (compact || !can("time")) && (
          <label className="flex items-center gap-2">
            <span className={compact ? "sr-only" : "text-muted-foreground"}>Estimate (min)</span>
            {readOnly ? (
              task.estimateMinutes === null ? (
                "—"
              ) : (
                `${task.estimateMinutes} min`
              )
            ) : (
              <input
                type="number"
                min={1}
                max={TASK_ESTIMATE_MAX_MINUTES}
                step={1}
                className="w-24 rounded border bg-background px-2 py-1"
                key={task.estimateMinutes ?? "empty"}
                defaultValue={task.estimateMinutes ?? ""}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
                onBlur={(event) => {
                  const value = event.target.value === "" ? null : event.target.valueAsNumber;
                  if (value !== task.estimateMinutes && event.target.validity.valid)
                    void updateTask(task.id, { estimateMinutes: value });
                }}
              />
            )}
          </label>
        )
      ) : (
        <label className="flex items-center gap-2">
          <span className={compact ? "sr-only" : "text-muted-foreground"}>
            {scale === "tshirt" ? "Estimate (size)" : "Estimate (points)"}
          </span>
          {readOnly || !hasTeamFeature(team, "estimates") ? (
            estimate === null ? (
              "—"
            ) : (
              pointLabel(estimate)
            )
          ) : (
            <select
              className="rounded border bg-background px-2 py-1"
              disabled={pending}
              value={estimate ?? ""}
              onChange={(event) => void setPoints(event.target.value ? Number(event.target.value) : null)}
            >
              <option value="">Unestimated</option>
              {estimate != null && !(cyclePointOptions[scale] as readonly number[]).includes(estimate) && (
                <option value={estimate} disabled>
                  Previous estimate ({estimate})
                </option>
              )}
              {cyclePointOptions[scale].map((value) => (
                <option key={value} value={value}>
                  {pointLabel(value)}
                </option>
              ))}
            </select>
          )}
        </label>
      )}
    </div>
  );
}
