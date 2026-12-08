import {
  addDaysToIsoDate,
  assessRisk,
  defaultRiskMatrix,
  newId,
  riskActionSchema,
  riskCreateTaskSchema,
  riskListSchema,
  riskUpdateSchema,
  riskWriteSchema,
  type RiskRating,
  type riskStatuses,
} from "@knotworking/core";
import type { Hono } from "hono";

export function mountFakeRiskRegister(app: Hono, ws: string, ownerId: string) {
  const today = "2026-12-08";
  const rating: RiskRating = { likelihood: 3, impact: 4 };
  const fixture = {
    id: newId(),
    revision: newId(),
    ownerId,
    title: "Loss of refrigeration",
    category: "Operations",
    status: "treating" as (typeof riskStatuses)[number],
    description: "Cold room power failure",
    cause: "Loss of power",
    consequence: "Stock damage",
    reviewEveryDays: 30,
    inherent: rating,
    residual: { likelihood: 1, impact: 4 },
    nextReviewOn: today,
  };
  const rows = [fixture];
  const reviews = [
    { id: newId(), reviewedOn: today, notes: "Checked backup power", scores: scores(fixture) },
  ];
  const listQueries: Record<string, string>[] = [];
  const actions: Array<{
    id: string;
    riskId: string;
    description: string;
    completedAt: string | null;
    taskId: string | null;
  }> = [];
  const base = `${ws}/risk/risks`;
  const error = (code: string, message: string) => ({ error: { code, message } });
  const missing = error("not_found", "Risk not found");
  function scores(row: { inherent: RiskRating; residual: RiskRating }) {
    return {
      inherent: assessRisk(defaultRiskMatrix, row.inherent),
      residual: assessRisk(defaultRiskMatrix, row.residual),
    };
  }
  app.get(base, (c) => {
    const query = c.req.query();
    listQueries.push(query);
    const f = riskListSchema.parse(query);
    const visible = rows.filter(
      (row) =>
        (!f.status || row.status === f.status) &&
        (!f.category || row.category === f.category) &&
        (!f.ownerId || row.ownerId === f.ownerId) &&
        (!f.q ||
          [row.title, row.category, row.description, row.cause, row.consequence]
            .join(" ")
            .toLowerCase()
            .includes(f.q.toLowerCase())) &&
        (!f.review ||
          (row.status !== "closed" &&
            (f.review === "due" ? row.nextReviewOn === today : row.nextReviewOn < today))),
    );
    return c.json({
      rows: visible.slice(f.offset, f.offset + f.limit).map((row) => ({ ...row, scores: scores(row) })),
      nextOffset: f.offset + f.limit < visible.length ? f.offset + f.limit : null,
      categories: [...new Set(rows.map((row) => row.category))],
      today,
    });
  });
  app.get(`${base}/:id`, (c) => {
    const row = rows.find((row) => row.id === c.req.param("id"));
    return row
      ? c.json({
          risk: { ...row, scores: scores(row) },
          matrix: defaultRiskMatrix,
          matrixRevision: null,
          controls: [],
          actions: actions.filter((action) => action.riskId === row.id),
          references: [],
        })
      : c.json(missing, 404);
  });
  app.get(`${base}/:id/reviews`, (c) =>
    rows.some((r) => r.id === c.req.param("id"))
      ? c.json({
          rows: c.req.param("id") === fixture.id && Number(c.req.query("offset") ?? 0) === 0 ? reviews : [],
          nextOffset: null,
        })
      : c.json(missing, 404),
  );
  app.get(`${ws}/risk/heat-map`, (c) =>
    c.json({
      matrix: defaultRiskMatrix,
      cells: defaultRiskMatrix.likelihood.flatMap((_, l) =>
        defaultRiskMatrix.impact.map((_, i) => ({
          ...assessRisk(defaultRiskMatrix, { likelihood: l + 1, impact: i + 1 }),
          count: rows.filter(
            (row) =>
              row.status !== "closed" && row.residual.likelihood === l + 1 && row.residual.impact === i + 1,
          ).length,
        })),
      ),
    }),
  );
  app.post(base, async (c) => {
    const input = riskWriteSchema.parse(await c.req.json());
    const row = {
      ...input,
      id: newId(),
      revision: newId(),
      nextReviewOn: input.nextReviewOn ?? addDaysToIsoDate(today, input.reviewEveryDays),
    };
    rows.push(row);
    return c.json(row, 201);
  });
  app.patch(`${base}/:id`, async (c) => {
    const row = rows.find((row) => row.id === c.req.param("id"));
    if (!row) return c.json(missing, 404);
    const { revision, ...input } = riskUpdateSchema.parse(await c.req.json());
    if (revision !== row.revision) return c.json(error("revision_conflict", "This record changed"), 409);
    Object.assign(row, input, { revision: newId() });
    return c.json(row);
  });
  app.post(`${base}/:id/actions`, async (c) => {
    const riskId = c.req.param("id");
    if (!rows.some((row) => row.id === riskId)) return c.json(missing, 404);
    const input = riskActionSchema.parse(await c.req.json());
    const row = {
      id: newId(),
      riskId,
      description: input.description,
      completedAt: input.completed ? `${today}T12:00:00Z` : null,
      taskId: input.taskId ?? null,
    };
    actions.push(row);
    return c.json(row, 201);
  });
  app.post(`${base}/:id/actions/:childId/task`, async (c) => {
    riskCreateTaskSchema.parse(await c.req.json());
    const action = actions.find(
      (row) => row.riskId === c.req.param("id") && row.id === c.req.param("childId"),
    );
    if (!action) return c.json(error("not_found", "Treatment action not found"), 404);
    if (action.taskId) return c.json(error("task_already_linked", "A task is already linked"), 409);
    action.taskId = newId();
    return c.json({ taskId: action.taskId }, 201);
  });
  return { fixture, reviews, listQueries, actions };
}
