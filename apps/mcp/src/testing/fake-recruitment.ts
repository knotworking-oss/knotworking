import {
  newId,
  recruitmentApplicationCreateSchema,
  recruitmentOpeningCreateSchema,
  recruitmentOpeningUpdateSchema,
} from "@knotworking/core";
import type { Hono } from "hono";

const err = (code: string, message: string, details?: unknown) => ({ error: { code, message, details } });

type Stage = { id: string; name: string; kind: "active" | "hired"; position: number };
type Opening = {
  id: string;
  title: string;
  status: string;
  headcount: number;
  hiringManagerId: string | null;
  hiringTeamIds: string[];
  stages: Stage[];
  revision: number;
};
type Application = {
  id: string;
  openingId: string;
  candidateId: string;
  candidateName: string;
  stageId: string;
  status: "active" | "rejected" | "withdrawn" | "hired";
  rejectionReason: string | null;
  revision: number;
  interviews: {
    id: string;
    title: string;
    startsAt: string;
    endsAt: string;
    interviewerIds: string[];
    revision: number;
    status: string;
  }[];
  offers: { id: string; salary: string; status: string; revision: number }[];
  staffId: string | null;
};

/**
 * The recruitment routes the MCP tools call: one open opening with a candidate in its first stage.
 * Revisions, stage rules, offers and hiring follow apps/server/src/services/recruitment.ts (without
 * the hiring-team access rules, which the server's own tests cover).
 */
