"use client";

import {
  riskActionSchema,
  riskControlEffectiveness,
  riskControlSchema,
  riskControlTypes,
  riskCreateTaskSchema,
  riskReferenceSchema,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { getRisk } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { control, Field, labelFor, OwnerSelect, riskApi, textarea, valueOf, WriteForm } from "../forms";

type Detail = Awaited<ReturnType<typeof getRisk>>;
type Control = Detail["controls"][number];
type Action = Detail["actions"][number];
type PickerKind = "task" | "objective" | "hse_record";
type Choice = { id: string; title: string };
const recordLabels: Record<PickerKind, string> = {
  task: "Task",
  objective: "Governance objective",
  hse_record: "HSE register",
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 border-t pt-4">
      <h2 className="font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Editor({ summary, children }: { summary: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return open ? (
    <div className="rounded-lg border p-3">{children(() => setOpen(false))}</div>
  ) : (
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
      {summary}
    </Button>
  );
}

function Remove({ item, onRemove }: { item: string; onRemove: () => Promise<void> }) {
  return (
    <Editor summary={`Remove ${item}`}>
      {(close) => (
        <WriteForm
          submit={`Remove ${item}`}
          onCancel={close}
          onSave={async () => {
            await onRemove();
            close();
          }}
        >
          <p className="text-sm">Remove this {item} from the risk?</p>
        </WriteForm>
      )}
    </Editor>
  );
}

