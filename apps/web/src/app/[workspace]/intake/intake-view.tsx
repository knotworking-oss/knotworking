"use client";

import {
  docToPlainText,
  intakeFormSchema,
  type IntakeDecision,
  type IntakeFormInput,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { IntakeSubmission, intakeControl } from "@/components/intake-submission";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import type { getIntakeForms, getIntakeTriage, getTaskCustomFields } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace-store";

type Forms = Awaited<ReturnType<typeof getIntakeForms>>["forms"];
type Queue = Awaited<ReturnType<typeof getIntakeTriage>>;
type Definitions = Awaited<ReturnType<typeof getTaskCustomFields>>["fields"];

const builtins = [
  { id: "title", name: "Task title" },
  { id: "description", name: "Description" },
  { id: "priority", name: "Priority" },
  { id: "estimateMinutes", name: "Estimate (minutes)" },
  { id: "startDate", name: "Start date" },
  { id: "dueDate", name: "Due date" },
];
const requesterTargets = [
  { id: "requesterEmail", name: "Requester email" },
  { id: "requesterName", name: "Requester name" },
];
const openTypes = ["backlog", "unstarted", "started"];

export function IntakeView({
  forms,
  queue,
  definitions,
  teamId,
  snoozed,
}: {
  forms: Forms;
  queue: Queue;
  definitions: Definitions;
  teamId?: string;
  snoozed: boolean;
}) {
  const { slug, can, idx } = useWorkspace();
  const router = useRouter();
  const [selected, setSelected] = useState("");
  const [editor, setEditor] = useState<string | null>(null);
  const canWrite = can("intake", "write") && can("tasks", "write");
  const canManage = can("intake", "manage") && canWrite;
  const editing = forms.find((row) => row.id === editor);
  const path = (team?: string, sleeping = false, before?: string) => {
    const params = new URLSearchParams();
    if (team) params.set("team", team);
    if (sleeping) params.set("snoozed", "true");
    if (before) params.set("before", before);
    return `/${slug}/intake?${params}`;
  };

  return (
    <div className="space-y-8">
      <section className="space-y-4" aria-labelledby="intake-queue">
        <h2 id="intake-queue" className="text-lg font-semibold">
          Team triage
        </h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 text-sm">
            Team
            <select
              className={intakeControl}
              value={teamId ?? ""}
              onChange={(event) => router.push(path(event.target.value, snoozed))}
            >
              {[...idx.teams.values()].map((team) => (
                <option value={team.id} key={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
          </label>
          <Button variant="outline" asChild>
            <Link href={path(teamId, !snoozed)}>{snoozed ? "Show active" : "Show snoozed"}</Link>
          </Button>
        </div>
        {queue.items.length ? (
          <ul className="divide-y rounded-lg border bg-card">
            {queue.items.map((item) => (
              <TriageItem key={item.id} item={item} canWrite={canWrite} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            {snoozed ? "No snoozed requests." : "No requests awaiting triage."}
          </p>
        )}
        {queue.nextCursor && (
          <Link className="text-sm underline" href={path(teamId, snoozed, queue.nextCursor)}>
            Older requests
          </Link>
        )}
      </section>
      <section className="space-y-4 border-t pt-6" aria-labelledby="intake-forms">
        <div className="flex items-center justify-between gap-3">
          <h2 id="intake-forms" className="text-lg font-semibold">
            Submission forms
          </h2>
          {canManage && (
            <Button variant="outline" onClick={() => setEditor("new")}>
              New form
            </Button>
          )}
        </div>
        <ul className="divide-y rounded-lg border bg-card empty:hidden">
          {forms.map((form) => (
            <li key={form.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="mr-auto font-medium">{form.name}</span>
              {form.configuration && !form.configuration.enabled ? (
                <span className="text-sm">Disabled</span>
              ) : (
                <>
                  {canWrite && (
                    <Button variant="outline" onClick={() => setSelected(form.id)}>
                      Open form
                    </Button>
                  )}
                  {form.visibility === "public" && (
                    <Button variant="outline" asChild>
                      <Link href={`/public/intake/${slug}/${form.id}`}>Public link</Link>
                    </Button>
                  )}
                </>
              )}
              {canManage && (
                <Button variant="ghost" onClick={() => setEditor(form.id)}>
                  Edit
                </Button>
              )}
            </li>
          ))}
        </ul>
        {!forms.length && <p className="text-sm text-muted-foreground">No forms are available.</p>}
        {selected && (
          <div className="space-y-2">
            <Button variant="ghost" onClick={() => setSelected("")}>
              Close form
            </Button>
            <IntakeSubmission key={selected} slug={slug} formId={selected} />
          </div>
        )}
        {canManage && editor && (
          <FormEditor key={editor} form={editing} definitions={definitions} close={() => setEditor(null)} />
        )}
      </section>
    </div>
  );
}

function TriageItem({ item, canWrite }: { item: Queue["items"][number]; canWrite: boolean }) {
  const { slug, idx, tasks } = useWorkspace();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [duplicate, setDuplicate] = useState(false);
  const [target, setTarget] = useState("");
  const [stateId, setStateId] = useState("");
  const states = idx.boot.workflowStates.filter(
    (state) => state.teamId === item.teamId && openTypes.includes(state.type),
  );

  async function decide(json: IntakeDecision) {
    setBusy(true);
    setError("");
    try {
      await unwrap(
        browserApi().v1.workspaces[":slug"].intake.triage[":taskId"].$post({
          param: { slug, taskId: item.id },
          json,
        }),
      );
      router.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="space-y-3 p-4">
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <Link href={`/${slug}/task/${item.id}`} className="font-medium underline-offset-2 hover:underline">
          {item.reference && `${item.reference} · `}
          {item.title}
        </Link>
        {item.projectId && (
          <span className="text-sm text-muted-foreground">{idx.projects.get(item.projectId)?.name}</span>
        )}
      </div>
      {item.description && (
        <p className="line-clamp-3 text-sm break-words whitespace-pre-wrap text-muted-foreground">
          {docToPlainText(item.description)}
        </p>
      )}
      {item.snoozedUntil && new Date(item.snoozedUntil).getTime() > Date.now() && (
        <p className="text-sm">
          Snoozed until{" "}
          <time dateTime={item.snoozedUntil}>
            {new Date(item.snoozedUntil).toLocaleString("en-GB", {
              timeZone: idx.boot.workspace.timeZone,
              dateStyle: "medium",
              timeStyle: "short",
            })}
          </time>
        </p>
      )}
      {canWrite && (
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Acceptance state"
            className={intakeControl}
            value={stateId}
            onChange={(event) => setStateId(event.target.value)}
          >
            <option value="">Default acceptance state</option>
            {states.map((state) => (
              <option key={state.id} value={state.id}>
                {state.name}
              </option>
            ))}
          </select>
          <Button
            disabled={busy}
            onClick={() => void decide({ action: "accept", stateId: stateId || undefined })}
          >
            Accept
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => void decide({ action: "decline" })}>
            Decline
          </Button>
          <Button variant="outline" disabled={busy} onClick={() => setDuplicate(!duplicate)}>
            Mark duplicate
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void decide({
                action: "snooze",
                until: new Date(Date.now() + 86_400_000).toISOString(),
              })
            }
          >
            Snooze for 24 hours
          </Button>
          {item.snoozedUntil && (
            <Button variant="ghost" disabled={busy} onClick={() => void decide({ action: "wake" })}>
              Wake
            </Button>
          )}
        </div>
      )}
      {duplicate && canWrite && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void decide({ action: "duplicate", targetId: target });
          }}
        >
          <label className="grid gap-1 text-sm">
            Original task or task ID
            <input
              className={intakeControl}
              required
              list={`original-${item.id}`}
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            />
            <datalist id={`original-${item.id}`}>
              {tasks
                .filter((task) => task.id !== item.id)
                .slice(0, 200)
                .map((task) => (
                  <option key={task.id} value={task.id}>
                    {task.title}
                  </option>
                ))}
            </datalist>
          </label>
          <Button disabled={busy}>Confirm duplicate</Button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}

function FormEditor({
  form,
  definitions,
  close,
}: {
  form?: Forms[number];
  definitions: Definitions;
  close: () => void;
}) {
  const { idx, slug, can } = useWorkspace();
  const router = useRouter();
  const config = form?.configuration;
  const [baseRevision] = useState(config?.revision);
  const [draft, setDraft] = useState<IntakeFormInput>(() =>
    config
      ? {
          name: form!.name,
          visibility: form!.visibility,
          teamId: config.teamId,
          projectId: config.projectId,
          triageStateId: config.triageStateId,
          acceptStateId: config.acceptStateId,
          fields: config.fields,
          enabled: config.enabled,
          emailEnabled: config.emailEnabled,
        }
      : {
          name: "",
          visibility: "members",
          teamId: "",
          projectId: null,
          triageStateId: "",
          acceptStateId: "",
          fields: [
            { target: "title", label: "Title", required: true },
            { target: "description", label: "Description", required: false },
          ],
          enabled: true,
          emailEnabled: false,
        },
  );
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const states = idx.boot.workflowStates.filter((state) => state.teamId === draft.teamId);
  const targets = [
    ...builtins,
    // Requester fields open service desk tickets with someone to reply to.
    ...(can("service_desk") ? requesterTargets : []),
    ...definitions.filter(
      (field) =>
        field.target === "task" &&
        field.type !== "person" &&
        (!field.teamId || field.teamId === draft.teamId) &&
        (!field.projectId || field.projectId === draft.projectId),
    ),
  ];
  const available = targets.filter((field) => !draft.fields.some((row) => row.target === field.id));
  const patch = (data: Partial<IntakeFormInput>) => setDraft((current) => ({ ...current, ...data }));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = intakeFormSchema.safeParse(draft);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the form settings");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const endpoint = browserApi().v1.workspaces[":slug"].intake.forms;
      if (form && baseRevision)
        await unwrap(
          endpoint[":formId"].$put({
            param: { slug, formId: form.id },
            json: { form: parsed.data, revision: baseRevision },
          }),
        );
      else await unwrap(endpoint.$post({ param: { slug }, json: parsed.data }));
      router.refresh();
      close();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="grid max-w-2xl gap-4 rounded-lg border bg-card p-5 text-sm">
      <h3 className="font-semibold">{form ? "Edit form" : "New form"}</h3>
      <label className="grid gap-1">
        Form name
        <input
          className={intakeControl}
          value={draft.name}
          maxLength={100}
          required
          onChange={(e) => patch({ name: e.target.value })}
        />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1">
          Team
          <select
            className={intakeControl}
            value={draft.teamId}
            required={draft.enabled}
            onChange={(e) =>
              patch({ teamId: e.target.value, projectId: null, triageStateId: "", acceptStateId: "" })
            }
          >
            <option value="">Choose team</option>
            {[...idx.teams.values()].map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1">
          Project
          <select
            className={intakeControl}
            value={draft.projectId ?? ""}
            onChange={(e) => patch({ projectId: e.target.value || null })}
          >
            <option value="">No project</option>
            {idx.boot.projectTeams
              .filter((link) => link.teamId === draft.teamId)
              .map((link) => (
                <option key={link.projectId} value={link.projectId}>
                  {idx.projects.get(link.projectId)?.name}
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1">
          Triage state
          <select
            className={intakeControl}
            value={draft.triageStateId}
            required={draft.enabled}
            onChange={(e) => patch({ triageStateId: e.target.value })}
          >
            <option value="">Choose a Triage state</option>
            {states
              .filter((state) => state.type === "triage")
              .map((state) => (
                <option key={state.id} value={state.id}>
                  {state.name}
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1">
          Default acceptance state
          <select
            className={intakeControl}
            value={draft.acceptStateId}
            required={draft.enabled}
            onChange={(e) => patch({ acceptStateId: e.target.value })}
          >
            <option value="">Choose an open state</option>
            {states
              .filter((state) => openTypes.includes(state.type))
              .map((state) => (
                <option key={state.id} value={state.id}>
                  {state.name}
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1">
          Visibility
          <select
            className={intakeControl}
            value={draft.visibility}
            onChange={(e) => patch({ visibility: e.target.value === "public" ? "public" : "members" })}
          >
            <option value="members">Workspace members</option>
            <option value="public">Public link</option>
          </select>
        </label>
      </div>
      <div className="flex flex-wrap gap-4">
        <label>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />{" "}
          Enabled
        </label>
        <label>
          <input
            type="checkbox"
            checked={draft.emailEnabled}
            onChange={(e) => patch({ emailEnabled: e.target.checked })}
          />{" "}
          Allow inbound email relay
        </label>
      </div>
      <fieldset className="space-y-3 border-t pt-3">
        <legend className="font-medium">Form fields</legend>
        {draft.fields.map((field) => (
          <div key={field.target} className="flex flex-wrap items-end gap-3">
            <label className="grid flex-1 gap-1">
              Label for {targets.find((row) => row.id === field.target)?.name ?? "unavailable custom field"}
              <input
                className={intakeControl}
                value={field.label}
                maxLength={100}
                required
                onChange={(e) =>
                  patch({
                    fields: draft.fields.map((row) =>
                      row.target === field.target ? { ...row, label: e.target.value } : row,
                    ),
                  })
                }
              />
            </label>
            <label className="my-2">
              <input
                type="checkbox"
                checked={field.required}
                disabled={field.target === "title"}
                onChange={(e) =>
                  patch({
                    fields: draft.fields.map((row) =>
                      row.target === field.target ? { ...row, required: e.target.checked } : row,
                    ),
                  })
                }
              />{" "}
              Required
            </label>
            {field.target !== "title" && (
              <Button
                variant="ghost"
                type="button"
                aria-label={`Remove ${field.label}`}
                onClick={() => patch({ fields: draft.fields.filter((row) => row.target !== field.target) })}
              >
                Remove
              </Button>
            )}
          </div>
        ))}
        {draft.fields.length < 12 && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid gap-1">
              Map task field
              <select className={intakeControl} value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">Choose field</option>
                {available.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
            </label>
            <Button
              variant="outline"
              type="button"
              disabled={!target}
              onClick={() => {
                const field = available.find((row) => row.id === target);
                if (!field) return;
                patch({ fields: [...draft.fields, { target, label: field.name, required: false }] });
                setTarget("");
              }}
            >
              Add field
            </Button>
          </div>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button disabled={busy}>{busy ? "Saving…" : "Save form"}</Button>
        <Button type="button" variant="ghost" onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