export function mountFakeRecruitment(app: Hono, ws: string) {
  const stageNames = ["Applied", "Screening", "Interview", "Offer", "Hired"];
  const stagesFor = () =>
    stageNames.map((name, position) => ({
      id: newId(),
      name,
      kind: name === "Hired" ? ("hired" as const) : ("active" as const),
      position,
    }));
  const opening: Opening = {
    id: newId(),
    title: "Line supervisor",
    status: "open",
    headcount: 1,
    hiringManagerId: null,
    hiringTeamIds: [],
    stages: stagesFor(),
    revision: 1,
  };
  const openings: Opening[] = [opening];
  const candidate = {
    id: newId(),
    firstName: "Jane",
    lastName: "Applicant",
    name: "Jane Applicant",
    email: "jane@example.com",
    phone: null as string | null,
    source: "Referral",
    notes: null as string | null,
    anonymisedAt: null,
    revision: 1,
  };
  const candidates = [candidate];
  const application: Application = {
    id: newId(),
    openingId: opening.id,
    candidateId: candidate.id,
    candidateName: candidate.name,
    stageId: opening.stages[0]!.id,
    status: "active",
    rejectionReason: null,
    revision: 1,
    interviews: [],
    offers: [],
    staffId: null,
  };
  const applications: Application[] = [application];
  /** Bodies the tools sent, newest last, so tests can check what was forwarded. */
  const sent: { path: string; body: unknown }[] = [];

  const findApp = (id: string) => applications.find((a) => a.id === id);
  const detail = (a: Application) => {
    const o = openings.find((x) => x.id === a.openingId)!;
    return {
      ...a,
      candidate: candidates.find((c) => c.id === a.candidateId),
      opening: { id: o.id, title: o.title, status: o.status },
      stage: o.stages.find((s) => s.id === a.stageId),
      stages: o.stages,
      events: [],
    };
  };
  const stale = (a: { revision: number }, expected: unknown) =>
    expected !== undefined && expected !== a.revision;

  app.get(`${ws}/recruitment/openings`, (c) => {
    const { status } = c.req.query();
    const rows = openings.filter(
      (o) => !status || status === "all" || status === "live" || o.status === status,
    );
    return c.json({ openings: rows, total: rows.length });
  });
  app.get(`${ws}/recruitment/openings/:id`, (c) => {
    const row = openings.find((o) => o.id === c.req.param("id"));
    return row ? c.json(row) : c.json(err("not_found", "Opening not found"), 404);
  });
  app.post(`${ws}/recruitment/openings`, async (c) => {
    const parsed = recruitmentOpeningCreateSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json(err("invalid_input", "Invalid body"), 400);
    const row: Opening = {
      id: newId(),
      title: parsed.data.title,
      status: parsed.data.status,
      headcount: parsed.data.headcount,
      hiringManagerId: parsed.data.hiringManagerId ?? null,
      hiringTeamIds: parsed.data.hiringTeamIds,
      stages: stagesFor(),
      revision: 1,
    };
    openings.push(row);
    return c.json(row, 201);
  });
  app.patch(`${ws}/recruitment/openings/:id`, async (c) => {
    const row = openings.find((o) => o.id === c.req.param("id"));
    if (!row) return c.json(err("not_found", "Opening not found"), 404);
    const parsed = recruitmentOpeningUpdateSchema.safeParse(await c.req.json());
    if (!parsed.success) return c.json(err("invalid_input", "Invalid body"), 400);
    const { expectedRevision, ...patch } = parsed.data;
    if (stale(row, expectedRevision)) return c.json(err("recruitment_changed", "Changed"), 409);
    Object.assign(row, patch, { revision: row.revision + 1 });
    return c.json(row);
  });
  app.get(`${ws}/recruitment/openings/:id/board`, (c) => {
    const row = openings.find((o) => o.id === c.req.param("id"));
    if (!row) return c.json(err("not_found", "Opening not found"), 404);
    return c.json({ opening: row, applications: applications.filter((a) => a.openingId === row.id) });
  });

  app.get(`${ws}/recruitment/candidates`, (c) => {
    const { q } = c.req.query();
    const rows = candidates.filter((x) => !q || x.name.toLowerCase().includes(q.toLowerCase()));
    return c.json({ candidates: rows, total: rows.length });
  });
  app.get(`${ws}/recruitment/candidates/:id`, (c) => {
    const row = candidates.find((x) => x.id === c.req.param("id"));
    return row ? c.json(row) : c.json(err("not_found", "Candidate not found"), 404);
  });
  app.patch(`${ws}/recruitment/candidates/:id`, async (c) => {
    const row = candidates.find((x) => x.id === c.req.param("id"));
    if (!row) return c.json(err("not_found", "Candidate not found"), 404);
    const { expectedRevision, ...patch } = (await c.req.json()) as Record<string, unknown>;
    if (stale(row, expectedRevision)) return c.json(err("recruitment_changed", "Changed"), 409);
    Object.assign(row, patch, { revision: row.revision + 1 });
    return c.json(row);
  });

  app.get(`${ws}/recruitment/applications`, (c) => {
    const { openingId, status } = c.req.query();
    const rows = applications.filter(
      (a) =>
        (!openingId || a.openingId === openingId) && (!status || status === "all" || a.status === status),
    );
    return c.json({ applications: rows, total: rows.length });
  });
  app.get(`${ws}/recruitment/applications/:id`, (c) => {
    const row = findApp(c.req.param("id"));
    return row ? c.json(detail(row)) : c.json(err("not_found", "Application not found"), 404);
  });
  app.post(`${ws}/recruitment/applications`, async (c) => {
    const body = await c.req.json();
    sent.push({ path: "applications", body });
    const parsed = recruitmentApplicationCreateSchema.safeParse(body);
    if (!parsed.success) return c.json(err("invalid_input", "Invalid body"), 400);
    const o = openings.find((x) => x.id === parsed.data.openingId);
    if (!o) return c.json(err("not_found", "Opening not found"), 404);
    let cand = parsed.data.candidateId ? candidates.find((x) => x.id === parsed.data.candidateId) : undefined;
    if (!cand && parsed.data.candidate) {
      if (parsed.data.candidate.email && candidates.some((x) => x.email === parsed.data.candidate!.email))
        return c.json(err("candidate_exists", "A candidate with this email already exists"), 409);
      cand = {
        ...candidate,
        ...parsed.data.candidate,
        id: newId(),
        name: `${parsed.data.candidate.firstName} ${parsed.data.candidate.lastName}`,
        email: parsed.data.candidate.email ?? "",
        phone: parsed.data.candidate.phone ?? null,
        source: parsed.data.candidate.source ?? "",
        notes: null,
        revision: 1,
      };
      candidates.push(cand);
    }
    if (!cand) return c.json(err("not_found", "Candidate not found"), 404);
    if (applications.some((a) => a.openingId === o.id && a.candidateId === cand!.id))
      return c.json(err("application_exists", "Already applied"), 409);
    const row: Application = {
      ...application,
      id: newId(),
      openingId: o.id,
      candidateId: cand.id,
      candidateName: cand.name,
      stageId: parsed.data.stageId ?? o.stages[0]!.id,
      status: "active",
      revision: 1,
      interviews: [],
      offers: [],
    };
    applications.push(row);
    return c.json(detail(row), 201);
  });
  const transition = (
    path: string,
    apply: (a: Application, body: Record<string, unknown>) => Response | void,
  ) =>
    app.post(`${ws}/recruitment/applications/:id/${path}`, async (c) => {
      const row = findApp(c.req.param("id"));
      if (!row) return c.json(err("not_found", "Application not found"), 404);
      const body = (await c.req.json()) as Record<string, unknown>;
      sent.push({ path, body });
      if (stale(row, body.expectedRevision)) return c.json(err("recruitment_changed", "Changed"), 409);
      const refused = apply(row, body);
      if (refused) return refused;
      row.revision += 1;
      return c.json(detail(row));
    });
  transition("move", (a, body) => {
    const stage = openings.find((o) => o.id === a.openingId)!.stages.find((s) => s.id === body.stageId);
    if (!stage) return Response.json(err("invalid_input", "Unknown stage"), { status: 400 });
    if (stage.kind === "hired") return Response.json(err("use_hire", "Hire the candidate"), { status: 409 });
    a.stageId = stage.id;
  });
  transition("reject", (a, body) => {
    a.status = "rejected";
    a.rejectionReason = String(body.reason);
  });
  transition("withdraw", (a) => {
    a.status = "withdrawn";
  });
  transition("reopen", (a) => {
    a.status = "active";
    a.rejectionReason = null;
  });
  transition("hire", (a) => {
    if (a.offers.some((o) => o.status === "draft" || o.status === "made"))
      return Response.json(err("offer_not_accepted", "Not accepted"), { status: 409 });
    const o = openings.find((x) => x.id === a.openingId)!;
    a.status = "hired";
    a.stageId = o.stages.find((s) => s.kind === "hired")!.id;
    a.staffId = newId();
  });
  app.post(`${ws}/recruitment/applications/:id/interviews`, async (c) => {
    const row = findApp(c.req.param("id"));
    if (!row) return c.json(err("not_found", "Application not found"), 404);
    const body = (await c.req.json()) as {
      title?: string;
      startsAt: string;
      endsAt: string;
      interviewerIds: string[];
    };
    sent.push({ path: "interviews", body });
    row.interviews.push({
      id: newId(),
      title: body.title ?? "Interview",
      startsAt: body.startsAt,
      endsAt: body.endsAt,
      interviewerIds: body.interviewerIds,
      revision: 1,
      status: "scheduled",
    });
    row.revision += 1;
    return c.json(detail(row), 201);
  });
  app.patch(`${ws}/recruitment/interviews/:id`, async (c) => {
    const row = applications.find((a) => a.interviews.some((i) => i.id === c.req.param("id")));
    const interview = row?.interviews.find((i) => i.id === c.req.param("id"));
    if (!row || !interview) return c.json(err("not_found", "Interview not found"), 404);
    const { expectedRevision, ...patch } = (await c.req.json()) as Record<string, unknown>;
    if (stale(interview, expectedRevision)) return c.json(err("recruitment_changed", "Changed"), 409);
    Object.assign(interview, patch, { revision: interview.revision + 1 });
    return c.json(detail(row));
  });
  app.get(`${ws}/recruitment/interviews`, (c) =>
    c.json({
      interviews: applications.flatMap((a) => a.interviews.map((i) => ({ ...i, applicationId: a.id }))),
    }),
  );
  app.post(`${ws}/recruitment/applications/:id/offers`, async (c) => {
    const row = findApp(c.req.param("id"));
    if (!row) return c.json(err("not_found", "Application not found"), 404);
    const body = (await c.req.json()) as { salary: string; status?: string };
    row.offers.push({ id: newId(), salary: body.salary, status: body.status ?? "draft", revision: 1 });
    row.revision += 1;
    return c.json(detail(row), 201);
  });
  app.patch(`${ws}/recruitment/offers/:id`, async (c) => {
    const row = applications.find((a) => a.offers.some((o) => o.id === c.req.param("id")));
    const offer = row?.offers.find((o) => o.id === c.req.param("id"));
    if (!row || !offer) return c.json(err("not_found", "Offer not found"), 404);
    const { expectedRevision, ...patch } = (await c.req.json()) as Record<string, unknown>;
    if (stale(offer, expectedRevision)) return c.json(err("recruitment_changed", "Changed"), 409);
    Object.assign(offer, patch, { revision: offer.revision + 1 });
    row.revision += 1;
    return c.json(detail(row));
  });

  return { opening, candidate, application, applications, openings, sent };
}
