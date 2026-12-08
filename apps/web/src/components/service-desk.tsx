"use client";

import {
  formatMinutes,
  serviceDeskPriorityKeys,
  serviceDeskWeekdays,
  supportedTimeZones,
  type ServiceDeskClock,
  type ServiceDeskSchedule,
  type ServiceDeskTargets,
  type ServiceDeskWeekday,
} from "@knotworking/core";
import { useId, useState } from "react";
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
  waitingSince,
  businessHours,
}: {
  firstResponse: ServiceDeskClock;
  resolution: ServiceDeskClock;
  /** While the ticket waits on the requester, its resolution clock is paused. */
  waitingSince?: string | null;
  businessHours?: boolean;
}) {
  return (
    <span className="flex flex-wrap gap-1.5">
      <TargetBadge label="First response" clock={firstResponse} />
      {waitingSince ? (
        <Badge variant="outline" title={`Waiting since ${waitingSince}`}>
          Resolution paused, waiting on requester
        </Badge>
      ) : (
        <TargetBadge label="Resolution" clock={resolution} />
      )}
      {businessHours && <span className="self-center text-xs text-muted-foreground">Business hours</span>}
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

const weekdayLabels: Record<ServiceDeskWeekday, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

const formatDay = (windows: ServiceDeskSchedule["week"][ServiceDeskWeekday]) =>
  windows.map((w) => `${w.start}–${w.end}`).join(", ");
/** "09:00–12:00, 13:00–17:00" to windows. Anything unreadable stays as written, so validation refuses it. */
const parseDay = (text: string) =>
  text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [start = part, end = ""] = part.split(/\s*[–—-]\s*/);
      const pad = (time: string) => (/^\d:\d\d$/.test(time) ? `0${time}` : time);
      return { start: pad(start), end: pad(end) };
    });

/**
 * A queue's business hours: off (calendar time), or a time zone, open hours per weekday and closed
 * dates. Emits whatever was typed; the queue schema refuses hours it can't read.
 */
export function ScheduleEditor({
  value,
  defaultTimeZone,
  onChange,
  disabled,
}: {
  value: ServiceDeskSchedule | null;
  defaultTimeZone: string;
  onChange: (schedule: ServiceDeskSchedule | null) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [days, setDays] = useState(() =>
    Object.fromEntries(serviceDeskWeekdays.map((day) => [day, value ? formatDay(value.week[day]) : ""])),
  );
  const [closed, setClosed] = useState(value?.closedDates.join("\n") ?? "");
  const emit = (patch: Partial<ServiceDeskSchedule>) => value && onChange({ ...value, ...patch });
  const control = "h-8 rounded-md border bg-background px-2 text-sm";

  if (!value)
    return (
      <div className="grid gap-1 text-sm">
        <p className="text-muted-foreground">Targets run in calendar time, around the clock.</p>
        <div>
          <button
            type="button"
            className="underline"
            disabled={disabled}
            onClick={() => {
              const day = [{ start: "09:00", end: "17:00" }];
              const office: ServiceDeskSchedule = {
                timezone: defaultTimeZone,
                week: { mon: day, tue: day, wed: day, thu: day, fri: day, sat: [], sun: [] },
                closedDates: [],
              };
              setDays(Object.fromEntries(serviceDeskWeekdays.map((d) => [d, formatDay(office.week[d])])));
              setClosed("");
              onChange(office);
            }}
          >
            Count targets in business hours
          </button>
        </div>
      </div>
    );

  return (
    <fieldset className="grid gap-3 text-sm" disabled={disabled}>
      <legend className="font-medium">Business hours</legend>
      <p className="text-xs text-muted-foreground">
        Targets count only open hours. Write a day&apos;s hours like 09:00–17:00, separated by commas (up to
        four); leave it blank when closed. 24:00 ends at midnight.
      </p>
      <label className="grid max-w-xs gap-1">
        Time zone
        <input
          className={control}
          list={`${id}-zones`}
          value={value.timezone}
          onChange={(event) => emit({ timezone: event.target.value })}
        />
        <datalist id={`${id}-zones`}>
          {supportedTimeZones().map((zone) => (
            <option key={zone} value={zone} />
          ))}
        </datalist>
      </label>
      <div className="grid gap-1.5 sm:grid-cols-[8rem_1fr] sm:items-center">
        {serviceDeskWeekdays.map((day) => (
          <label key={day} className="contents">
            <span>{weekdayLabels[day]}</span>
            <input
              className={control}
              placeholder="Closed"
              value={days[day]}
              onChange={(event) => {
                setDays((current) => ({ ...current, [day]: event.target.value }));
                emit({ week: { ...value.week, [day]: parseDay(event.target.value) } });
              }}
            />
          </label>
        ))}
      </div>
      <label className="grid max-w-xs gap-1">
        Closed dates (one YYYY-MM-DD per line)
        <textarea
          className="rounded-md border bg-background px-2 py-1"
          rows={3}
          value={closed}
          onChange={(event) => {
            setClosed(event.target.value);
            emit({
              closedDates: event.target.value
                .split(/[\s,]+/)
                .map((d) => d.trim())
                .filter(Boolean),
            });
          }}
        />
      </label>
      <div>
        <button type="button" className="underline" onClick={() => onChange(null)}>
          Use calendar time instead
        </button>
      </div>
    </fieldset>
  );
}
