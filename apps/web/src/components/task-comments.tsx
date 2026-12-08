"use client";

import { docToPlainText, textToDoc, type DocContent } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@knotworking/ui/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@knotworking/ui/components/dropdown-menu";
import { Textarea } from "@knotworking/ui/components/textarea";
import { ToggleGroup, ToggleGroupItem } from "@knotworking/ui/components/toggle-group";
import { ChevronRight, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { TaskActivityPage, TaskComment } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { formatLongDate } from "@/lib/format";
import { relativeTime } from "@/lib/relative-time";
import { useWorkspace } from "@/lib/workspace-store";
import { DocRenderer } from "./doc-renderer";
import { MemberAvatar } from "@/components/member-avatar";
import { useWorkspaceTimeZone } from "@/lib/workspace-time";
import {
  activityActor,
  buildTimeline,
  describeEntry,
  type ActivityEntry,
  type ActivityEvent,
  type ActivityNames,
} from "@/lib/task-timeline";

/** Today's composer writes plain text, which is stored as plain paragraphs of the shared block format. */
const isPlainText = (body: DocContent) =>
  body.content.every(
    (n) => n.type === "paragraph" && (n.content ?? []).every((c) => c.type === "text" && !c.marks),
  );

const MAX_LENGTH = 20_000;

type StreamFilter = "all" | "comments";
const FILTER_KEY = "knotworking.taskStream.filter";

function readFilter(): StreamFilter {
  try {
    return window.localStorage.getItem(FILTER_KEY) === "comments" ? "comments" : "all";
  } catch {
    return "all"; // storage blocked: show everything
  }
}

/**
 * The task's activity stream: comments interleaved with compact, collapsible entries for its
 * history (`task_events`), rapid changes by one person batched together, with a "Comments" filter.
 * Comments and the newest page of history come from the server render; comment edits apply from
 * each API response, and the history refetches when the task changes in the sync log. Comments
 * are not part of the workspace snapshot, so other people's new comments show up on reload.
 */
export function TaskComments({
  taskId,
  initial,
  initialActivity,
}: {
  taskId: string;
  initial: TaskComment[];
  initialActivity: TaskActivityPage;
}) {
  const timeZone = useWorkspaceTimeZone();
  const { slug, viewer, canEditTasks: canEdit, idx } = useWorkspace();
  const [comments, setComments] = useState(initial);
  const [events, setEvents] = useState<ActivityEvent[]>(initialActivity.events);
  const [cursor, setCursor] = useState(initialActivity.nextCursor);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [filter, setFilter] = useState<StreamFilter>("all");
  const [editing, setEditing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<TaskComment | null>(null);
  useEffect(() => setComments(initial), [initial]);
  useEffect(() => {
    setEvents(initialActivity.events);
    setCursor(initialActivity.nextCursor);
  }, [initialActivity]);
  useEffect(() => setFilter(readFilter()), []);

  const api = () => browserApi().v1.workspaces[":slug"];

  // The task's own changes reach this tab through the sync log; refetch the newest history then.
  const live = idx.tasks.get(taskId);
  const version = [
    live?.updatedAt,
    idx.blockedBy(taskId).length,
    idx.blocking(taskId).length,
  ].join("|");
  const seen = useRef(version);
  useEffect(() => {
    if (seen.current === version) return;
    seen.current = version;
    const timer = setTimeout(async () => {
      try {
        const page = await unwrap(
          api().tasks[":id"].activity.$get({ param: { slug, id: taskId }, query: { limit: "25" } }),
        );
        setEvents((current) => mergeEvents(current, page.events));
      } catch {
        // History is secondary: keep what is shown and try again on the next change.
      }
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, slug, taskId]);

  const loadOlder = async () => {
    if (!cursor) return;
    setLoadingOlder(true);
    try {
      const page = await unwrap(
        api().tasks[":id"].activity.$get({ param: { slug, id: taskId }, query: { before: cursor } }),
      );
      setEvents((current) => mergeEvents(current, page.events));
      setCursor(page.nextCursor);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLoadingOlder(false);
    }
  };

  const names = useMemo<ActivityNames>(
    () => ({
      state: (id) => idx.states.get(id)?.name,
      user: (id) => idx.users.get(id)?.name,
      project: (id) => idx.projects.get(id)?.name,
      milestone: (id) => idx.milestones.get(id)?.name,
      section: (id) => idx.sections.get(id)?.name,
      team: (id) => idx.teams.get(id)?.name,
      label: (id) => idx.labels.get(id)?.name,
      task: (id) => idx.tasks.get(id)?.title,
      cycle: (id) => idx.boot.cycles?.find((row) => row.id === id)?.name ?? undefined,
      date: (value) => formatLongDate(value, timeZone),
    }),
    [idx, timeZone],
  );
  const timeline = useMemo(
    () => buildTimeline(comments, filter === "comments" ? [] : events),
    [comments, events, filter],
  );

  if (comments.length === 0 && events.length === 0 && !canEdit) return null;

  const isAdmin = viewer.role === "owner" || viewer.role === "admin";

  const add = async (text: string) => {
    try {
      const created = await unwrap(
        api().tasks[":id"].comments.$post({ param: { slug, id: taskId }, json: { body: textToDoc(text) } }),
      );
      setComments((list) => [...list.filter((c) => c.id !== created.id), created]);
      return true;
    } catch (err) {
      toast.error(errorMessage(err));
      return false;
    }
  };

  const save = async (id: string, text: string) => {
    try {
      const updated = await unwrap(
        api().comments[":id"].$patch({ param: { slug, id }, json: { body: textToDoc(text) } }),
      );
      setComments((list) => list.map((c) => (c.id === id ? updated : c)));
      setEditing(null);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  const remove = async (comment: TaskComment) => {
    setDeleting(null);
    try {
      const res = await api().comments[":id"].$delete({ param: { slug, id: comment.id } });
      if (!res.ok) await unwrap(Promise.resolve(res));
      setComments((list) => list.filter((c) => c.id !== comment.id && c.parentId !== comment.id));
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <section className="mt-6 flex flex-col gap-4" aria-labelledby="task-stream-heading">
      <div className="flex items-center justify-between gap-2">
        <h2 id="task-stream-heading" className="text-sm font-medium text-muted-foreground">
          Activity
          {comments.length > 0 && (
            <span className="ml-2 tabular-nums" title="Comments">
              {comments.length} {comments.length === 1 ? "comment" : "comments"}
            </span>
          )}
        </h2>
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={filter}
          onValueChange={(value) => {
            if (!value) return;
            setFilter(value as StreamFilter);
            try {
              window.localStorage.setItem(FILTER_KEY, value);
            } catch {
              // storage blocked: the choice lasts for this page only
            }
          }}
          aria-label="Show in the activity stream"
        >
          <ToggleGroupItem value="all" className="px-2.5">
            All
          </ToggleGroupItem>
          <ToggleGroupItem value="comments" className="px-2.5">
            Comments
          </ToggleGroupItem>
        </ToggleGroup>
      </div>

      {filter === "all" && cursor && (
        <Button
          size="sm"
          variant="ghost"
          className="self-start text-muted-foreground"
          disabled={loadingOlder}
          onClick={() => void loadOlder()}
        >
          Show older activity
        </Button>
      )}

      {timeline.length > 0 && (
        <ul className="flex flex-col gap-5">
          {timeline.map((item) => {
            if (item.kind === "activity")
              return (
                <ActivityItem
                  key={`activity:${item.id}`}
                  entry={item}
                  names={names}
                  taskId={taskId}
                  timeZone={timeZone}
                />
              );
            const comment = item.comment;
            const author = comment.authorId ? idx.users.get(comment.authorId) : undefined;
            const mine = comment.authorId === viewer.id;
            const plain = isPlainText(comment.body);
            return (
              <li key={comment.id} className="group/comment flex gap-3">
                <MemberAvatar
                  userId={comment.authorId}
                  name={author?.name ?? "Former member"}
                  src={author?.avatarUrl}
                  className="mt-0.5"
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-center gap-2 text-sm">
                    <span className="font-medium">{author?.name ?? "Former member"}</span>
                    <time
                      dateTime={comment.createdAt}
                      title={formatLongDate(comment.createdAt, timeZone)}
                      suppressHydrationWarning
                      className="text-xs text-muted-foreground"
                    >
                      {relativeTime(comment.createdAt)}
                    </time>
                    {comment.editedAt && <span className="text-xs text-muted-foreground">(edited)</span>}
                    {canEdit && (mine || isAdmin) && editing !== comment.id && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label="Comment actions"
                            className="ml-auto text-muted-foreground opacity-0 group-hover/comment:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                          >
                            <MoreHorizontal />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-36">
                          {mine && plain && (
                            <DropdownMenuItem onSelect={() => setEditing(comment.id)}>
                              <Pencil /> Edit
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(comment)}>
                            <Trash2 /> Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                  {editing === comment.id ? (
                    <CommentEditor
                      initialText={docToPlainText(comment.body).trimEnd()}
                      submitLabel="Save"
                      onSubmit={(text) => save(comment.id, text)}
                      onCancel={() => setEditing(null)}
                    />
                  ) : (
                    <DocRenderer content={comment.body} className="text-sm leading-6" />
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {canEdit && <CommentEditor placeholder="Leave a comment…" submitLabel="Comment" onSubmit={add} />}

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete this comment?</DialogTitle>
            <DialogDescription>It will be removed for everyone in the workspace.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button variant="destructive" onClick={() => deleting && remove(deleting)}>
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** Adds a page of events, newest first, without duplicates. */
function mergeEvents(current: ActivityEvent[], page: ActivityEvent[]) {
  const known = new Set(current.map((event) => event.id));
  return [...page.filter((event) => !known.has(event.id)), ...current].sort((a, b) =>
    a.id < b.id ? 1 : a.id > b.id ? -1 : 0,
  );
}

/**
 * One system entry: who and what on one line. A batch of several changes is collapsed to its first
 * change and a count, and expands to list each one.
 */
function ActivityItem({
  entry,
  names,
  taskId,
  timeZone,
}: {
  entry: ActivityEntry;
  names: ActivityNames;
  taskId: string;
  timeZone: string;
}) {
  const [open, setOpen] = useState(false);
  const lines = describeEntry(entry, names, taskId);
  const actor = activityActor(entry, names.user);
  const more = lines.length - 1;
  return (
    <li className="flex gap-3 text-xs text-muted-foreground" data-testid="activity-entry">
      <span aria-hidden className="mt-1.5 ml-[11px] size-1.5 shrink-0 rounded-full bg-muted-foreground/50" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="leading-5">
          <span className="font-medium text-foreground">{actor}</span> {lines[0]?.text}
          {more > 0 && (
            <>
              {" "}
              <button
                type="button"
                aria-expanded={open}
                className="inline-flex items-center gap-0.5 rounded underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => setOpen(!open)}
              >
                <ChevronRight className={`size-3 transition-transform ${open ? "rotate-90" : ""}`} />
                {open ? "Hide" : `and ${more} more ${more === 1 ? "change" : "changes"}`}
              </button>
            </>
          )}
          <span aria-hidden> · </span>
          <time
            dateTime={entry.at}
            title={formatLongDate(entry.at, timeZone)}
            suppressHydrationWarning
          >
            {relativeTime(entry.at)}
          </time>
        </p>
        {open && more > 0 && (
          <ul className="flex flex-col gap-0.5 pl-1">
            {lines.slice(1).map((line, at) => (
              <li key={`${line.field}:${at}`}>{line.text}</li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/** Plain-text composer shared by "new comment" and "edit comment". ⌘/Ctrl+Enter submits. */
function CommentEditor({
  initialText = "",
  placeholder,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initialText?: string;
  placeholder?: string;
  submitLabel: string;
  /** Resolves true when saved (the composer then clears itself). */
  onSubmit: (text: string) => Promise<boolean | void>;
  onCancel?: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [busy, setBusy] = useState(false);
  const empty = text.trim().length === 0;
  const unchanged = text.trim() === initialText.trim();

  const submit = async () => {
    if (empty || unchanged || busy) return;
    setBusy(true);
    try {
      if ((await onSubmit(text)) === true) setText("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <Textarea
        aria-label={placeholder ?? "Edit comment"}
        placeholder={placeholder}
        value={text}
        maxLength={MAX_LENGTH}
        autoFocus={Boolean(onCancel)}
        disabled={busy}
        className="min-h-20 text-sm"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape" && onCancel) {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
        )}
        <Button size="sm" onClick={submit} disabled={empty || unchanged || busy}>
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}
