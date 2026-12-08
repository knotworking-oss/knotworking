import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  activeWorkspaceModules,
  customFieldValueSchemas,
  hasModuleLevel,
  newId,
  serviceDeskEmailSchema,
  taskCreateSchema,
  textToDoc,
  type CustomFieldValue,
  type IntakeDecision,
  type IntakeEmailInput,
  type IntakeFormInput,
  type IntakeSubmitInput,
  type ModuleId,
} from "@knotworking/core";
import {
  customFieldDefinitions,
  intakeForms,
  intakeSubmissions,
  intakeTriage,
  lockWorkspaceLog,
  projectTeams,
  projects,
  recordChanges,
  taskEvents,
  tasks,
  teams,
  workflowStates,
  workspaces,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, count, desc, eq, gte, isNull, lt, lte, or } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { setCustomFieldValue } from "./custom-fields";
import {
  deliverNotifications,
  memberAccess,
  notifyTriageItemAdded,
  type NotificationRow,
  type NotifiedCallback,
} from "./notifications";
import { createTaskLink } from "./task-links";
import { createTask, updateTask } from "./tasks";
import { queueAutomationEvent, withAutomationScope } from "./automation-events";
import { discardUploads, receiveEmailUploads, type ParsedUpload, type UploadStorage } from "../upload";
import { openTicketForSubmission, threadEmailReply } from "./service-desk";

type Form = typeof intakeForms.$inferSelect;
type Field = IntakeFormInput["fields"][number];
type Channel = "member" | "public" | "email";
type Source = "session" | "token";

const acceptanceStates = ["backlog", "unstarted", "started"];
const standardTypes = {
  title: "text",
  description: "text",
  priority: "number",
  startDate: "date",
  dueDate: "date",
  estimateMinutes: "number",
} as const;
const requesterTypes = { requesterEmail: "text", requesterName: "text" } as const;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const invalidRoute = () =>
  badRequest("Choose an active team, its triage and acceptance states, and a project linked to that team");
export const intakeUnavailable = () => notFound("Intake form");
export const cleanIntakeText = (value: string) =>
  value
    .replace(/[\uD800-\uDFFF]/gu, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();

async function validateTarget(db: Executor, workspaceId: string, form: IntakeFormInput) {
  const [team] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.workspaceId, workspaceId), eq(teams.id, form.teamId), isNull(teams.deletedAt)));
  if (!team) throw invalidRoute();
  const states = await db
    .select()
    .from(workflowStates)
    .where(
      and(
        eq(workflowStates.workspaceId, workspaceId),
        eq(workflowStates.teamId, form.teamId),
        isNull(workflowStates.deletedAt),
      ),
    );
  if (
    !states.some((s) => s.id === form.triageStateId && s.type === "triage") ||
    !states.some((s) => s.id === form.acceptStateId && acceptanceStates.includes(s.type))
  )
    throw invalidRoute();
  if (form.projectId) {
    const [project] = await db
      .select({ id: projects.id })
      .from(projects)
      .innerJoin(
        projectTeams,
        and(
          eq(projectTeams.projectId, projects.id),
          eq(projectTeams.teamId, form.teamId),
          eq(projectTeams.workspaceId, workspaceId),
          isNull(projectTeams.deletedAt),
        ),
      )
      .where(
        and(
          eq(projects.workspaceId, workspaceId),
          eq(projects.id, form.projectId),
          isNull(projects.deletedAt),
        ),
      );
    if (!project) throw invalidRoute();
  }
}

async function describeFields(db: Executor, workspaceId: string, form: IntakeFormInput) {
  const definitions = form.fields.every(
    ({ target }) => Object.hasOwn(standardTypes, target) || Object.hasOwn(requesterTypes, target),
  )
    ? []
    : await db
        .select()
        .from(customFieldDefinitions)
        .where(
          and(
            eq(customFieldDefinitions.workspaceId, workspaceId),
            eq(customFieldDefinitions.target, "task"),
            isNull(customFieldDefinitions.deletedAt),
          ),
        );
  return form.fields.map((field) => {
    const standard = standardTypes[field.target as keyof typeof standardTypes];
    if (standard) return { ...field, type: standard, options: [], custom: false, requester: false };
    const requester = requesterTypes[field.target as keyof typeof requesterTypes];
    if (requester) return { ...field, type: requester, options: [], custom: false, requester: true };
    const definition = definitions.find(
      (def) =>
        def.id === field.target &&
        (!def.teamId || def.teamId === form.teamId) &&
        (!def.projectId || def.projectId === form.projectId),
    );
    if (!definition || definition.type === "person")
      throw badRequest("Choose a supported task custom field in scope");
    return { ...field, type: definition.type, options: definition.options, custom: true, requester: false };
  });
}

