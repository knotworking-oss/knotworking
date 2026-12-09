import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { newId, todayInZone } from "@knotworking/core";
import {
  customFieldDefinitions,
  labels,
  projects,
  teams,
  workflowStates,
  workspaceMembers,
} from "@knotworking/db";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetBiCache } from "../../src/services/bi/cache";
import { runBiQuery, type BiWorkspace } from "../../src/services/bi/query";
import { taskWindowSummary } from "../../src/services/task-window";
import { listTasks } from "../../src/services/tasks";
import { signIn } from "../../src/test-utils";
import { World, WS } from "../lib/world";

/**
 * Planner startup at scale: the browser's windowed bootstrap (`?taskWindow=recent`) on the demo
 * workspace, then with a realistic open set, then with years of closed history behind it. The
 * planner's Phase 0 exit criterion is that the history doesn't slow startup.
 *
 * Sizes come from the environment so the same scenario runs on a laptop and a representative
 * deployment (see sim/README.md):
 *   SIM_PLANNER_CLOSED  closed tasks older than the window (default 50000)
 *   SIM_PLANNER_OPEN    open tasks (default 1500)
 *   SIM_PLANNER_RECENT  tasks closed inside the 30-day window (default 600)
 *   SIM_PLANNER_RUNS    timed requests per measurement, after one warm-up (default 7)
 *   SIM_PLANNER_FULL=0  skip timing the full-replica bootstrap at scale
 */
const CLOSED = Number(process.env.SIM_PLANNER_CLOSED ?? 50_000);
const OPEN = Number(process.env.SIM_PLANNER_OPEN ?? 1_500);
const RECENT = Number(process.env.SIM_PLANNER_RECENT ?? 600);
const RUNS = Number(process.env.SIM_PLANNER_RUNS ?? 7);
const FULL = process.env.SIM_PLANNER_FULL !== "0";

type Breakdown = { phase: string; query: string; medianMs: number };

type Measurement = {
  phase: string;
  path: string;
  tasks: number;
  bytes: number;
  gzipBytes: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
};

