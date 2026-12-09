"use client";

import {
  attachmentContentPath,
  SERVICE_DESK_MAX_FILES,
  SERVICE_DESK_STATUS_PLACEHOLDER,
} from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import { Button } from "@knotworking/ui/components/button";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { SalesPicker } from "@/app/[workspace]/sales/sales-picker";
import { ReplyFiles, replyFormData } from "@/components/service-desk-files";
import { intakeControl } from "@/components/intake-submission";
import { FieldJobsOnTicket } from "@/components/field-jobs-on-ticket";
import { TicketTargets } from "@/components/service-desk";
import { ApiError, browserApi, errorMessage, unwrap, unwrapEmpty } from "@/lib/auth-client";
import { relativeTime } from "@/lib/relative-time";
import { useWorkspace } from "@/lib/workspace-store";

const ticketApi = () => browserApi().v1.workspaces[":slug"]["service-desk"].tickets;
type Detail = Awaited<ReturnType<typeof loadTicket>>;
type Queue = { id: string; teamId: string; name: string; enabled: boolean };

async function loadTicket(slug: string, taskId: string) {
  return unwrap(ticketApi()[":taskId"].$get({ param: { slug, taskId } }));
}

const emailNote: Record<string, string | null> = {
  none: "Not emailed: no requester email",
  pending: "Email queued",
  sent: null,
  skipped: "Not emailed",
  failed: "Email failed",
};

/**
 * The task's service desk ticket: targets, the requester and the public conversation. Task
 * comments stay internal; only these replies reach the requester.
 */
export function ServiceDeskTicket({ taskId, teamId }: { taskId: string; teamId: string }) {
  const { slug, can, sync } = useWorkspace();
  // undefined: loading; null: the task isn't a ticket.
  const [detail, setDetail] = useState<Detail | null>();
  const [queue, setQueue] = useState<Queue | null>(null);
  // Only the latest refresh may update the panel: an older one finishing late would restore stale data.
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const run = ++generation.current;
    let next: { detail: Detail | null; queue: Queue | null };
    try {
      next = { detail: await loadTicket(slug, taskId), queue: null };
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) {
        if (run === generation.current) toast.error(errorMessage(err));
        return;
      }
      const { queues } = await unwrap(
        browserApi().v1.workspaces[":slug"]["service-desk"].queues.$get({ param: { slug } }),
      ).catch(() => ({ queues: [] as Queue[] }));
      next = { detail: null, queue: queues.find((row) => row.teamId === teamId && row.enabled) ?? null };
    }
    if (run !== generation.current) return;
    setDetail(next.detail);
    setQueue(next.queue);
  }, [slug, taskId, teamId]);

  useEffect(() => {
    void refresh();
    return sync.onChanges((changes) => {
      if (
        changes.some(
          (c) => (c.entity === "service_desk_ticket" || c.entity === "task") && c.entityId === taskId,
        ) ||
        changes.some(
          (c) =>
            c.entity === "service_desk_queue" ||
            c.entity === "service_desk_customer_target" ||
            c.entity === "customer",
        )
      )
        void refresh();
    });
  }, [refresh, sync, taskId]);

  if (detail === undefined) return null;
  if (detail === null)
    return queue && can("service_desk", "write") && can("tasks", "write") ? (
      <OpenTicket taskId={taskId} queueName={queue.name} onOpened={refresh} />
    ) : null;
  return <TicketPanel detail={detail} onChange={refresh} />;
}