export async function getIntakeWorkspace(db: Executor, slug: string, available: readonly ModuleId[]) {
  const [workspace] = await db
    .select({ id: workspaces.id, enabled: workspaces.enabledModules })
    .from(workspaces)
    .where(and(eq(workspaces.slug, slug), isNull(workspaces.deletedAt)));
  if (!workspace) throw intakeUnavailable();
  const active = activeWorkspaceModules(available, workspace.enabled);
  if (!active.includes("intake")) throw intakeUnavailable();
  return { id: workspace.id, active };
}

export async function listIntakeForms(db: Database, workspaceId: string, manage: boolean) {
  const forms = await db
    .select()
    .from(intakeForms)
    .where(
      and(
        eq(intakeForms.workspaceId, workspaceId),
        isNull(intakeForms.deletedAt),
        manage ? undefined : eq(intakeForms.enabled, true),
      ),
    )
    .orderBy(asc(intakeForms.name), asc(intakeForms.id));
  return forms.map(({ id, name, visibility, ...configuration }) => ({
    id,
    name,
    visibility,
    configuration: manage ? configuration : null,
  }));
}

async function getForm(db: Executor, workspaceId: string, formId: string, channel: Channel) {
  const [form] = await db
    .select()
    .from(intakeForms)
    .where(
      and(
        eq(intakeForms.workspaceId, workspaceId),
        eq(intakeForms.id, formId),
        isNull(intakeForms.deletedAt),
        eq(intakeForms.enabled, true),
        channel === "public" ? eq(intakeForms.visibility, "public") : undefined,
        channel === "email" ? eq(intakeForms.emailEnabled, true) : undefined,
      ),
    );
  if (!form) throw intakeUnavailable();
  return form;
}

export async function getSubmissionForm(
  db: Executor,
  workspaceId: string,
  formId: string,
  channel: "member" | "public",
) {
  const form = await getForm(db, workspaceId, formId, channel);
  try {
    await validateTarget(db, workspaceId, form);
    const fields = await describeFields(db, workspaceId, form);
    return {
      name: form.name,
      revision: form.revision,
      fields: fields.map(({ custom: _custom, requester: _requester, ...field }) => field),
    };
  } catch (error) {
    if (channel === "public" && error instanceof ApiError) throw intakeUnavailable();
    throw error;
  }
}

export async function saveIntakeForm(
  db: Database,
  workspaceId: string,
  actorId: string,
  input: IntakeFormInput,
  edit?: { id: string; revision: string },
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    // A broken route must still be possible to disable.
    if (input.enabled) {
      await validateTarget(tx, workspaceId, input);
      await describeFields(tx, workspaceId, input);
    }
    const values = { ...input, revision: newId() };
    const [form] = edit
      ? await tx
          .update(intakeForms)
          .set(values)
          .where(
            and(
              eq(intakeForms.workspaceId, workspaceId),
              eq(intakeForms.id, edit.id),
              eq(intakeForms.revision, edit.revision),
              isNull(intakeForms.deletedAt),
            ),
          )
          .returning()
      : await tx
          .insert(intakeForms)
          .values({ ...values, workspaceId })
          .returning();
    if (!form) throw new ApiError(409, "form_changed", "Reload the form before making another change");
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "intake_form", entityId: form.id, action: "upsert" },
    ]);
    return { id: form.id, revision: form.revision };
  });
}

type Submission =
  | { channel: "member"; actorId: string; workspaceId: string; input: IntakeSubmitInput }
  | { channel: "public"; actorId: null; input: IntakeSubmitInput }
  | {
      channel: "email";
      actorId: null;
      input: IntakeEmailInput;
      /** Verifies service desk thread references, so replies to a ticket join it. */
      threadKey?: Buffer;
      upload?: UploadStorage;
    };

function missingAnswer(field: Field, answer: unknown) {
  if (answer !== undefined && answer !== "" && !(Array.isArray(answer) && !answer.length)) return false;
  if (field.required) throw badRequest(`Enter ${field.label}`);
  return true;
}

