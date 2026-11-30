"use client";

import {
  addDaysToIsoDate,
  mondayIndex,
  roadmapWorkloadQuerySchema,
  workingMinutesSchema,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { useWorkspaceToday } from "@/lib/workspace-time";

const api = () => browserApi().v1.workspaces[":slug"].roadmap;
const selectStyle = "rounded-md border bg-background px-2 py-1.5 text-sm";
const days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

async function loadReport(slug: string, query: { teamId: string; from: string; to: string }) {
  return unwrap(api().workload.$get({ param: { slug }, query }));
}

type Report = Awaited<ReturnType<typeof loadReport>>;

function duration(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
}

export function WorkloadView({
  slug,
  hours,
}: {
  slug: string;
  hours: { userId: string; minutes: number[] }[] | null;
}) {
  const { idx, can } = useWorkspace();
  const [report, setReport] = useState<{ data: Report; teamName: string; from: string; to: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [person, setPerson] = useState("");
  const today = useWorkspaceToday();
  const monday = addDaysToIsoDate(today, -mondayIndex(today));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const query = roadmapWorkloadQuerySchema.safeParse({
      teamId: form.get("team"),
      from: form.get("from"),
      to: form.get("to"),
    });
    if (!query.success) {
      setError(query.error.issues[0]?.message ?? "Check the dates");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { teamId, from, to } = query.data;
      setReport({
        data: await loadReport(slug, query.data),
        teamName: idx.teams.get(teamId)?.name ?? "Team",
        from,
        to,
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm">
          Team
          <select className={selectStyle} name="team" required>
            <option value="">Choose a team</option>
            {idx.boot.teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          From
          <Input type="date" name="from" defaultValue={monday} required />
        </label>
        <label className="grid gap-1 text-sm">
          Through
          <Input type="date" name="to" defaultValue={addDaysToIsoDate(monday, 27)} required />
        </label>
        <Button type="submit" disabled={busy}>
          {busy ? "Loading…" : "Show workload"}
        </Button>
      </form>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {report && (
        <section className="space-y-3" aria-label="Workload results">
          <h2 className="font-semibold">
            {report.teamName} · {report.from} to {report.to}
          </h2>
          <p className="text-sm text-muted-foreground">
            Assigned time uses open tasks in this team. Estimates are spread across their scheduled calendar
            days. Capacity uses configured working hours
            {report.data.includesWorkforceAvailability
              ? " adjusted for recorded Workforce unavailability"
              : ""}
            .
          </p>
          <div
            className="overflow-x-auto rounded-md border"
            tabIndex={0}
            role="region"
            aria-label="Weekly workload table"
          >
            <table className="w-full border-collapse text-left text-sm">
              <caption className="sr-only">Assigned estimate and capacity by person and week</caption>
              <thead className="bg-muted/40">
                <tr>
                  <th className="p-3" scope="col">
                    Person
                  </th>
                  {report.data.weeks.map((week) => (
                    <th className="min-w-36 p-3" scope="col" key={week.monday}>
                      {week.from} to {week.to}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {report.data.people.map((row) => (
                  <tr key={row.userId} className="border-t">
                    <th className="p-3 font-medium" scope="row">
                      {row.name}
                    </th>
                    {row.weeks.map((week, index) => (
                      <td className="p-3" key={report.data.weeks[index]!.monday}>
                        <div>{duration(week.assigned)} assigned</div>
                        <div>
                          {week.capacity === null
                            ? "Capacity unknown"
                            : `${duration(week.capacity)} capacity`}
                        </div>
                        {week.capacity !== null && week.assigned > week.capacity && (
                          <div className="text-destructive">
                            {duration(week.assigned - week.capacity)} over capacity
                          </div>
                        )}
                        {week.unestimated > 0 && (
                          <div className="text-muted-foreground">{week.unestimated} without estimates</div>
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {!report.data.people.length && (
              <p className="p-3 text-sm">No people have scheduled work or belong to this team.</p>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            Planning gaps among open tasks in the date range or without dates ·{" "}
            {report.data.needsScheduling.undated} undated · {report.data.needsScheduling.unassigned}{" "}
            unassigned · {report.data.needsScheduling.missingEstimate} without estimates
          </p>
        </section>
      )}
      {hours && can("roadmap", "manage") && (
        <section className="space-y-4 border-t pt-5" aria-label="Working hours">
          <h2 className="font-semibold">Working hours</h2>
          <label className="grid max-w-sm gap-1 text-sm">
            Workspace member
            <select
              className={selectStyle}
              value={person}
              onChange={(event) => setPerson(event.target.value)}
            >
              <option value="">Choose a member</option>
              {idx.boot.users.map((user) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </select>
          </label>
          {person && (
            <HoursForm
              key={`${person}:${hours.find((row) => row.userId === person)?.minutes.join(",")}`}
              slug={slug}
              person={person}
              minutes={hours.find((row) => row.userId === person)?.minutes}
              onSave={() => setReport(undefined)}
            />
          )}
        </section>
      )}
    </>
  );
}

function HoursForm({
  slug,
  person,
  minutes,
  onSave,
}: {
  slug: string;
  person: string;
  minutes?: number[];
  onSave: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(values: number[] | null) {
    setBusy(true);
    setError("");
    try {
      await unwrap(api().hours[":id"].$put({ param: { slug, id: person }, json: { minutes: values } }));
      onSave();
      router.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = workingMinutesSchema.safeParse(days.map((day) => Number(form.get(day))));
    if (!parsed.success) {
      setError("Enter working minutes between 0 and 1440 for each day.");
      return;
    }
    void save(parsed.data);
  }
  return (
    <form className="space-y-3" onSubmit={submit}>
      <p className="text-sm text-muted-foreground">
        Enter working minutes for each day of a typical week. Use 0 for a day off.
      </p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
        {days.map((day, index) => (
          <label key={day} className="grid gap-1 text-sm">
            {day}
            <Input
              type="number"
              name={day}
              min="0"
              max="1440"
              step="1"
              required
              defaultValue={minutes?.[index]}
            />
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          Save working hours
        </Button>
        {minutes && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void save(null)}>
            Clear working hours
          </Button>
        )}
      </div>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