describe("planner bootstrap at scale", () => {
  const w = new World();
  let cookie = "";
  let workspaceId = "";
  let workspace: BiWorkspace;
  const numericField = newId();
  const results: Measurement[] = [];
  const breakdown: Breakdown[] = [];
  let cutoff = "";

  beforeAll(async () => {
    await w.boot();
    cookie = (await signIn(w.ctx, "ada@knotworking.dev")).cookie;
    const boot = await (await w.ctx.req(`${WS}/bootstrap`, { cookie })).json();
    workspaceId = boot.workspace.id;
    workspace = {
      id: workspaceId,
      timeZone: boot.workspace.timeZone,
      currency: boot.workspace.currency,
      financialYearStartMonth: 1,
      today: todayInZone(boot.workspace.timeZone),
    };
    await w.ctx.handle.db.insert(customFieldDefinitions).values({
      id: numericField,
      workspaceId,
      name: "Scale task size",
      target: "task",
      type: "number",
      sortOrder: "a0",
    });
    cutoff = (await (await w.ctx.req(`${WS}/bootstrap?taskWindow=recent`, { cookie })).json()).closedWindow
      .cutoff;
  }, 120_000);
  afterAll(() => w.ctx.handle.close());

  /** Times the bootstrap as the browser asks for it: the request plus reading the whole body. */
  async function measure(phase: string, path: string, runs = RUNS) {
    const times: number[] = [];
    let body = "";
    for (let run = 0; run <= runs; run++) {
      const started = performance.now();
      const response = await w.ctx.req(`${WS}${path}`, { cookie });
      body = await response.text();
      const elapsed = performance.now() - started;
      expect(response.status, body.slice(0, 200)).toBe(200);
      if (run > 0) times.push(elapsed); // the first request warms caches and is not counted
    }
    times.sort((a, b) => a - b);
    const result: Measurement = {
      phase,
      path,
      tasks: (JSON.parse(body) as { tasks: unknown[] }).tasks.length,
      bytes: Buffer.byteLength(body),
      gzipBytes: gzipSync(body).length,
      medianMs: round(times[Math.floor(times.length / 2)]!),
      minMs: round(times[0]!),
      maxMs: round(times.at(-1)!),
    };
    results.push(result);
    return result;
  }

  /**
   * Times the startup reads directly, alongside uncached delivery queries through the BI guard.
   */
  async function timeQueries(phase: string) {
    const report = (spec: object) => {
      resetBiCache(); // Each measurement includes the guarded SQL, not a cached answer.
      return runBiQuery(
        w.ctx.handle.db,
        workspace,
        { modules: { tasks: "read" }, role: "owner" },
        {
          dataset: "tasks",
          ...spec,
        },
      );
    };
    const queries = {
      "windowed task list": () => listTasks(w.ctx.handle.db, workspaceId, { windowCutoff: cutoff }, true),
      "closedWindow counts": () => taskWindowSummary(w.ctx.handle.db, workspaceId, cutoff, true),
      "BI completions and duration by month and team": () =>
        report({
          measures: ["throughput", "cycle_time", "lead_time", `custom_field_${numericField}`],
          groupBy: [{ dim: "completed_on", grain: "month" }, { dim: "team" }],
          period: { dim: "completed_on", preset: "last_90_days" },
        }),
      "BI completion history by team": () =>
        report({
          measures: ["throughput", "cycle_time", "lead_time"],
          groupBy: [{ dim: "team" }],
        }),
      "BI open age and overdue by project": () =>
        report({
          measures: ["open_age", "overdue_count"],
          groupBy: [{ dim: "project" }],
          filters: [{ dim: "state_type", op: "not_in", value: ["completed", "canceled"] }],
        }),
    };
    for (const [query, run] of Object.entries(queries)) {
      const times: number[] = [];
      for (let attempt = 0; attempt <= RUNS; attempt++) {
        const started = performance.now();
        await run();
        if (attempt > 0) times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      breakdown.push({ phase, query, medianMs: round(times[Math.floor(times.length / 2)]!) });
    }
  }

  /** Inserts `total` tasks spread over the workspace's teams, states, people, projects and labels. */
  async function insertTasks(total: number, stateTypes: string[], updatedAgo: (g: SQL) => SQL, salt: number) {
    if (total <= 0) return;
    const db = w.ctx.handle.db;
    const list = (ids: string[]) =>
      ids.length
        ? sql`array[${sql.join(
            ids.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}]`
        : sql`array[]::uuid[]`;
    const teamRows = await db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.workspaceId, workspaceId), isNull(teams.deletedAt)));
    const people = (
      await db
        .select({ id: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.workspaceId, workspaceId))
    ).map((row) => row.id);
    const projectIds = (
      await db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)))
    ).map((row) => row.id);
    const labelIds = (
      await db
        .select({ id: labels.id })
        .from(labels)
        .where(and(eq(labels.workspaceId, workspaceId), isNull(labels.deletedAt)))
    ).map((row) => row.id);
    const share = Math.ceil(total / teamRows.length);
    for (const [index, team] of teamRows.entries()) {
      const count = Math.min(share, total - index * share);
      if (count <= 0) break;
      const states = (
        await db
          .select({ id: workflowStates.id, type: workflowStates.type })
          .from(workflowStates)
          .where(and(eq(workflowStates.teamId, team.id), isNull(workflowStates.deletedAt)))
      ).filter((state) => stateTypes.includes(state.type));
      if (states.length === 0) continue;
      const g = sql`g`;
      const pick = (ids: string[], every: number) =>
        ids.length
          ? sql`case when g % ${every}::int = 0 then null else (${list(ids)})[1 + (g * 7 + ${salt}::int) % ${ids.length}::int] end`
          : sql`null::uuid`;
      await db.execute(sql`
        insert into tasks (
          id, workspace_id, team_id, state_id, title, priority, estimate_minutes, assignee_id,
          project_id, due_date, sort_order, created_at, updated_at, started_at, completed_at, canceled_at,
          creator_id
        )
        select gen_random_uuid(), ${workspaceId}, ${team.id}, s.id,
               'Scale task ' || ${salt}::int || '-' || g || ': review the supplier schedule and confirm the next delivery',
               g % 5, case when g % 3 = 0 then 30 * (1 + g % 8) end, ${pick(people, 6)},
               ${pick(projectIds, 3)}, (current_date + ((g % 120) - 60))::date,
               'a' || lpad(g::text, 8, '0'), now() - ${updatedAgo(g)} - interval '3 days',
               now() - ${updatedAgo(g)},
               case when s.type in ('started', 'completed') then now() - ${updatedAgo(g)} - interval '1 day' end,
               case when s.type = 'completed' then now() - ${updatedAgo(g)} end,
               case when s.type = 'canceled' then now() - ${updatedAgo(g)} end,
               ${people[0] ?? null}::uuid
        from generate_series(1, ${count}::int) g
        cross join lateral (
          select id, type from (values ${sql.join(
            states.map((state, at) => sql`(${state.id}::uuid, ${state.type}::text, ${at}::int)`),
            sql`, `,
          )}) as v(id, type, n)
          where n = (g + ${salt}::int) % ${states.length}::int
        ) s
      `);
      if (labelIds.length) {
        // About a third of tasks carry a label, as in the demo.
        await db.execute(sql`
          insert into task_labels (id, workspace_id, task_id, label_id)
          select gen_random_uuid(), ${workspaceId}, t.id,
                 (${list(labelIds)})[1 + abs(hashtext(t.id::text)) % ${labelIds.length}::int]
          from tasks t
          where t.team_id = ${team.id} and t.title like ${`Scale task ${salt}-%`}
            and abs(hashtext(t.id::text)) % 3 = 0
        `);
      }
    }
    const seeded = sql`t.title like ${`Scale task ${salt}-%`} and t.workspace_id = ${workspaceId}`;
    // Mix legacy tasks with recorded starts, including an earlier start than the stored one.
    await db.execute(sql`
      insert into task_events (id, workspace_id, task_id, source, details, created_at)
      select gen_random_uuid(), t.workspace_id, t.id, 'internal',
             jsonb_build_object('kind', 'updated', 'changes', jsonb_build_object(
               'stateId', jsonb_build_object('from', null::uuid, 'to', s.id))),
             t.started_at - interval '1 day'
      from tasks t
      join workflow_states s on s.team_id = t.team_id and s.type = 'started'
      where ${seeded} and t.completed_at is not null and t.started_at is not null
        and mod(hashtext(t.id::text), 2) = 0
    `);
    await db.execute(sql`
      insert into custom_field_values (id, workspace_id, field_id, task_id, number_value)
      select gen_random_uuid(), t.workspace_id, ${numericField}, t.id, mod(hashtext(t.id::text), 10) + 10
      from tasks t
      where ${seeded} and mod(hashtext(t.id::text), 3) = 0
    `);
    await db.execute(sql`analyze task_events`);
    await db.execute(sql`analyze custom_field_values`);
    await db.execute(sql`analyze tasks`);
    await db.execute(sql`analyze task_labels`);
  }

  it("keeps windowed startup flat with 50k closed tasks", async () => {
    const demo = await measure("demo", "/bootstrap?taskWindow=recent");
    await timeQueries("demo");
    await measure("demo", "/bootstrap");

    await insertTasks(
      OPEN,
      ["backlog", "unstarted", "started"],
      (g) => sql`((${g} % 20) || ' days')::interval`,
      1,
    );
    await insertTasks(RECENT, ["completed", "canceled"], (g) => sql`((${g} % 28) || ' days')::interval`, 2);
    const active = await measure("open set", "/bootstrap?taskWindow=recent");
    await timeQueries("open set");

    await insertTasks(
      CLOSED,
      ["completed", "canceled"],
      // Closed between 31 days and about three years ago.
      (g) => sql`((31 + ${g} % 1065) || ' days')::interval`,
      3,
    );
    const history = await measure(`+${CLOSED} closed`, "/bootstrap?taskWindow=recent");
    await timeQueries(`+${CLOSED} closed`);
    if (FULL) await measure(`+${CLOSED} closed`, "/bootstrap", Math.min(RUNS, 3));

    const summary = {
      sizes: { closed: CLOSED, open: OPEN, recentClosed: RECENT, runs: RUNS },
      store: process.env.SIM_PG_URL ? "postgres" : "pglite",
      node: process.version,
      results,
      breakdown,
      historyCost: {
        bytes: history.bytes - active.bytes,
        medianMs: round(history.medianMs - active.medianMs),
        ratio: round(history.medianMs / active.medianMs),
      },
      versusDemo: { ratio: round(history.medianMs / demo.medianMs) },
    };
    mkdirSync("sim/out", { recursive: true });
    writeFileSync("sim/out/planner-bootstrap.json", JSON.stringify(summary, null, 2));
    console.table(results);
    console.table(breakdown);
    console.log("PLANNER_BOOTSTRAP", JSON.stringify(summary.historyCost), JSON.stringify(summary.versusDemo));

    // History stays out of the snapshot: the same tasks, and only the counts grow.
    expect(history.tasks).toBe(active.tasks);
    expect(history.bytes - active.bytes).toBeLessThan(2_048);
  }, 1_800_000);
});

const round = (value: number) => Math.round(value * 10) / 10;
