"use client";

import {
  serviceDeskCannedReplySchema,
  serviceDeskPriorityKeys,
  serviceDeskTargetOverridesSchema,
  type ServiceDeskCannedReplyInput,
  type ServiceDeskTarget,
  type ServiceDeskTargetOverrides,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { SalesPicker } from "@/app/[workspace]/sales/sales-picker";
import { intakeControl } from "@/components/intake-submission";
import { priorityLabels } from "@/components/service-desk";
import { browserApi, errorMessage, unwrap, unwrapEmpty } from "@/lib/auth-client";
import type { ServiceDeskQueue } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace-store";

type SavedReply = ServiceDeskCannedReplyInput & { id: string; revision: string };
const serviceDesk = () => browserApi().v1.workspaces[":slug"]["service-desk"];

export function SavedReplies({ queues }: { queues: ServiceDeskQueue[] }) {
  const { slug, sync } = useWorkspace();
  const [replies, setReplies] = useState<SavedReply[]>();
  const [draft, setDraft] = useState<{ values: ServiceDeskCannedReplyInput; saved?: SavedReply }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const opened = useRef(false);
  const refresh = useCallback(async () => {
    const { replies } = await unwrap(serviceDesk()["canned-replies"].$get({ param: { slug }, query: {} }));
    setReplies(replies);
  }, [slug]);
  useEffect(
    () =>
      sync.onChanges((changes) => {
        if (opened.current && changes.some((change) => change.entity === "service_desk_canned_reply"))
          void refresh().catch((err) => setError(errorMessage(err)));
      }),
    [refresh, sync],
  );

  async function change(operation: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await operation();
      setDraft(undefined);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const parsed = serviceDeskCannedReplySchema.safeParse(draft.values);
    if (!parsed.success) {
      setError("Enter a title and reply.");
      return;
    }
    const api = serviceDesk()["canned-replies"];
    if (draft.saved) {
      const { id: cannedId, revision } = draft.saved;
      await change(() =>
        unwrap(api[":cannedId"].$put({ param: { slug, cannedId }, json: { revision, reply: parsed.data } })),
      );
    } else {
      await change(() => unwrap(api.$post({ param: { slug }, json: parsed.data })));
    }
  }

  const patch = (fields: Partial<ServiceDeskCannedReplyInput>) =>
    setDraft((current) => current && { ...current, values: { ...current.values, ...fields } });

  return (
    <details
      className="rounded-lg border bg-card p-4"
      onToggle={(event) => {
        if (event.currentTarget.open && !opened.current) {
          opened.current = true;
          void refresh().catch((err) => setError(errorMessage(err)));
        }
      }}
    >
      <summary className="cursor-pointer font-semibold">Saved replies</summary>
      <div className="mt-4 grid gap-3">
        {replies?.length ? (
          <ul className="divide-y">
            {replies.map((reply) => (
              <li key={reply.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                <span className="font-medium">{reply.title}</span>
                <span className="mr-auto text-muted-foreground">
                  {reply.queueId
                    ? (queues.find((queue) => queue.id === reply.queueId)?.name ?? "Archived queue")
                    : "All queues"}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    setError("");
                    setDraft({
                      values: { title: reply.title, body: reply.body, queueId: reply.queueId },
                      saved: reply,
                    });
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => {
                    if (window.confirm(`Delete “${reply.title}”?`))
                      void change(() =>
                        unwrapEmpty(
                          serviceDesk()["canned-replies"][":cannedId"].$delete({
                            param: { slug, cannedId: reply.id },
                            query: { revision: reply.revision },
                          }),
                        ),
                      );
                  }}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            {replies ? "No saved replies." : "Loading saved replies…"}
          </p>
        )}
        {draft ? (
          <form className="grid max-w-xl gap-3" onSubmit={save}>
            <label className="grid gap-1 text-sm">
              Title
              <input
                className={intakeControl}
                required
                maxLength={120}
                value={draft.values.title}
                onChange={(event) => patch({ title: event.target.value })}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Available in
              <select
                className={intakeControl}
                value={draft.values.queueId ?? ""}
                onChange={(event) => patch({ queueId: event.target.value || null })}
              >
                <option value="">All queues</option>
                {queues.map((queue) => (
                  <option key={queue.id} value={queue.id}>
                    {queue.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              Reply
              <textarea
                className={intakeControl}
                required
                rows={5}
                maxLength={10_000}
                value={draft.values.body}
                onChange={(event) => patch({ body: event.target.value })}
                aria-describedby="saved-reply-variables"
              />
            </label>
            <p id="saved-reply-variables" className="text-xs text-muted-foreground">
              Placeholders{" "}
              {["requester_name", "ticket_number", "status_link", "agent_name"].map((key) => (
                <code key={key} className="mr-2">{`{{${key}}}`}</code>
              ))}
            </p>
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={busy}>
                Save reply
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(undefined)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="justify-self-start"
            disabled={busy}
            onClick={() => {
              setError("");
              setDraft({ values: { title: "", body: "", queueId: null } });
            }}
          >
            New saved reply
          </Button>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </details>
  );
}

const targetKinds = [
  ["firstResponseMinutes", "First response"],
  ["resolutionMinutes", "Resolution"],
] as const;

export function CustomerTargets() {
  const { slug } = useWorkspace();
  const [customer, setCustomer] = useState<{ id: string; label: string }>();
  return (
    <details className="rounded-lg border bg-card p-4">
      <summary className="cursor-pointer font-semibold">Customer targets</summary>
      <div className="mt-4 grid max-w-xl gap-3">
        <SalesPicker
          slug={slug}
          kind="customers"
          value={customer?.id ?? ""}
          label={customer?.label ?? ""}
          onChange={(id, label) => setCustomer(id ? { id, label } : undefined)}
        />
        {customer && <CustomerTargetEditor key={customer.id} slug={slug} customerId={customer.id} />}
      </div>
    </details>
  );
}

function CustomerTargetEditor({ slug, customerId }: { slug: string; customerId: string }) {
  const [targets, setTargets] = useState<ServiceDeskTargetOverrides>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let active = true;
    void unwrap(serviceDesk()["customer-targets"][":customerId"].$get({ param: { slug, customerId } }))
      .then((result) => {
        if (active) setTargets(result.targets);
      })
      .catch((err) => {
        if (active) setError(errorMessage(err));
      });
    return () => {
      active = false;
    };
  }, [slug, customerId]);

  function setTarget(
    priority: (typeof serviceDeskPriorityKeys)[number],
    field: keyof ServiceDeskTarget,
    value: number | null | undefined,
  ) {
    setSaved(false);
    setTargets((current) => {
      const target = { ...current?.[priority] };
      if (value === undefined) delete target[field];
      else target[field] = value;
      return { ...current, [priority]: target };
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const parsed = serviceDeskTargetOverridesSchema.safeParse(targets);
      if (!parsed.success) throw new Error("Enter a target between 1 and 525,600 minutes.");
      await unwrap(
        serviceDesk()["customer-targets"][":customerId"].$put({
          param: { slug, customerId },
          json: parsed.data,
        }),
      );
      setSaved(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!targets)
    return (
      <p role={error ? "alert" : "status"} className="text-sm">
        {error || "Loading targets…"}
      </p>
    );
  return (
    <form className="grid gap-3" onSubmit={submit}>
      <p className="text-sm text-muted-foreground">
        These targets apply across queues. Each clock can inherit the queue target, have no target, or use a
        custom number of minutes.
      </p>
      {serviceDeskPriorityKeys.map((priority) => (
        <fieldset key={priority} className="grid gap-2 rounded-md border p-3 sm:grid-cols-2" disabled={busy}>
          <legend className="px-1 text-sm font-medium">{priorityLabels[priority]}</legend>
          {targetKinds.map(([field, label]) => {
            const value = targets[priority]?.[field];
            return (
              <div key={field} className="grid content-start gap-1">
                <label className="grid gap-1 text-sm">
                  {label}
                  <select
                    className={intakeControl}
                    value={value === undefined ? "inherit" : value === null ? "none" : "custom"}
                    onChange={(event) => {
                      const mode = event.target.value;
                      setTarget(
                        priority,
                        field,
                        mode === "inherit" ? undefined : mode === "none" ? null : 60,
                      );
                    }}
                  >
                    <option value="inherit">Use queue target</option>
                    <option value="none">No target</option>
                    <option value="custom">Custom target</option>
                  </select>
                </label>
                {typeof value === "number" && (
                  <label className="grid gap-1 text-sm">
                    {label} in minutes
                    <input
                      className={intakeControl}
                      required
                      type="number"
                      min={1}
                      max={525600}
                      value={Number.isNaN(value) ? "" : value}
                      onChange={(event) => setTarget(priority, field, event.target.valueAsNumber)}
                    />
                  </label>
                )}
              </div>
            );
          })}
        </fieldset>
      ))}
      <Button type="submit" size="sm" className="justify-self-start" disabled={busy}>
        Save targets
      </Button>
      {saved && (
        <p role="status" className="text-sm">
          Targets saved.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
