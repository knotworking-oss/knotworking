import {
  docToPlainText,
  findMatches,
  makeSnippet,
  searchTerms,
  type DocumentSearchHit,
  type SearchHit,
  type SearchQuery,
  type SearchResponse,
  type TaskSearchHit,
} from "@knotworking/core";
import {
  customFieldDefinitions,
  customFieldValues,
  documents,
  expenseClaims,
  expenseLines,
  fieldJobs,
  governanceObjectives,
  recruitmentCandidates,
  recruitmentOpenings,
  riskRegisterRisks,
  tasks,
  teams,
  type Database,
} from "@knotworking/db";
import { and, desc, eq, isNull, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { expenseVisibility, type ExpenseViewer } from "./expenses";
import { candidateScope, type RecruitmentViewer } from "./recruitment";

/**
 * Workspace search over documents and tasks (title and body), with no stored index.
 *
 * Bodies are JSONB block trees (`DocContent`). Each query takes the workspace's most recently
 * updated live rows (at most `CANDIDATE_LIMIT`: far more than a small team has), derives their
 * plain text in SQL and matches with:
 *
 * - Postgres full-text search: the `simple` configuration (no stemming or stop words, so it is
 *   language-neutral and identical on PGlite, Neon and Supabase), every query word as a prefix
 *   (`plan:*`), all words required, in any order, title weighted above body; and
 * - a case-insensitive substring match of the whole query, which covers what the text-search
 *   parser tokenises differently: `C++`, `foo.bar()`, email addresses, `$100`.
 *
 * Only the top `limit` rows are returned, ranked by text-search rank plus bonuses for a title that
 * contains (or starts with) the query, newest first on ties. User input only ever reaches SQL as
 * bound parameters; the tsquery is built from letter/digit runs, so it can't carry operators.
 *
 * If a workspace outgrows this, store the extracted text as a generated `tsvector` column with a
 * GIN index (maintained in the same transaction as the write) and keep this query shape.
 */
export const SEARCH_CANDIDATE_LIMIT = 2000;

/**
 * Plain text of a `DocContent` column, one line per text block (paragraph, heading, code block),
 * mirroring `docToPlainText`: text of the block's text nodes concatenated (marks split text nodes
 * mid-word), blocks joined by newlines. `lax`-mode path duplicates are avoided with `strict` and
 * the silent flag, and only `text` of `type: "text"` nodes counts (not node attributes).
 */
const textOf = (column: SQLWrapper) => sql<string>`coalesce((
  select string_agg(b.txt, chr(10) order by blk.ord)
  from jsonb_path_query(${column},
    'strict $.** ? (@.type == "paragraph" || @.type == "heading" || @.type == "codeBlock")',
    '{}', true) with ordinality as blk(node, ord)
  cross join lateral (
    select coalesce(string_agg(t #>> '{}', '' order by o), '') as txt
    from jsonb_path_query(blk.node,
      'strict $.** ? (@.type == "text" && @.text.type() == "string").text',
      '{}', true) with ordinality as tt(t, o)
  ) b
), '')`;

const vectorOf = (title: SQLWrapper, body: SQLWrapper) =>
  sql`(setweight(to_tsvector('simple', ${title}), 'A') || setweight(to_tsvector('simple', ${body}), 'B'))`;

/** Escapes `!` (the ESCAPE character), `%` and `_` so the query is matched literally. */
const likePattern = (q: string, { prefix = false } = {}) =>
  `${prefix ? "" : "%"}${q.replace(/[!%_]/g, (ch) => `!${ch}`)}%`;

interface Matcher {
  /** `where` and `order by` pieces over a candidate subquery's `title`, `body` and `vec` columns. */
  where: (c: { title: SQLWrapper; body: SQLWrapper; vec: SQLWrapper }) => SQL;
  score: (c: { title: SQLWrapper; vec: SQLWrapper }) => SQL<number>;
}

function matcher(q: string): Matcher {
  const phrase = q.trim().replace(/\s+/g, " ");
  const terms = searchTerms(phrase);
  const tsquery = terms.length
    ? sql`to_tsquery('simple', ${terms.map((t) => `'${t}':*`).join(" & ")})`
    : null;
  const contains = likePattern(phrase);
  const startsWith = likePattern(phrase, { prefix: true });
  return {
    where: ({ title, body, vec }) =>
      or(
        tsquery ? sql`${vec} @@ ${tsquery}` : undefined,
        sql`${title} ilike ${contains} escape '!'`,
        sql`${body} ilike ${contains} escape '!'`,
      )!,
    score: ({ title, vec }) =>
      sql<number>`(${tsquery ? sql`ts_rank(${vec}, ${tsquery})` : sql`0`}
        + case when ${title} ilike ${contains} escape '!' then 1 else 0 end
        + case when ${title} ilike ${startsWith} escape '!' then 0.5 else 0 end)`,
  };
}

function presentation(q: string) {
  const phrase = q.trim().replace(/\s+/g, " ");
  const terms = searchTerms(phrase);
  return (title: string, bodyContent: unknown, additionalText = "") => {
    const body = docToPlainText(bodyContent as Parameters<typeof docToPlainText>[0]);
    const { snippet, matches } = makeSnippet(
      [body, additionalText].filter(Boolean).join("\n"),
      phrase,
      terms,
    );
    return { titleMatches: findMatches(title, phrase, terms), snippet, snippetMatches: matches };
  };
}

export async function searchDocuments(
  db: Database,
  workspaceId: string,
  q: string,
  limit: number,
): Promise<DocumentSearchHit[]> {
  const m = matcher(q);
  const present = presentation(q);
  const cand = db
    .select({
      id: documents.id,
      title: documents.title,
      icon: documents.icon,
      parentId: documents.parentId,
      teamId: documents.teamId,
      projectId: documents.projectId,
      updatedAt: documents.updatedAt,
      content: documents.content,
      body: textOf(documents.content).as("body"),
    })
    .from(documents)
    .where(and(eq(documents.workspaceId, workspaceId), isNull(documents.deletedAt)))
    .orderBy(desc(documents.updatedAt))
    .limit(SEARCH_CANDIDATE_LIMIT)
    .as("cand");
  const vec = vectorOf(cand.title, cand.body);
  const rows = await db
    .select()
    .from(cand)
    .where(m.where({ title: cand.title, body: cand.body, vec }))
    .orderBy(desc(m.score({ title: cand.title, vec })), desc(cand.updatedAt), cand.id)
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    icon: r.icon,
    parentId: r.parentId,
    teamId: r.teamId,
    projectId: r.projectId,
    updatedAt: r.updatedAt.toISOString(),
    ...present(r.title, r.content),
  }));
}