export async function submitIntake(
  db: Database,
  slug: string,
  formId: string,
  available: readonly ModuleId[],
  submission: Submission,
  onNotified?: NotifiedCallback,
) {
  const { channel, actorId, input } = submission;
  const workspace = await getIntakeWorkspace(db, slug, available);
  if (submission.channel === "member" && submission.workspaceId !== workspace.id) throw intakeUnavailable();
  const staged: ParsedUpload["file"][] = [];
  const pending = db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspace.id);
    const current = await getIntakeWorkspace(tx, slug, available);
    if (current.id !== workspace.id) throw intakeUnavailable();
    const form = await getForm(tx, workspace.id, formId, channel);
    try {
      await validateTarget(tx, workspace.id, form);
    } catch (error) {
      if (channel !== "member" && error instanceof ApiError) throw intakeUnavailable();
      throw error;
    }
    const deliveryKey = digest(
      JSON.stringify([channel, actorId, "messageId" in input ? input.messageId : input.key]),
    );
    const payloadHash = digest(
      JSON.stringify(
        "messageId" in input
          ? input.from
            ? [input.subject, input.text, input.from.address, input.from.name ?? ""]
            : [input.subject, input.text]
          : Object.entries(input.answers).sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
    const [existing] = await tx
      .select()
      .from(intakeSubmissions)
      .where(and(eq(intakeSubmissions.formId, form.id), eq(intakeSubmissions.deliveryKey, deliveryKey)));
    if (existing) {
      if (existing.payloadHash !== payloadHash)
        throw new ApiError(409, "delivery_conflict", "The delivery key was already used");
      return { taskId: existing.taskId, workspaceId: workspace.id, notices: [], threaded: false };
    }
    // A requester's reply to a ticket joins it instead of opening another (and notifies at once).
    if (submission.channel === "email" && submission.threadKey) {
      const { upload, input: email } = submission;
      const files = email.attachments;
      const receiveFiles =
        upload && files?.length
          ? async () => {
              staged.push(...(await receiveEmailUploads(upload, workspace.id, files)));
              return staged;
            }
          : undefined;
      const threaded = await threadEmailReply(
        tx,
        workspace.id,
        current.active,
        form.id,
        email,
        submission.threadKey,
        undefined,
        receiveFiles,
      );
      if (threaded) return { ...threaded, workspaceId: workspace.id, threaded: true };
    }
    if ("revision" in input && input.revision !== form.revision) {
      throw new ApiError(409, "form_changed", "Reload the form before submitting");
    }
    const now = Date.now();
    if (channel !== "member") {
      // Count committed submissions across replicas. Workspace serialization protects the budget.
      const [recent] = await tx
        .select({ total: count() })
        .from(intakeSubmissions)
        .where(
          and(
            eq(intakeSubmissions.formId, form.id),
            eq(intakeSubmissions.channel, channel),
            gte(intakeSubmissions.createdAt, new Date(now - 60 * 60 * 1000)),
          ),
        );
      if (recent!.total >= (channel === "public" ? 30 : 120)) {
        throw new ApiError(429, "intake_quota", "This form has reached its hourly submission limit");
      }
    }
    const fields = await describeFields(tx, workspace.id, form).catch((error: unknown) => {
      if (channel !== "member" && error instanceof ApiError) throw intakeUnavailable();
      throw error;
    });
    const answers: IntakeSubmitInput["answers"] =
      "messageId" in input
        ? {
            title: input.subject,
            ...(fields.some((f) => f.target === "description") ? { description: input.text } : {}),
            // A verified sender answers the form's requester fields.
            ...(input.from && fields.some((f) => f.target === "requesterEmail")
              ? { requesterEmail: input.from.address }
              : {}),
            ...(input.from?.name && fields.some((f) => f.target === "requesterName")
              ? { requesterName: input.from.name }
              : {}),
          }
        : input.answers;
    if (Object.keys(answers).some((key) => !fields.some((field) => key === field.target))) {
      throw badRequest("The submission contains an unmapped answer");
    }
    const taskFields: Record<string, unknown> = {};
    const custom = new Map<string, CustomFieldValue>();
    const requester: { email: string | null; name: string | null } =
      "messageId" in input && input.from
        ? {
            email: input.from.address,
            name: cleanIntakeText(input.from.name ?? "").replace(/\s+/g, " ") || null,
          }
        : { email: null, name: null };
    for (const field of fields) {
      const raw = answers[field.target];
      const answer = typeof raw === "string" ? cleanIntakeText(raw) : raw;
      if (missingAnswer(field, answer)) continue;
      if (field.requester) {
        if (typeof answer !== "string") throw badRequest(`Enter a valid value for ${field.label}`);
        if (field.target === "requesterEmail") {
          const email = serviceDeskEmailSchema.safeParse(answer);
          if (!email.success) throw badRequest(`Enter a valid email address for ${field.label}`);
          requester.email = email.data;
        } else {
          requester.name = answer.replace(/\s+/g, " ").slice(0, 200);
        }
      } else if (field.custom) {
        const parsed = customFieldValueSchemas[field.type].safeParse(answer);
        if (!parsed.success) throw badRequest(`Enter a valid value for ${field.label}`);
        custom.set(field.target, parsed.data);
      } else {
        taskFields[field.target] =
          field.target === "description" && typeof answer === "string" ? textToDoc(answer) : answer;
      }
    }
    const parsed = taskCreateSchema.safeParse({
      ...taskFields,
      teamId: form.teamId,
      projectId: form.projectId,
      stateId: form.triageStateId,
    });
    if (!parsed.success) throw badRequest("Check the task title, description, dates, priority and estimate");
    const task = await withAutomationScope(false, () =>
      createTask(tx, workspace.id, actorId, parsed.data, undefined, channel === "email" ? "email" : "form"),
    );
    for (const [field, value] of custom)
      await setCustomFieldValue(tx, workspace.id, actorId, "task", task.id, field, value);
    await openTicketForSubmission(tx, workspace.id, current.active, task, requester);
    await tx.insert(intakeSubmissions).values({
      taskId: task.id,
      workspaceId: workspace.id,
      formId,
      channel,
      deliveryKey,
      payloadHash,
      acceptStateId: form.acceptStateId,
    });
    await recordChanges(tx, workspace.id, actorId, [
      { entity: "intake_submission", entityId: task.id, action: "upsert" },
    ]);
    // Untrusted submissions can put items in Inbox but cannot send notification email.
    const access = await memberAccess(tx, workspace.id, current.active);
    const recipients = [...access]
      .filter(
        ([id, levels]) =>
          id !== actorId && hasModuleLevel(levels.intake, "manage") && hasModuleLevel(levels.tasks, "write"),
      )
      .map(([id]) => id);
    const notices = await notifyTriageItemAdded(tx, workspace.id, actorId, task, recipients);
    return { taskId: task.id, workspaceId: workspace.id, notices, threaded: false };
  });
  const result = await pending.catch(async (err) => {
    if (submission.channel === "email" && submission.upload)
      await discardUploads(submission.upload.storage, staged);
    throw err;
  });
  if (channel === "member" && result.notices.length) onNotified?.(result.notices);
  if (result.threaded) void deliverNotifications(db, result.notices);
  return result;
}

