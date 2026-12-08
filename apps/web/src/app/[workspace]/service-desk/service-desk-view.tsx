"use client";

import {
  defaultServiceDeskTargets,
  effectiveTimeZone,
  serviceDeskPriorityKeys,
  serviceDeskQueueSchema,
  type ServiceDeskQueueInput,
  type ServiceDeskSchedule,
  type ServiceDeskTargets,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { intakeControl } from "@/components/intake-submission";
import {
  priorityLabels,
  ScheduleEditor,
  TargetsEditor,
  targetSummary,
  TicketTargets,
} from "@/components/service-desk";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import type { getServiceDeskSatisfaction, ServiceDeskQueue, ServiceDeskTicketRow } from "@/lib/api";
import { relativeTime } from "@/lib/relative-time";
import { useWorkspace } from "@/lib/workspace-store";

import { CustomerTargets, SavedReplies } from "./service-desk-settings";

type Status = "open" | "breached" | "resolved";
const statuses: { id: Status; label: string }[] = [
  { id: "open", label: "Open" },
  { id: "breached", label: "Missed targets" },
  { id: "resolved", label: "Resolved" },
];

export function ServiceDeskView({
  queues,
  tickets,
  filter,
  satisfaction,
}: {
  queues: ServiceDeskQueue[];
  tickets: { items: ServiceDeskTicketRow[]; nextCursor: string | null };
  filter: { queueId?: string; status: Status };
  satisfaction: Awaited<ReturnType<typeof getServiceDeskSatisfaction>>["queues"];
}) {
  const { slug, can, idx } = useWorkspace();
  const router = useRouter();
  const [editor, setEditor] = useState<string | null>(null);
  const canManage = can("service_desk", "manage") && can("tasks", "read");
  const path = (patch: { queue?: string; status?: Status; before?: string }) => {
    const next = { queue: filter.queueId, status: filter.status, ...patch };
    const params = new URLSearchParams();
    if (next.queue) params.set("queue", next.queue);
    if (next.status !== "open") params.set("status", next.status);
    if (patch.before) params.set("before", patch.before);
    return `/${slug}/service-desk${params.size ? `?${params}` : ""}`;
  };

  return (
    <div className="space-y-8">
      <section className="space-y-4" aria-labelledby="service-desk-tickets">
        <h2 id="service-desk-tickets" className="text-lg font-semibold">
          Tickets
        </h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 text-sm">
            Queue
            <select
              className={intakeControl}
              value={filter.queueId ?? ""}
              onChange={(event) => router.push(path({ queue: event.target.value || undefined }))}
            >
              <option value="">All queues</option>
              {queues.map((queue) => (
                <option key={queue.id} value={queue.id}>
                  {queue.name}
                </option>
              ))}
            </select>
          </label>
          <nav aria-label="Ticket status" className="flex gap-1">
            {statuses.map((status) => (
              <Button
                key={status.id}
                size="sm"
                variant={filter.status === status.id ? "secondary" : "ghost"}
                aria-current={filter.status === status.id ? "page" : undefined}
                asChild
              >
                <Link href={path({ status: status.id })}>{status.label}</Link>
              </Button>
            ))}
          </nav>
        </div>
        {tickets.items.length ? (
          <ul className="divide-y rounded-lg border bg-card">
            {tickets.items.map((ticket) => (
              <li key={ticket.taskId} className="grid gap-1.5 px-4 py-3">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <Link href={`/${slug}/task/${ticket.taskId}`} className="font-medium hover:underline">
                    {ticket.reference && (
                      <span className="mr-2 text-muted-foreground tabular-nums">{ticket.reference}</span>
                    )}
                    {ticket.title}
                  </Link>
                  <span className="text-sm text-muted-foreground">
                    {[
                      ticket.requesterName ?? ticket.requesterEmail ?? "No requester",
                      ticket.queueName,
                      ticket.stateName,
                      ticket.assigneeId
                        ? (idx.users.get(ticket.assigneeId)?.name ?? "Assigned")
                        : "Unassigned",
                      `opened ${relativeTime(ticket.createdAt)}`,
                    ].join(" · ")}
                  </span>
                </div>
                <TicketTargets
                  firstResponse={ticket.firstResponse}
                  resolution={ticket.resolution}
                  waitingSince={ticket.waitingSince}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            {filter.status === "breached"
              ? "No open tickets have missed a target."
              : filter.status === "resolved"
                ? "No resolved tickets."
                : "No open tickets."}
          </p>
        )}
        {tickets.nextCursor && (
          <Link className="text-sm underline" href={path({ before: tickets.nextCursor })}>
            Older tickets
          </Link>
        )}
      </section>

      <section className="space-y-4 border-t pt-6" aria-labelledby="service-desk-queues">
        <div className="flex items-center justify-between gap-3">
          <h2 id="service-desk-queues" className="text-lg font-semibold">
            Queues
          </h2>
          {canManage && editor === null && (
            <Button variant="outline" onClick={() => setEditor("new")}>
              New queue
            </Button>
          )}
        </div>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Each team can have one queue. Intake requests to that team become tickets, timed against the
          queue&apos;s first-response and resolution targets for the task&apos;s priority.
        </p>
        <ul className="divide-y rounded-lg border bg-card empty:hidden">
          {queues.map((queue) => (
            <li key={queue.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <span className="font-medium">{queue.name}</span>
              <span className="text-sm text-muted-foreground">
                {idx.teams.get(queue.teamId)?.name ?? "Archived team"}
              </span>
              {!queue.enabled && <span className="text-sm">Disabled</span>}
              {queue.satisfactionSurvey && <span className="text-sm text-muted-foreground">Survey on</span>}
              {queue.schedule && <span className="text-sm text-muted-foreground">Business hours</span>}
              <span className="mr-auto text-sm text-muted-foreground">
                {serviceDeskPriorityKeys
                  .slice(0, 2)
                  .map(
                    (key) =>
                      `${priorityLabels[key]} ${targetSummary(queue.targets as ServiceDeskTargets, key)}`,
                  )
                  .join(" · ")}
              </span>
              {canManage && editor === null && (
                <Button variant="ghost" size="sm" onClick={() => setEditor(queue.id)}>
                  Edit
                </Button>
              )}
            </li>
          ))}
        </ul>
        {editor !== null && (
          <QueueEditor
            key={editor}
            queue={queues.find((queue) => queue.id === editor)}
            takenTeams={new Set(queues.map((queue) => queue.teamId))}
            onDone={() => {
              setEditor(null);
              router.refresh();
            }}
          />
        )}
      </section>
      {canManage && <SavedReplies queues={queues} />}
      {canManage && can("customers") && <CustomerTargets />}
      <section className="space-y-4 border-t pt-6" aria-labelledby="service-desk-satisfaction">
        <h2 id="service-desk-satisfaction" className="text-lg font-semibold">
          Queue satisfaction
        </h2>
        {satisfaction.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b">
                  {["Queue", "Invitations", "Responses", "Good", "Okay", "Bad"].map((label) => (
                    <th key={label} scope="col" className="px-3 py-2 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {satisfaction.map((queue) => (
                  <tr key={queue.queueId} className="border-b tabular-nums">
                    <th scope="row" className="px-3 py-2 font-medium">
                      {queue.name}
                    </th>
                    {[
                      queue.invitations,
                      queue.good + queue.okay + queue.bad,
                      queue.good,
                      queue.okay,
                      queue.bad,
                    ].map((value, index) => (
                      <td key={index} className="px-3 py-2">
                        {value}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No queues yet.</p>
        )}
      </section>
    </div>
  );
}

function QueueEditor({
  queue,
  takenTeams,
  onDone,
}: {
  queue?: ServiceDeskQueue;
  takenTeams: Set<string>;
  onDone: () => void;
}) {
  const { slug, idx } = useWorkspace();
  const teams = [...idx.teams.values()].filter(
    (team) => team.id === queue?.teamId || !takenTeams.has(team.id),
  );
  const [draft, setDraft] = useState<ServiceDeskQueueInput>(
    queue
      ? {
          name: queue.name,
          teamId: queue.teamId,
          enabled: queue.enabled,
          targets: queue.targets as ServiceDeskTargets,
          schedule: (queue.schedule as ServiceDeskSchedule | null) ?? null,
          replyAddress: queue.replyAddress ?? null,
          satisfactionSurvey: queue.satisfactionSurvey,
        }
      : {
          name: "Support",
          teamId: teams[0]?.id ?? "",
          enabled: true,
          targets: defaultServiceDeskTargets,
          schedule: null,
          replyAddress: null,
          satisfactionSurvey: false,
        },
  );
  // The revision this draft started from: a live refresh mustn't let it overwrite a newer save.
  const [baseRevision] = useState(queue?.revision);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const patch = (data: Partial<ServiceDeskQueueInput>) => setDraft((current) => ({ ...current, ...data }));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = serviceDeskQueueSchema.safeParse(draft);
    if (!parsed.success) {
      setError(
        "Give the queue a name and a team, targets between 1 minute and 365 days, business hours like 09:00–17:00 in order with a known time zone and YYYY-MM-DD closed dates, and a reply address with at most 19 characters before the @.",
      );
      return;
    }
    setBusy(true);
    setError("");
    try {
      const api = browserApi().v1.workspaces[":slug"]["service-desk"].queues;
      if (queue) {
        await unwrap(
          api[":queueId"].$put({
            param: { slug, queueId: queue.id },
            json: { revision: baseRevision ?? queue.revision, queue: parsed.data },
          }),
        );
      } else {
        await unwrap(api.$post({ param: { slug }, json: parsed.data }));
      }
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid max-w-2xl gap-4 rounded-lg border bg-card p-5" onSubmit={save}>
      <h3 className="font-semibold">{queue ? `Edit ${queue.name}` : "New queue"}</h3>
      <div className="flex flex-wrap gap-3">
        <label className="grid gap-1 text-sm">
          Name
          <input
            className={intakeControl}
            value={draft.name}
            maxLength={100}
            required
            onChange={(e) => patch({ name: e.target.value })}
          />
        </label>
        <label className="grid gap-1 text-sm">
          Team
          <select
            className={intakeControl}
            value={draft.teamId}
            disabled={!!queue}
            onChange={(e) => patch({ teamId: e.target.value })}
          >
            {teams.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 self-end pb-2 text-sm">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />
          Open tickets for new requests
        </label>
      </div>
      <TargetsEditor value={draft.targets} onChange={(targets) => patch({ targets })} disabled={busy} />
      <p className="text-xs text-muted-foreground">
        Leave a cell blank for no target. The resolution clock pauses while a ticket waits on the requester.
      </p>
      <ScheduleEditor
        value={draft.schedule ?? null}
        defaultTimeZone={effectiveTimeZone(idx.boot.workspace.timeZone).timeZone}
        onChange={(schedule) => patch({ schedule })}
        disabled={busy}
      />
      <label className="grid max-w-sm gap-1 text-sm">
        Reply address
        <input
          className={intakeControl}
          type="email"
          maxLength={254}
          placeholder="support@example.com"
          value={draft.replyAddress ?? ""}
          onChange={(e) => patch({ replyAddress: e.target.value.trim() || null })}
          aria-describedby="queue-reply-address-help"
        />
        <span id="queue-reply-address-help" className="text-xs text-muted-foreground">
          Optional. The address your email relay sends to this team&apos;s intake form. Reply emails set
          Reply-To to its plus address (support+reference@…), so the requester&apos;s answers join their
          ticket.
        </span>
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={draft.satisfactionSurvey}
          onChange={(event) => patch({ satisfactionSurvey: event.target.checked })}
        />
        Ask requesters to rate their support when a ticket is resolved
      </label>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !draft.teamId}>
          {busy ? "Saving…" : "Save queue"}
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