export async function searchTasks(
  db: Database,
  workspaceId: string,
  q: string,
  limit: number,
): Promise<TaskSearchHit[]> {
  const m = matcher(q);
  const present = presentation(q);
  const customText = sql<string>`coalesce((
    select string_agg(${customFieldValues.textValue}, chr(10) order by ${customFieldDefinitions.sortOrder}, ${customFieldDefinitions.id})
    from ${customFieldValues}
    join ${customFieldDefinitions} on ${customFieldDefinitions.id} = ${customFieldValues.fieldId}
      and ${customFieldDefinitions.workspaceId} = ${tasks.workspaceId}
      and ${customFieldDefinitions.deletedAt} is null
    where ${customFieldValues.taskId} = ${tasks.id} and ${customFieldValues.workspaceId} = ${tasks.workspaceId}
      and ${customFieldDefinitions.type} in ('text', 'url')
      and (${customFieldDefinitions.teamId} is null or ${customFieldDefinitions.teamId} = ${tasks.teamId})
      and (${customFieldDefinitions.projectId} is null or ${customFieldDefinitions.projectId} = ${tasks.projectId})
  ), '')`;
  const cand = db
    .select({
      id: tasks.id,
      title: tasks.title,
      teamId: tasks.teamId,
      stateId: tasks.stateId,
      projectId: tasks.projectId,
      updatedAt: tasks.updatedAt,
      description: tasks.description,
      body: sql<string>`concat_ws(chr(10), nullif(${textOf(tasks.description)}, ''), nullif(${customText}, ''))`.as(
        "body",
      ),
      customText: customText.as("custom_text"),
    })
    .from(tasks)
    // Tasks of archived teams are hidden along with the team (as in the task list).
    .innerJoin(teams, and(eq(teams.id, tasks.teamId), isNull(teams.deletedAt)))
    .where(and(eq(tasks.workspaceId, workspaceId), isNull(tasks.deletedAt)))
    .orderBy(desc(tasks.updatedAt))
    .limit(SEARCH_CANDIDATE_LIMIT)
    .as("cand");
  const vec = vectorOf(cand.title, cand.body);
  const rows = await db
    .select()
    .from(cand)
    .where(m.where({ title: cand.title, body: cand.body, vec }))
    .orderBy(desc(m.score({ title: cand.title, vec })), desc(cand.updatedAt), cand.id)
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    teamId: r.teamId,
    stateId: r.stateId,
    projectId: r.projectId,
    updatedAt: r.updatedAt.toISOString(),
    ...present(r.title, r.description, r.customText),
  }));
}