function triageTasks(db: Executor) {
  return db
    .select({
      id: tasks.id,
      title: tasks.title,
      reference: tasks.reference,
      description: tasks.description,
      teamId: tasks.teamId,
      projectId: tasks.projectId,
      createdAt: tasks.createdAt,
      source: tasks.source,
      snoozedUntil: intakeTriage.snoozedUntil,
      formId: intakeSubmissions.formId,
      acceptStateId: intakeSubmissions.acceptStateId,
      lastDecision: intakeTriage.lastDecision,
    })
    .from(tasks)
    .innerJoin(
      teams,
      and(eq(teams.id, tasks.teamId), eq(teams.workspaceId, tasks.workspaceId), isNull(teams.deletedAt)),
    )
    .innerJoin(
      workflowStates,
      and(
        eq(workflowStates.id, tasks.stateId),
        eq(workflowStates.teamId, tasks.teamId),
        eq(workflowStates.type, "triage"),
        isNull(workflowStates.deletedAt),
      ),
    )
    .leftJoin(
      intakeSubmissions,
      and(eq(intakeSubmissions.taskId, tasks.id), eq(intakeSubmissions.workspaceId, tasks.workspaceId)),
    )
    .leftJoin(
      intakeTriage,
      and(eq(intakeTriage.taskId, tasks.id), eq(intakeTriage.workspaceId, tasks.workspaceId)),
    );
}

export async function listTriage(
  db: Database,
  workspaceId: string,
  teamId: string,
  before?: string,
  snoozed = false,
) {
  const now = new Date();
  const rows = await triageTasks(db)
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        eq(tasks.teamId, teamId),
        isNull(tasks.deletedAt),
        before ? lt(tasks.id, before) : undefined,
        snoozed
          ? gte(intakeTriage.snoozedUntil, now)
          : or(isNull(intakeTriage.snoozedUntil), lte(intakeTriage.snoozedUntil, now)),
      ),
    )
    .orderBy(desc(tasks.id))
    .limit(26);
  return { items: rows.slice(0, 25), nextCursor: rows.length > 25 ? rows[24]!.id : null };
}

