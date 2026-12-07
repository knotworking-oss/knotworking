"use client";

import {
  formatMinutes,
  serviceDeskPriorityKeys,
  type ServiceDeskClock,
  type ServiceDeskTargets,
} from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import { relativeTime } from "@/lib/relative-time";

export const priorityLabels: Record<(typeof serviceDeskPriorityKeys)[number], string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority",
};

/** A first-response or resolution target: the state in words, never by colour alone. */
export function TargetBadge({ label, clock }: { label: string; clock: ServiceDeskClock }) {
  if (clock.state === "none") return null;
  const due = clock.dueAt ? relativeTime(clock.dueAt) : "";
  switch (clock.state) {
    case "met":
      return <Badge variant="outline">{label} met</Badge>;
    case "on_track":
      return (
        <Badge variant="outline" title={clock.dueAt ?? undefined}>
          {label} due {due}
        </Badge>
      );
    case "at_risk":
      return (
        <Badge variant="secondary" title={clock.dueAt ?? undefined}>
          {label} at risk, due {due}
        </Badge>
      );
    case "breached":
      return (
        <Badge variant="destructive" title={clock.dueAt ?? undefined}>
          {label} missed
        </Badge>
      );
  }
}

export function TicketTargets({
  firstResponse,
  resolution,
}: {
  firstResponse: ServiceDeskClock;
  resolution: ServiceDeskClock;
}) {
  return (
    <span className="flex flex-wrap gap-1.5">
      <TargetBadge label="First response" clock={firstResponse} />
      <TargetBadge label="Resolution" clock={resolution} />
    </span>
  );
}

const hours = (minutes: number | null) =>
  minutes === null ? "" : String(Math.round((minutes / 60) * 100) / 100);
const toMinutes = (value: string) => {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.round(parsed * 60)) : Number.NaN;
};

/** Targets per priority, entered in hours. A blank cell means no target. */
export function TargetsEditor({
  value,
  onChange,
  disabled,
}: {
  value: ServiceDeskTargets;
  onChange: (targets: ServiceDeskTargets) => void;
  disabled?: boolean;
}) {
  const set = (
    key: (typeof serviceDeskPriorityKeys)[number],
    field: "firstResponseMinutes" | "resolutionMinutes",
    input: string,
  ) => onChange({ ...value, [key]: { ...value[key], [field]: toMinutes(input) } });
  return (
    <table className="w-full max-w-xl text-sm">
      <caption className="sr-only">Targets in hours, by priority</caption>
      <thead>
        <tr className="text-left text-muted-foreground">
          <th className="py-1 font-medium">Priority</th>
          <th className="py-1 font-medium">First response (hours)</th>
          <th className="py-1 font-medium">Resolution (hours)</th>
        </tr>
      </thead>
      <tbody>
        {serviceDeskPriorityKeys.map((key) => (
          <tr key={key}>
            <th scope="row" className="py-1 pr-3 text-left font-normal">
              {priorityLabels[key]}
            </th>
            {(["firstResponseMinutes", "resolutionMinutes"] as const).map((field) => (
              <td key={field} className="py-1 pr-3">
                <input
                  className="h-8 w-28 rounded-md border bg-background px-2"
                  type="number"
                  min={0}
                  max={8760}
                  step="any"
                  inputMode="decimal"
                  aria-label={`${priorityLabels[key]} ${field === "firstResponseMinutes" ? "first response" : "resolution"} target in hours`}
                  placeholder="None"
                  disabled={disabled}
                  defaultValue={hours(value[key][field])}
                  onChange={(event) => set(key, field, event.target.value)}
                />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A short summary of a queue's targets for one priority, e.g. "1h / 8h". */
export function targetSummary(targets: ServiceDeskTargets, key: (typeof serviceDeskPriorityKeys)[number]) {
  const t = targets[key];
  const part = (m: number | null) => (m === null ? "—" : formatMinutes(m));
  return `${part(t.firstResponseMinutes)} / ${part(t.resolutionMinutes)}`;
}