async function searchRisks(
  db: Database,
  workspaceId: string,
  q: string,
  limit: number,
): Promise<SearchHit[]> {
  const risk = riskRegisterRisks;
  const m = matcher(q);
  const present = presentation(q);
  const cand = db
    .select({
      id: risk.id,
      title: risk.title,
      updatedAt: risk.updatedAt,
      body: sql<string>`concat_ws(chr(10), ${risk.category}, ${risk.description}, ${risk.cause}, ${risk.consequence})`.as(
        "body",
      ),
    })
    .from(risk)
    .where(eq(risk.workspaceId, workspaceId))
    .orderBy(desc(risk.updatedAt))
    .limit(SEARCH_CANDIDATE_LIMIT)
    .as("cand");
  const vec = vectorOf(cand.title, cand.body);
  const rows = await db
    .select()
    .from(cand)
    .where(m.where({ title: cand.title, body: cand.body, vec }))
    .orderBy(desc(m.score({ title: cand.title, vec })), desc(cand.updatedAt), cand.id)
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    ...present(row.title, null, row.body),
  }));
}

async function searchObjectives(
  db: Database,
  workspaceId: string,
  q: string,
  limit: number,
): Promise<SearchHit[]> {
  const o = governanceObjectives;
  const m = matcher(q);
  const present = presentation(q);
  const cand = db
    .select({
      id: o.id,
      title: o.title,
      updatedAt: o.updatedAt,
      body: sql<string>`concat_ws(chr(10), ${o.measure}, ${o.target})`.as("body"),
    })
    .from(o)
    .where(and(eq(o.workspaceId, workspaceId), isNull(o.deletedAt)))
    .orderBy(desc(o.updatedAt))
    .limit(SEARCH_CANDIDATE_LIMIT)
    .as("cand");
  const vec = vectorOf(cand.title, cand.body);
  const rows = await db
    .select()
    .from(cand)
    .where(m.where({ title: cand.title, body: cand.body, vec }))
    .orderBy(desc(m.score({ title: cand.title, vec })), desc(cand.updatedAt), cand.id)
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    ...present(row.title, null, row.body),
  }));
}

async function searchExpenses(
  db: Database,
  workspaceId: string,
  q: string,
  limit: number,
  viewer: ExpenseViewer,
): Promise<SearchHit[]> {
  const m = matcher(q);
  const present = presentation(q);
  const lineText = db
    .select({
      description: sql<string>`string_agg(${expenseLines.description}, chr(10) order by ${expenseLines.date}, ${expenseLines.id})`,
    })
    .from(expenseLines)
    .where(
      and(
        eq(expenseLines.claimId, expenseClaims.id),
        eq(expenseLines.workspaceId, expenseClaims.workspaceId),
        isNull(expenseLines.deletedAt),
      ),
    );
  const cand = db
    .select({
      id: expenseClaims.id,
      title: expenseClaims.title,
      updatedAt: expenseClaims.updatedAt,
      body: sql<string>`coalesce((${lineText}), '')`.as("body"),
    })
    .from(expenseClaims)
    .where(
      and(
        eq(expenseClaims.workspaceId, workspaceId),
        isNull(expenseClaims.deletedAt),
        expenseVisibility(viewer),
      ),
    )
    .orderBy(desc(expenseClaims.updatedAt), desc(expenseClaims.id))
    .limit(SEARCH_CANDIDATE_LIMIT)
    .as("cand");
  const vec = vectorOf(cand.title, cand.body);
  const rows = await db
    .select()
    .from(cand)
    .where(m.where({ title: cand.title, body: cand.body, vec }))
    .orderBy(desc(m.score({ title: cand.title, vec })), desc(cand.updatedAt), cand.id)
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    ...present(row.title, null, row.body),
  }));
}

async function searchFieldJobs(
  db: Database,
  workspaceId: string,
  q: string,
  limit: number,
): Promise<SearchHit[]> {
  const job = fieldJobs;
  const m = matcher(q);
  const present = presentation(q);
  const cand = db
    .select({
      id: job.id,
      title: sql<string>`${job.reference} || ' ' || ${job.title}`.as("title"),
      updatedAt: job.updatedAt,
      body: sql<string>`concat_ws(chr(10), ${job.siteName}, ${job.siteAddress}, ${job.description}, ${job.workNotes})`.as(
        "body",
      ),
    })
    .from(job)
    .where(eq(job.workspaceId, workspaceId))
    .orderBy(desc(job.updatedAt))
    .limit(SEARCH_CANDIDATE_LIMIT)
    .as("cand");
  const vec = vectorOf(cand.title, cand.body);
  const rows = await db
    .select()
    .from(cand)
    .where(m.where({ title: cand.title, body: cand.body, vec }))
    .orderBy(desc(m.score({ title: cand.title, vec })), desc(cand.updatedAt), cand.id)
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    updatedAt: row.updatedAt.toISOString(),
    ...present(row.title, null, row.body),
  }));
}