function OpenTicket({
  taskId,
  queueName,
  onOpened,
}: {
  taskId: string;
  queueName: string;
  onOpened: () => void;
}) {
  const { slug } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim() || null;
    setBusy(true);
    try {
      await unwrap(
        ticketApi().$post({
          param: { slug },
          json: {
            taskId,
            requesterEmail: text("requesterEmail"),
            requesterName: text("requesterName"),
            customerId: null,
          },
        }),
      );
      onOpened();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (!open)
    return (
      <div>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          Track in {queueName}
        </Button>
      </div>
    );
  return (
    <form
      className="grid gap-3 rounded-lg border p-4"
      onSubmit={submit}
      aria-label="Open a service desk ticket"
    >
      <h2 className="text-sm font-semibold">Track in {queueName}</h2>
      <RequesterFields />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          Open ticket
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function RequesterFields({
  email,
  name,
  emailLocked,
}: {
  email?: string | null;
  name?: string | null;
  emailLocked?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-3">
      <label className="grid gap-1 text-sm">
        Requester email
        <input
          className={intakeControl}
          name="requesterEmail"
          type="email"
          maxLength={254}
          autoComplete="off"
          defaultValue={email ?? ""}
          readOnly={emailLocked}
          aria-describedby={emailLocked ? "requester-email-locked" : undefined}
        />
      </label>
      <label className="grid gap-1 text-sm">
        Requester name
        <input
          className={intakeControl}
          name="requesterName"
          maxLength={200}
          autoComplete="off"
          defaultValue={name ?? ""}
        />
      </label>
    </div>
  );
}

function TicketPanel({ detail, onChange }: { detail: Detail; onChange: () => void }) {
  const { slug, can, idx } = useWorkspace();
  const { ticket, messages, satisfaction } = detail;
  const canReply = can("service_desk", "write") && can("tasks", "write");
  const canManage = can("service_desk", "manage");
  // Copying the link reads the ticket; a new link changes it.
  const canRotate = canManage && can("tasks", "write");
  // Replacing an existing requester email needs Manage, like the server.
  const emailLocked = !!ticket.requesterEmail && !canManage;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [draftEmail, setDraftEmail] = useState<string | null | undefined>();
  const [composerVersion, setComposerVersion] = useState(0);

  const [waitAfterReply, setWaitAfterReply] = useState(false);
  const resolved = !!ticket.resolvedAt;
  const api = ticketApi()[":taskId"];
  const param = { slug, taskId: ticket.taskId };

  const changedRequester = draftEmail !== undefined && draftEmail !== ticket.requesterEmail;

  function rememberRequester() {
    setDraftEmail((current) => (current === undefined ? ticket.requesterEmail : current));
  }

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      onChange();
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function reply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if ((!body.trim() && !files.length) || files.length > SERVICE_DESK_MAX_FILES || changedRequester) return;
    setBusy(true);
    try {
      const json = {
        body,
        expectedRequesterEmail: draftEmail === undefined ? ticket.requesterEmail : draftEmail,
        ...(waitAfterReply && !resolved ? { waitOnRequester: true } : {}),
      };
      if (files.length) {
        const url = api.replies["with-files"].$url({ param });
        await unwrapEmpty(fetch(url, { method: "POST", body: replyFormData(json, files) }));
      } else {
        await unwrap(api.replies.$post({ param, json }));
      }
      setBody("");
      setFiles([]);
      setDraftEmail(undefined);
      setComposerVersion((version) => version + 1);
      setWaitAfterReply(false);
    } catch (err) {
      // The draft stays: the refreshed panel shows the new recipient before it is sent again.
      toast.error(
        err instanceof ApiError && err.code === "requester_changed"
          ? "The requester changed while you were writing. Check who the reply goes to, then send again."
          : errorMessage(err),
      );
    } finally {
      setBusy(false);
      onChange();
    }
  }

  async function saveRequester(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim() || null;
    const email = text("requesterEmail");
    // Send the email only when it changed, so a name edit never needs Manage.
    const json = {
      requesterName: text("requesterName"),
      ...(!emailLocked && email?.toLowerCase() !== ticket.requesterEmail ? { requesterEmail: email } : {}),
    };
    if (await run(() => unwrap(api.$patch({ param, json })))) setEditing(false);
  }

  const setWaiting = (waitingOnRequester: boolean) =>
    run(() => unwrap(api.$patch({ param, json: { waitingOnRequester } })));

  async function copyLink(rotate: boolean) {
    if (rotate && !window.confirm("Make a new status link? Every link sent so far stops working.")) return;
    await run(async () => {
      const { url } = await unwrap(rotate ? api.link.$post({ param }) : api.link.$get({ param }));
      await navigator.clipboard.writeText(url);
      toast.success(rotate ? "New status link copied" : "Status link copied");
    });
  }

  return (
    <section aria-labelledby="service-desk-ticket" className="grid gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="service-desk-ticket" className="mr-auto text-sm font-semibold">
          Service desk · {ticket.queueName}
        </h2>
        {canManage && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void copyLink(false)}>
            Copy status link
          </Button>
        )}
        {canRotate && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void copyLink(true)}>
            New link
          </Button>
        )}
      </div>
      <TicketTargets
        firstResponse={ticket.firstResponse}
        resolution={ticket.resolution}
        waitingSince={ticket.waitingSince}
        businessHours={ticket.businessHours}
      />
      {canReply && !resolved && (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          {ticket.waitingOnRequester ? (
            <>
              <span>Waiting on the requester. Their reply resumes the resolution clock.</span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void setWaiting(false)}>
                Stop waiting
              </Button>
            </>
          ) : (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void setWaiting(true)}>
              Wait on requester
            </Button>
          )}
        </p>
      )}
      {editing && canReply ? (
        <form className="grid gap-3" onSubmit={saveRequester} aria-label="Requester">
          <RequesterFields
            email={ticket.requesterEmail}
            name={ticket.requesterName}
            emailLocked={emailLocked}
          />
          {emailLocked && (
            <p id="requester-email-locked" className="text-xs text-muted-foreground">
              Replacing the email needs service desk Manage access.
            </p>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Requester</span>
          {ticket.requesterName || ticket.requesterEmail ? (
            <span>
              {ticket.requesterName}
              {ticket.requesterName && ticket.requesterEmail && " · "}
              {ticket.requesterEmail}
            </span>
          ) : (
            <span className="text-muted-foreground">None. Replies show only on the status page.</span>
          )}
          {canReply && (
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              Edit
            </Button>
          )}
        </p>
      )}
      {can("customers") && (
        <TicketCustomer
          key={ticket.customerId ?? ""}
          customerId={ticket.customerId}
          canEdit={canReply}
          save={(customerId) => run(() => unwrap(api.$patch({ param, json: { customerId } })))}
        />
      )}
      {!!satisfaction.length && (
        <div className="grid gap-1 text-sm">
          <h3 className="font-medium">Requester satisfaction</h3>
          <ul className="grid gap-1">
            {satisfaction.map((rating) => (
              <li key={rating.id}>
                <span className="capitalize">{rating.rating}</span>
                {rating.respondedAt && (
                  <span className="text-muted-foreground"> · {relativeTime(rating.respondedAt)}</span>
                )}
                {rating.comment && <p className="break-words whitespace-pre-wrap">{rating.comment}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ol className="grid gap-3" aria-label="Conversation with the requester">
        {messages.map((message) => {
          const note = message.direction === "outbound" ? emailNote[message.emailState] : null;
          return (
            <li
              key={message.id}
              className={
                message.direction === "inbound" ? "rounded-md bg-muted/50 p-3" : "rounded-md border p-3"
              }
            >
              <p className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">
                  {message.direction === "inbound"
                    ? (ticket.requesterName ?? "Requester")
                    : message.authorId
                      ? (idx.users.get(message.authorId)?.name ?? "Staff")
                      : "Staff"}
                </span>
                <span title={message.createdAt}>{relativeTime(message.createdAt)}</span>
                {message.direction === "inbound" && message.viaEmail && <span>by email</span>}
                {note && (
                  <Badge variant={message.emailState === "failed" ? "destructive" : "outline"}>{note}</Badge>
                )}
              </p>
              {message.body && <p className="text-sm break-words whitespace-pre-wrap">{message.body}</p>}
              {!!message.attachments.length && (
                <ul className="mt-2 grid gap-1">
                  {message.attachments.map((file) => (
                    <li key={file.id}>
                      <a
                        className="text-sm break-all underline"
                        href={`/api${attachmentContentPath(slug, file.id)}?download=1`}
                      >
                        {file.filename}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
      {messages.length === 0 && <p className="text-sm text-muted-foreground">No public replies yet.</p>}
      {canReply && (
        <form className="grid gap-2" onSubmit={reply}>
          <InsertSavedReply
            slug={slug}
            taskId={ticket.taskId}
            queueId={ticket.queueId}
            disabled={busy}
            onInsert={(draft) => {
              const combined = body
                ? `${body}

${draft}`
                : draft;
              if (combined.length > 10_000) {
                toast.error("The reply can be at most 10,000 characters.");
                return;
              }
              rememberRequester();
              setBody(combined);
            }}
          />
          <label className="grid gap-1 text-sm">
            Reply to the requester
            <textarea
              className={intakeControl}
              rows={3}
              maxLength={10000}
              value={body}
              onChange={(event) => {
                rememberRequester();
                setBody(event.target.value);
              }}
            />
          </label>
          <ReplyFiles
            key={composerVersion}
            files={files}
            disabled={busy}
            onChange={(next) => {
              rememberRequester();
              setFiles(next);
            }}
          />
          {body.includes(SERVICE_DESK_STATUS_PLACEHOLDER) && (
            <p className="text-xs text-muted-foreground">The status link is filled in for the requester.</p>
          )}
          {changedRequester && (
            <div className="flex flex-wrap items-center gap-2 text-sm" role="status">
              The requester changed while you were writing.
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setDraftEmail(ticket.requesterEmail)}
              >
                Use the current requester
              </Button>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            {ticket.requesterEmail
              ? `Emailed to ${ticket.requesterEmail} with the status link, and shown on the status page.`
              : "Shown on the status page. Add a requester email to send it by email too."}{" "}
            Use comments for internal notes.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="submit"
              size="sm"
              disabled={
                busy ||
                changedRequester ||
                (!body.trim() && !files.length) ||
                files.length > SERVICE_DESK_MAX_FILES
              }
            >
              Send reply
            </Button>
            {!resolved && !ticket.waitingOnRequester && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={waitAfterReply}
                  onChange={(event) => setWaitAfterReply(event.target.checked)}
                />
                Wait for their answer
              </label>
            )}
          </div>
        </form>
      )}
      <FieldJobsOnTicket taskId={ticket.taskId} />
    </section>
  );
}

function InsertSavedReply({
  slug,
  taskId,
  queueId,
  disabled,
  onInsert,
}: {
  slug: string;
  taskId: string;
  queueId: string;
  disabled: boolean;
  onInsert: (body: string) => void;
}) {
  const [replies, setReplies] = useState<{ id: string; title: string }[]>();
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState("");
  const { sync } = useWorkspace();
  useEffect(
    () =>
      sync.onChanges((changes) => {
        if (changes.some((change) => change.entity === "service_desk_canned_reply")) {
          setReplies(undefined);
          setSelected("");
        }
      }),
    [sync],
  );

  async function load() {
    setLoading(true);
    try {
      const result = await unwrap(
        browserApi().v1.workspaces[":slug"]["service-desk"]["canned-replies"].$get({
          param: { slug },
          query: { queueId },
        }),
      );
      setReplies(result.replies);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  async function insert() {
    setLoading(true);
    try {
      const result = await unwrap(
        ticketApi()[":taskId"]["canned-replies"][":cannedId"].$get({
          param: { slug, taskId, cannedId: selected },
        }),
      );
      onInsert(result.body);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  if (!replies)
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="justify-self-start"
        disabled={disabled || loading}
        onClick={() => void load()}
      >
        Use a saved reply
      </Button>
    );
  if (!replies.length)
    return <p className="text-sm text-muted-foreground">No saved replies for this queue.</p>;
  return (
    <div className="flex flex-wrap gap-2">
      <select
        aria-label="Saved reply"
        className={intakeControl}
        value={selected}
        onChange={(event) => setSelected(event.target.value)}
        disabled={disabled || loading}
      >
        <option value="">Choose a saved reply</option>
        {replies.map((reply) => (
          <option key={reply.id} value={reply.id}>
            {reply.title}
          </option>
        ))}
      </select>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void insert()}
        disabled={!selected || disabled || loading}
      >
        Insert reply
      </Button>
    </div>
  );
}

function TicketCustomer({
  customerId,
  canEdit,
  save,
}: {
  customerId: string | null;
  canEdit: boolean;
  save: (id: string | null) => Promise<boolean>;
}) {
  const { slug } = useWorkspace();
  const [editing, setEditing] = useState(false);
  const [choice, setChoice] = useState("");
  const [label, setLabel] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!customerId) return;
    let active = true;
    void unwrap(
      browserApi().v1.workspaces[":slug"].customers[":id"].$get({ param: { slug, id: customerId } }),
    )
      .then((customer) => {
        if (active) setName(customer.name);
      })
      .catch(() => {
        if (active) setName("Linked customer");
      });
    return () => {
      active = false;
    };
  }, [slug, customerId]);

  async function link(id: string | null) {
    setBusy(true);
    try {
      if (await save(id)) setEditing(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">Customer</span>
        {customerId ? <span>{name || "Linked customer"}</span> : <span>None</span>}
        {canEdit && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(!editing)}>
            {editing ? "Cancel" : customerId ? "Change customer" : "Link customer"}
          </Button>
        )}
        {editing && customerId && (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void link(null)}>
            Unlink
          </Button>
        )}
      </div>
      {editing && (
        <div className="grid max-w-md gap-2">
          <SalesPicker
            slug={slug}
            kind="customers"
            value={choice}
            label={label}
            disabled={busy}
            onChange={(id, name) => {
              setChoice(id);
              setLabel(name);
            }}
          />
          <Button
            type="button"
            size="sm"
            className="justify-self-start"
            disabled={!choice || busy}
            onClick={() => void link(choice)}
          >
            Save customer
          </Button>
        </div>
      )}
    </div>
  );
}
