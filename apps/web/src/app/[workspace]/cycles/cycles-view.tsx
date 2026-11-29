"use client";

import {
  addDaysToIsoDate,
  cycleState,
  cycleVelocityKey,
  hasTeamFeature,
  todayInZone,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@knotworking/ui/components/chart";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, XAxis, YAxis } from "recharts";
import type { Bootstrap, TaskSummary } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { TaskCycleEstimate } from "@/components/task-cycle-estimate";

const reportsApi = () => browserApi().v1.workspaces[":slug"].cycles[":teamId"].reports;
type Reports = Awaited<ReturnType<typeof loadReports>>;
type Cycle = Bootstrap["cycles"][number];

function loadReports(slug: string, teamId: string, before?: number) {
  return unwrap(
    reportsApi().$get({ param: { slug, teamId }, query: { before: before?.toString(), limit: "6" } }),
  );
}

export function CyclesView() {
  const { slug, idx } = useWorkspace();
  const enabled = idx.boot.teams.filter((team) => hasTeamFeature(team, "cycles"));
  const [selected, setSelected] = useState("");
  const team = enabled.find((team) => team.id === selected) ?? enabled[0];
  return (
    <main className="workspace-content space-y-5 overflow-y-auto py-6">
      <h1 className="text-xl font-semibold">Cycles</h1>
      {!team ? (
        <p className="text-sm text-muted-foreground">
          Enable Cycles in a team’s planner settings to start planning.
        </p>
      ) : (
        <>
          <label className="flex items-center gap-2 text-sm">
            Team
            <select
              className="rounded-md border bg-background p-2"
              value={team.id}
              onChange={(event) => setSelected(event.target.value)}
            >
              {enabled.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </label>
          {idx.boot.cycleSettings?.some((settings) => settings.id === team.id) ? (
            <CycleBoard key={team.id} teamId={team.id} />
          ) : (
            <Link className="text-sm underline" href={`/${slug}/settings/teams/${team.key}`}>
              Configure cadence in team settings
            </Link>
          )}
        </>
      )}
    </main>
  );
}

function CycleBoard({ teamId }: { teamId: string }) {
  const { slug, tasks, idx, sync, can, canEditTasks } = useWorkspace();
  const teamTaskIds = useRef(new Set<string>());
  useEffect(() => {
    teamTaskIds.current = new Set(tasks.filter((task) => task.teamId === teamId).map((task) => task.id));
  }, [tasks, teamId]);
  const [selected, setSelected] = useState("");
  const [page, setPage] = useState<Reports>();
  const [older, setOlder] = useState<Reports["reports"]>([]);
  const [before, setBefore] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [dragging, setDragging] = useState<TaskSummary | null>(null);
  const [search, setSearch] = useState("");
  const [backlogLimit, setBacklogLimit] = useState(30);
  const [cycleLimit, setCycleLimit] = useState(30);
  const [today, setToday] = useState(() => todayInZone(idx.boot.workspace.timeZone));
  useEffect(() => {
    const update = () => setToday(todayInZone(idx.boot.workspace.timeZone));
    update();
    const timer = setInterval(update, 30_000);
    return () => clearInterval(timer);
  }, [idx.boot.workspace.timeZone]);

  useEffect(() => {
    let stopped = false;
    let request = 0;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      const generation = ++request;
      void loadReports(slug, teamId).then(
        (data) => {
          if (!stopped && request === generation) {
            setPage(data);
            setError("");
          }
        },
        (err) => {
          if (!stopped && request === generation) setError(errorMessage(err));
        },
      );
    }
    refresh();
    const unsubscribe = sync.onChanges((changes) => {
      if (
        !changes.some(
          (change) =>
            change.entity === "cycle" ||
            change.entity === "cycle_settings" ||
            (change.entity === "task" &&
              (teamTaskIds.current.has(change.entityId) || change.data?.teamId === teamId)),
        )
      )
        return;
      clearTimeout(timer);
      timer = setTimeout(refresh, 200);
    });
    return () => {
      stopped = true;
      unsubscribe();
      clearTimeout(timer);
    };
  }, [slug, sync, teamId, today]);

  const cycles = (idx.boot.cycles ?? [])
    .filter((cycle) => cycle.teamId === teamId)
    .sort((a, b) => b.number - a.number);
  const cycle =
    cycles.find((row) => row.id === selected) ??
    cycles.find((row) => cycleState(row, today) === "active") ??
    cycles[0];
  const report = [...(page?.reports ?? []), ...older].find((row) => row.id === cycle?.id);
  const activeCycles = cycles.filter((row) => cycleState(row, today) !== "closed");
  const cycleOptions = [
    ...activeCycles,
    ...cycles.filter(
      (row) =>
        [...(page?.reports ?? []), ...older].some((report) => report.id === row.id) &&
        !activeCycles.includes(row),
    ),
  ];
  const states = idx.boot.workflowStates;
  const closed = new Set(
    states
      .filter((state) => state.type === "completed" || state.type === "canceled")
      .map((state) => state.id),
  );
  const rows = tasks.filter(
    (task) => task.teamId === teamId && task.title.toLowerCase().includes(search.trim().toLowerCase()),
  );
  const backlog = rows.filter((task) => !task.cycleId && !closed.has(task.stateId));
  const planned = rows.filter((task) => task.cycleId === cycle?.id);
  const canPlan = canEditTasks && can("cycles", "write") && !!cycle && cycleState(cycle, today) !== "closed";
  const velocity = cycle && page?.velocity[cycleVelocityKey(cycle)];
  const velocityHistory =
    cycle &&
    [...(page?.reports ?? []), ...older]
      .filter(
        (row) =>
          row.state === "closed" &&
          cycleVelocityKey(row) === cycleVelocityKey(cycle) &&
          row.estimatedCount > 0,
      )
      .slice(0, 5)
      .reverse();
  const unit = cycle?.estimateScale === "minutes" ? "min" : "pts";

  async function move(task: TaskSummary, cycleId: string | null) {
    if (!canPlan || pending || closed.has(task.stateId) || (task.cycleId ?? null) === cycleId) return;
    setPending(true);
    setError("");
    try {
      await unwrap(
        browserApi().v1.workspaces[":slug"].cycles[":teamId"].tasks[":taskId"].$patch({
          param: { slug, teamId, taskId: task.id },
          json: { cycleId, expectedCycleId: task.cycleId ?? null },
        }),
      );
      await sync.store.pull();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
      setDragging(null);
    }
  }

  async function loadOlder() {
    const cursor = before ?? page?.nextCursor;
    if (!cursor) return;
    setLoadingOlder(true);
    setError("");
    try {
      const data = await loadReports(slug, teamId, cursor);
      setOlder((rows) => [...rows, ...data.reports]);
      setBefore(data.nextCursor ?? 0);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoadingOlder(false);
    }
  }

  function lane(
    title: string,
    laneRows: TaskSummary[],
    target: Cycle | null,
    limit: number,
    more: () => void,
  ) {
    return (
      <section
        className="min-w-0 rounded-lg border bg-card"
        onDragOver={(event) => {
          if (canPlan && dragging) event.preventDefault();
        }}
        onDrop={(event) => {
          if (dragging) {
            event.preventDefault();
            void move(dragging, target?.id ?? null);
          }
        }}
      >
        <h2 className="border-b px-4 py-3 font-medium">{title}</h2>
        {laneRows.length === 0 && <p className="p-4 text-sm text-muted-foreground">No matching tasks.</p>}
        <ul className="divide-y">
          {laneRows.slice(0, limit).map((task) => {
            const movable = canPlan && !closed.has(task.stateId);
            return (
              <li
                key={task.id}
                className="flex flex-wrap items-center gap-2 px-4 py-2 text-sm"
                draggable={movable}
                onDragStart={(event) => {
                  event.dataTransfer.setData("text/plain", task.id);
                  setDragging(task);
                }}
                onDragEnd={() => setDragging(null)}
              >
                <Link className="min-w-0 flex-1 hover:underline" href={`/${slug}/task/${task.id}`}>
                  {task.title}
                </Link>
                <TaskCycleEstimate task={task} compact />
                {movable && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => void move(task, target ? null : cycle!.id)}
                  >
                    {target ? "Return to backlog" : "Commit"}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
        {laneRows.length > limit && (
          <Button className="m-3" size="sm" variant="ghost" onClick={more}>
            Show more tasks
          </Button>
        )}
      </section>
    );
  }

  if (!cycle) return <p className="text-sm text-muted-foreground">No cycles available.</p>;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          Cycle
          <select
            className="rounded-md border bg-background p-2"
            value={cycle.id}
            onChange={(event) => {
              setSelected(event.target.value);
              setCycleLimit(30);
            }}
          >
            {cycleOptions.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} · {cycleState(row, today)}
              </option>
            ))}
          </select>
        </label>
        <p className="text-sm text-muted-foreground">
          {cycle.startsOn} – {addDaysToIsoDate(cycle.endsOn, -1)}
        </p>
        {(before ?? page?.nextCursor) ? (
          <Button size="sm" variant="outline" disabled={loadingOlder} onClick={() => void loadOlder()}>
            Load earlier cycles
          </Button>
        ) : null}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {report && (
        <dl className="grid grid-cols-2 gap-3 rounded-lg border p-4 text-sm sm:grid-cols-3">
          <Metric label="Planned">
            {report.plannedCount} tasks · {report.planned} {unit}
          </Metric>
          <Metric label="Completed">
            {report.completedCount} tasks · {report.completed} {unit}
          </Metric>
          <Metric label="Recent velocity">
            {velocity
              ? `${velocity.average.toFixed(1)} ${unit} · ${velocity.sample} cycles`
              : "No comparable history"}
          </Metric>
          {velocity && report.state !== "closed" && (
            <Metric label="Planned vs. recent velocity">
              {report.planned - velocity.average >= 0 ? "+" : ""}
              {(report.planned - velocity.average).toFixed(1)} {unit}
            </Metric>
          )}
        </dl>
      )}
      {!report || report.state !== "closed" ? (
        <>
          <input
            className="w-full max-w-sm rounded-md border bg-background px-3 py-2 text-sm"
            aria-label="Search planning tasks"
            placeholder="Search planning tasks"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <div className="grid items-start gap-4 lg:grid-cols-2">
            {lane("Backlog", backlog, null, backlogLimit, () => setBacklogLimit((limit) => limit + 30))}
            {lane(cycle.name, planned, cycle, cycleLimit, () => setCycleLimit((limit) => limit + 30))}
          </div>
        </>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {!!report?.burndown.length &&
          (report.estimatedCount > 0 || report.burndown.some((point) => point.remaining > 0)) && (
            <section className="rounded-lg border p-4">
              <h2 className="mb-3 font-medium">Burndown ({unit})</h2>
              <ChartContainer
                config={{ remaining: { label: "Remaining", color: "var(--chart-1)" } }}
                className="aspect-auto h-52 w-full"
              >
                <LineChart data={report.burndown}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="day" tickFormatter={(day: string) => day.slice(5)} />
                  <YAxis />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <Line dataKey="remaining" stroke="var(--color-remaining)" type="stepAfter" />
                </LineChart>
              </ChartContainer>
            </section>
          )}
        {!!velocityHistory?.length && (
          <section className="rounded-lg border p-4">
            <h2 className="mb-3 font-medium">Completed by cycle ({unit})</h2>
            <ChartContainer
              config={{ completed: { label: "Completed", color: "var(--chart-2)" } }}
              className="aspect-auto h-52 w-full"
            >
              <BarChart data={velocityHistory}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="name" />
                <YAxis />
                <ChartTooltip content={<ChartTooltipContent />} />
                <Bar dataKey="completed" fill="var(--color-completed)" />
              </BarChart>
            </ChartContainer>
          </section>
        )}
      </div>
    </>
  );
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  );
}