/** Openings (every recruitment reader) and the candidates the viewer may see (`candidateScope`). */
async function searchRecruitment(
  db: Database,
  workspaceId: string,
  q: string,
  limit: number,
  viewer: RecruitmentViewer,
): Promise<{ openings: SearchHit[]; candidates: SearchHit[] }> {
  const m = matcher(q);
  const present = presentation(q);
  const run = async (cand: ReturnType<typeof openingCandidates>) => {
    const vec = vectorOf(cand.title, cand.body);
    const rows = await db
      .select()
      .from(cand)
      .where(m.where({ title: cand.title, body: cand.body, vec }))
      .orderBy(desc(m.score({ title: cand.title, vec })), desc(cand.updatedAt), cand.id)
      .limit(limit);
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      updatedAt: row.updatedAt.toISOString(),
      ...present(row.title, null, row.body),
    }));
  };
  const openingCandidates = () =>
    db
      .select({
        id: recruitmentOpenings.id,
        title: recruitmentOpenings.title,
        updatedAt: recruitmentOpenings.updatedAt,
        body: sql<string>`concat_ws(chr(10), ${recruitmentOpenings.department}, ${recruitmentOpenings.location}, ${recruitmentOpenings.description})`.as(
          "body",
        ),
      })
      .from(recruitmentOpenings)
      .where(and(eq(recruitmentOpenings.workspaceId, workspaceId), isNull(recruitmentOpenings.deletedAt)))
      .orderBy(desc(recruitmentOpenings.updatedAt))
      .limit(SEARCH_CANDIDATE_LIMIT)
      .as("cand");
  const candidateCandidates = () =>
    db
      .select({
        id: recruitmentCandidates.id,
        title: sql<string>`${recruitmentCandidates.firstName} || ' ' || ${recruitmentCandidates.lastName}`.as(
          "title",
        ),
        updatedAt: recruitmentCandidates.updatedAt,
        body: sql<string>`concat_ws(chr(10), ${recruitmentCandidates.email}, ${recruitmentCandidates.phone}, ${recruitmentCandidates.source})`.as(
          "body",
        ),
      })
      .from(recruitmentCandidates)
      .where(
        and(
          eq(recruitmentCandidates.workspaceId, workspaceId),
          isNull(recruitmentCandidates.deletedAt),
          isNull(recruitmentCandidates.anonymisedAt),
          candidateScope(viewer),
        ),
      )
      .orderBy(desc(recruitmentCandidates.updatedAt))
      .limit(SEARCH_CANDIDATE_LIMIT)
      .as("cand");
  const [openings, candidates] = await Promise.all([
    run(openingCandidates()),
    // Same columns (id, title, updatedAt, body); only the source table's type differs.
    viewer.canWrite
      ? run(candidateCandidates() as unknown as ReturnType<typeof openingCandidates>)
      : Promise.resolve([]),
  ]);
  return { openings, candidates };
}

export async function search(
  db: Database,
  workspaceId: string,
  { q, scope, limit }: SearchQuery,
  /** Kinds the caller may see (module access); a hidden kind returns no hits. */
  visible: {
    documents: boolean;
    tasks: boolean;
    risks?: boolean;
    objectives?: boolean;
    expenses?: ExpenseViewer;
    fieldJobs?: boolean;
    recruitment?: RecruitmentViewer;
  } = {
    documents: true,
    tasks: true,
  },
): Promise<SearchResponse> {
  const includes = (kind: string) => scope === "all" || scope === kind;
  const [docs, found, risks, objectives, claims, jobs, hiring] = await Promise.all([
    includes("documents") && visible.documents ? searchDocuments(db, workspaceId, q, limit) : [],
    includes("tasks") && visible.tasks ? searchTasks(db, workspaceId, q, limit) : [],
    includes("risks") && visible.risks ? searchRisks(db, workspaceId, q, limit) : undefined,
    includes("objectives") && visible.objectives ? searchObjectives(db, workspaceId, q, limit) : undefined,
    includes("expenses") && visible.expenses
      ? searchExpenses(db, workspaceId, q, limit, visible.expenses)
      : [],
    includes("field_jobs") && visible.fieldJobs ? searchFieldJobs(db, workspaceId, q, limit) : undefined,
    includes("recruitment") && visible.recruitment
      ? searchRecruitment(db, workspaceId, q, limit, visible.recruitment)
      : undefined,
  ]);
  return {
    query: q,
    documents: docs,
    tasks: found,
    ...(risks ? { risks } : {}),
    ...(objectives ? { objectives } : {}),
    ...(claims.length ? { expenseClaims: claims } : {}),
    ...(jobs ? { fieldJobs: jobs } : {}),
    ...(hiring?.openings.length ? { recruitmentOpenings: hiring.openings } : {}),
    ...(hiring?.candidates.length ? { recruitmentCandidates: hiring.candidates } : {}),
  };
}