export function RiskControls({ riskId, controls }: { riskId: string; controls: Detail["controls"] }) {
  const { slug, can, idx } = useWorkspace();
  const canWrite = can("risk", "write");
  return (
    <Section title="Controls">
      {controls.length ? (
        <ul className="divide-y rounded-lg border">
          {controls.map((row) => (
            <li className="space-y-2 p-3" key={row.id}>
              <p className="text-sm whitespace-pre-wrap">{row.description}</p>
              <p className="text-xs text-muted-foreground">
                {labelFor(row.type)} · {labelFor(row.effectiveness)} ·{" "}
                {row.ownerId ? (idx.users.get(row.ownerId)?.name ?? "Former member") : "Unassigned"}
              </p>
              {canWrite && (
                <div className="flex flex-wrap gap-2">
                  <Editor summary="Edit control">
                    {(close) => <ControlForm riskId={riskId} current={row} close={close} />}
                  </Editor>
                  <Remove
                    item="control"
                    onRemove={async () => {
                      await unwrap(
                        riskApi().risks[":id"].controls[":childId"].$delete({
                          param: { slug, id: riskId, childId: row.id },
                        }),
                      );
                    }}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No controls recorded.</p>
      )}
      {canWrite && (
        <Editor summary="Add control">{(close) => <ControlForm riskId={riskId} close={close} />}</Editor>
      )}
    </Section>
  );
}

function ControlForm({ riskId, current, close }: { riskId: string; current?: Control; close: () => void }) {
  const { slug, viewer } = useWorkspace();
  return (
    <WriteForm
      submit={current ? "Save control" : "Add control"}
      onCancel={close}
      onSave={async (data) => {
        const json = riskControlSchema.parse({
          description: valueOf(data, "description"),
          ownerId: valueOf(data, "ownerId"),
          type: valueOf(data, "type"),
          effectiveness: valueOf(data, "effectiveness"),
        });
        const base = riskApi().risks[":id"].controls;
        const param = { slug, id: riskId };
        if (current) await unwrap(base[":childId"].$put({ param: { ...param, childId: current.id }, json }));
        else await unwrap(base.$post({ param, json }));
        close();
      }}
    >
      <Field label="Description">
        <textarea
          name="description"
          className={textarea}
          defaultValue={current?.description}
          required
          maxLength={10000}
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Owner">
          <OwnerSelect current={current ? current.ownerId : viewer.id} />
        </Field>
        <Field label="Type">
          <select name="type" className={control} defaultValue={current?.type}>
            {riskControlTypes.map((type) => (
              <option key={type} value={type}>
                {labelFor(type)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Effectiveness">
          <select name="effectiveness" className={control} defaultValue={current?.effectiveness}>
            {riskControlEffectiveness.map((value) => (
              <option key={value} value={value}>
                {labelFor(value)}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </WriteForm>
  );
}

export function RiskActions({ riskId, actions }: { riskId: string; actions: Detail["actions"] }) {
  const { slug, can } = useWorkspace();
  const canWrite = can("risk", "write");
  return (
    <Section title="Treatment actions">
      {actions.length ? (
        <ul className="divide-y rounded-lg border">
          {actions.map((row) => (
            <li className="space-y-2 p-3" key={row.id}>
              <p className="text-sm whitespace-pre-wrap">{row.description}</p>
              <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                <span>{row.completedAt ? "Completed" : "Open"}</span>
                {row.task && can("tasks") && (
                  <Link className="underline" href={`/${slug}/task/${row.task.id}`}>
                    {row.task.title} · {row.task.completedAt ? "Task complete" : "Linked task"}
                  </Link>
                )}
                {row.taskId && !row.task && can("tasks") && <span>Linked task unavailable</span>}
              </div>
              {canWrite && (
                <div className="flex flex-wrap gap-2">
                  <Editor summary="Edit action">
                    {(close) => <ActionForm riskId={riskId} row={row} close={close} />}
                  </Editor>
                  {can("tasks", "write") && !row.taskId && (
                    <Editor summary="Create task">
                      {(close) => <TaskForm riskId={riskId} row={row} close={close} />}
                    </Editor>
                  )}
                  <Remove
                    item="action"
                    onRemove={async () => {
                      await unwrap(
                        riskApi().risks[":id"].actions[":childId"].$delete({
                          param: { slug, id: riskId, childId: row.id },
                        }),
                      );
                    }}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No treatment actions recorded.</p>
      )}
      {canWrite && (
        <Editor summary="Add treatment action">
          {(close) => <ActionForm riskId={riskId} close={close} />}
        </Editor>
      )}
    </Section>
  );
}

function ActionForm({ riskId, row, close }: { riskId: string; row?: Action; close: () => void }) {
  const { slug, can } = useWorkspace();
  return (
    <WriteForm
      submit={row ? "Save action" : "Add action"}
      onCancel={close}
      onSave={async (data) => {
        const taskId = valueOf(data, "targetId") || null;
        const json = riskActionSchema.parse({
          description: valueOf(data, "description"),
          completed: data.has("completed"),
          ...(can("tasks") && taskId !== (row?.taskId ?? null) ? { taskId } : {}),
        });
        const base = riskApi().risks[":id"].actions;
        const param = { slug, id: riskId };
        if (row) await unwrap(base[":childId"].$put({ param: { ...param, childId: row.id }, json }));
        else await unwrap(base.$post({ param, json }));
        close();
      }}
    >
      <Field label="Action description">
        <textarea
          className={textarea}
          name="description"
          defaultValue={row?.description}
          required
          maxLength={10000}
        />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="completed" defaultChecked={!!row?.completedAt} /> Mark action complete
      </label>
      {can("tasks") && (
        <RecordPicker
          kind="task"
          selected={
            row?.task ?? (row?.taskId ? { id: row.taskId, title: "Linked task unavailable" } : undefined)
          }
        />
      )}
    </WriteForm>
  );
}

function TaskForm({ riskId, row, close }: { riskId: string; row: Action; close: () => void }) {
  const { slug, idx } = useWorkspace();
  return (
    <WriteForm
      submit="Create and link task"
      onCancel={close}
      onSave={async (data) => {
        const json = riskCreateTaskSchema.parse({
          title: valueOf(data, "title"),
          teamId: valueOf(data, "teamId"),
          dueDate: valueOf(data, "dueDate") || undefined,
        });
        await unwrap(
          riskApi().risks[":id"].actions[":childId"].task.$post({
            param: { slug, id: riskId, childId: row.id },
            json,
          }),
        );
        close();
      }}
    >
      <Field label="Task title">
        <input
          name="title"
          className={control}
          defaultValue={row.description.slice(0, 300)}
          required
          maxLength={300}
        />
      </Field>
      <Field label="Team">
        <select name="teamId" className={control} required defaultValue="">
          <option value="">Choose a team</option>
          {[...idx.teams.values()].map((team) => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Due date">
        <input name="dueDate" type="date" className={control} />
      </Field>
    </WriteForm>
  );
}

export function RiskReferences({ riskId, references }: { riskId: string; references: Detail["references"] }) {
  const { slug, can } = useWorkspace();
  const canWrite = can("risk", "write");
  const kinds = (["objective", "hse_record"] as const).filter((kind) =>
    can(kind === "objective" ? "governance" : "hse"),
  );
  const visible = references.filter((ref) => kinds.includes(ref.objectiveId ? "objective" : "hse_record"));
  if (!kinds.length) return null;

  return (
    <Section title="Linked records">
      {visible.length ? (
        <ul className="divide-y rounded-lg border">
          {visible.map((ref) => {
            const record = ref.objective ?? ref.hseRecord;
            const kind = ref.objectiveId ? "objective" : "hse_record";
            const href = ref.objective
              ? `/${slug}/governance/objectives#objective-${ref.objective.id}`
              : `/${slug}/hse/registers/${ref.hseRecord?.id}`;
            return (
              <li className="flex flex-wrap items-center gap-3 p-3 text-sm" key={ref.id}>
                <span className="text-muted-foreground">{recordLabels[kind]}</span>
                {record ? (
                  <Link className="underline" href={href}>
                    {record.title}
                  </Link>
                ) : (
                  <span>Record unavailable</span>
                )}
                {canWrite && (
                  <Remove
                    item="link"
                    onRemove={async () => {
                      await unwrap(
                        riskApi().risks[":id"].references[":childId"].$delete({
                          param: { slug, id: riskId, childId: ref.id },
                        }),
                      );
                    }}
                  />
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No records linked.</p>
      )}
      {canWrite && (
        <div className="flex flex-wrap gap-2">
          {kinds.map((kind) => (
            <Editor summary={`Link ${recordLabels[kind].toLowerCase()}`} key={kind}>
              {(close) => (
                <WriteForm
                  submit="Link record"
                  onCancel={close}
                  onSave={async (data) => {
                    const json = riskReferenceSchema.parse({ kind, targetId: valueOf(data, "targetId") });
                    await unwrap(
                      riskApi().risks[":id"].references.$post({ param: { slug, id: riskId }, json }),
                    );
                    close();
                  }}
                >
                  <RecordPicker kind={kind} required />
                </WriteForm>
              )}
            </Editor>
          ))}
        </div>
      )}
    </Section>
  );
}

function RecordPicker({
  kind,
  selected,
  required,
}: {
  kind: PickerKind;
  selected?: Choice;
  required?: boolean;
}) {
  const { slug } = useWorkspace();
  const [selection, setSelection] = useState(selected?.id ?? "");
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<Choice[] | null>(null);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = recordLabels[kind];
  const pageSize = 50;
  async function load(start = 0) {
    setBusy(true);
    setError(null);
    try {
      const api = browserApi().v1.workspaces[":slug"];
      const param = { slug };
      if (kind === "task") {
        if (!query.trim()) throw new Error("Enter a task title to search");
        const result = await unwrap(
          api.search.$get({ param, query: { q: query, scope: "tasks", limit: String(pageSize) } }),
        );
        setOptions(result.tasks);
      } else if (kind === "objective") {
        const result = await unwrap(api.governance.objectives.$get({ param }));
        setOptions(result.objectives);
      } else {
        const result = await unwrap(
          api.hse.registers.$get({ param, query: { limit: String(pageSize), offset: String(start) } }),
        );
        setOptions(result.records);
        setTotal(result.total);
        setOffset(start);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  const [chosen, setChosen] = useState<Choice | undefined>(selected);
  return (
    <div className="space-y-2">
      <Field label={label}>
        <select
          className={control}
          name="targetId"
          required={required}
          value={selection}
          onChange={(e) => {
            setSelection(e.target.value);
            setChosen(options?.find((option) => option.id === e.target.value) ?? chosen);
          }}
        >
          <option value="">{required ? `Choose ${label.toLowerCase()}` : "No linked task"}</option>
          {chosen && !options?.some((choice) => choice.id === chosen.id) && (
            <option value={chosen.id}>{chosen.title}</option>
          )}
          {options?.map((option) => (
            <option key={option.id} value={option.id}>
              {option.title}
            </option>
          ))}
        </select>
      </Field>
      <div className="flex flex-wrap items-end gap-2">
        {kind === "task" && (
          <Field label="Find a task">
            <input
              className={control}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (!busy) void load();
                }
              }}
            />
          </Field>
        )}
        <Button size="sm" type="button" variant="outline" disabled={busy} onClick={() => void load()}>
          {busy ? "Loading…" : kind === "task" ? "Search tasks" : "Load choices"}
        </Button>
        {offset > 0 && (
          <Button
            size="sm"
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => void load(offset - pageSize)}
          >
            Previous choices
          </Button>
        )}
        {offset + pageSize < total && (
          <Button
            size="sm"
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => void load(offset + pageSize)}
          >
            More choices
          </Button>
        )}
      </div>
      {options?.length === 0 && <p className="text-xs text-muted-foreground">No matching records.</p>}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