export async function decideTriage(
  db: Database,
  workspaceId: string,
  actorId: string,
  taskId: string,
  decision: IntakeDecision,
  source: Source,
  onNotified: NotifiedCallback,
) {
  const notices: NotificationRow[] = [];
  await db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [task] = await triageTasks(tx).where(
      and(eq(tasks.workspaceId, workspaceId), eq(tasks.id, taskId), isNull(tasks.deletedAt)),
    );
    if (!task) {
      const [previous] = await tx
        .select()
        .from(intakeTriage)
        .where(
          and(
            eq(intakeTriage.workspaceId, workspaceId),
            eq(intakeTriage.taskId, taskId),
            eq(intakeTriage.decidedBy, actorId),
          ),
        );
      if (previous && isDeepStrictEqual(previous.lastDecision, decision)) return;
      throw new ApiError(409, "triage_changed", "This task is no longer in the triage queue");
    }
    const now = Date.now();
    const until = decision.action === "snooze" ? new Date(decision.until) : null;
    if (until && (+until <= now || +until > now + 90 * 86_400_000))
      throw badRequest("Snooze for up to 90 days into the future");
    if (decision.action === "accept" || decision.action === "decline" || decision.action === "duplicate") {
      const states = await tx
        .select()
        .from(workflowStates)
        .where(
          and(
            eq(workflowStates.workspaceId, workspaceId),
            eq(workflowStates.teamId, task.teamId),
            isNull(workflowStates.deletedAt),
          ),
        )
        .orderBy(asc(workflowStates.sortOrder), asc(workflowStates.id));
      const open = states.filter((state) => acceptanceStates.includes(state.type));
      const state =
        decision.action === "accept"
          ? decision.stateId
            ? open.find((row) => row.id === decision.stateId)
            : (open.find((row) => row.id === task.acceptStateId) ??
              open.find((row) => row.type === "unstarted") ??
              open[0])
          : states.find((row) => row.type === "canceled");
      if (!state)
        throw badRequest(
          decision.action === "accept"
            ? "Choose an open state in this team"
            : "Add a canceled workflow state to this team first",
        );
      if (decision.action === "duplicate") {
        await createTaskLink(
          tx,
          workspaceId,
          actorId,
          taskId,
          { kind: "duplicate_of", targetId: decision.targetId },
          (rows) => notices.push(...rows),
          source,
        );
      }
      const placeTask = () =>
        updateTask(
          tx,
          workspaceId,
          actorId,
          taskId,
          { stateId: state.id },
          (rows) => notices.push(...rows),
          source,
          { triageDecision: true },
        );
      if (decision.action === "accept") {
        await placeTask();
        const [activated] = await tx
          .update(intakeSubmissions)
          .set({ activatedAt: new Date(now) })
          .where(
            and(
              eq(intakeSubmissions.workspaceId, workspaceId),
              eq(intakeSubmissions.taskId, taskId),
              isNull(intakeSubmissions.activatedAt),
            ),
          )
          .returning({ id: intakeSubmissions.taskId });
        if (activated) {
          const [created] = await tx
            .select({ id: taskEvents.id })
            .from(taskEvents)
            .where(
              and(
                eq(taskEvents.workspaceId, workspaceId),
                eq(taskEvents.taskId, taskId),
                or(eq(taskEvents.source, "form"), eq(taskEvents.source, "email")),
              ),
            )
            .orderBy(asc(taskEvents.id))
            .limit(1);
          if (created) await queueAutomationEvent(tx, workspaceId, taskId, created.id, ["task_created"]);
        }
      } else {
        await withAutomationScope(false, placeTask);
      }
    }
    const details = {
      snoozedUntil: until,
      lastDecision: decision,
      decidedBy: actorId,
      decidedAt: new Date(now),
    };
    await tx
      .insert(intakeTriage)
      .values({ taskId, workspaceId, ...details })
      .onConflictDoUpdate({ target: intakeTriage.taskId, set: details });
    await recordChanges(tx, workspaceId, actorId, [
      { entity: "intake_triage", entityId: taskId, action: "upsert" },
    ]);
  });
  if (notices.length) onNotified(notices);
}
