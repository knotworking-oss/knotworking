"use client";

import { governanceObjectiveStatusLabels, type ObjectiveLinkTarget } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { ProjectHealthBadge, ProjectStatusBadge } from "@knotworking/ui/components/project-badges";
import { Progress } from "@knotworking/ui/components/progress";
import { Target, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import type { ObjectiveLink } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { formatShortDate } from "@/lib/format";
import { useWorkspace } from "@/lib/workspace-store";

const selectStyle = "rounded-md border bg-background px-2 py-1.5 text-sm";
const gov = () => browserApi().v1.workspaces[":slug"].governance;

export const objectiveHref = (slug: string, id: string) => `/${slug}/governance/objectives/${id}`;
const targetHref = (slug: string, link: Pick<ObjectiveLink, "target" | "targetId">) =>
  link.target === "project"
    ? `/${slug}/projects/${link.targetId}`
    : `/${slug}/roadmap?initiative=${link.targetId}`;

export async function linkGoal(
  slug: string,
  objectiveId: string,
  target: ObjectiveLinkTarget,
  targetId: string,
) {
  await unwrap(
    gov().objectives[":id"].links.$post({ param: { slug, id: objectiveId }, json: { target, targetId } }),
  );
}

export async function unlinkGoal(slug: string, link: Pick<ObjectiveLink, "id" | "objectiveId">) {
  await unwrap(
    gov().objectives[":id"].links[":linkId"].$delete({
      param: { slug, id: link.objectiveId, linkId: link.id },
    }),
  );
}

/** A linked project or initiative as the objective page shows it: status, health, progress, latest update. */
export function LinkedRecord({
  slug,
  link,
  onRemove,
}: {
  slug: string;
  link: ObjectiveLink;
  onRemove?: () => void;
}) {
  const record = link.project ?? link.initiative;
  const progress = record?.progress ?? { total: 0, completed: 0 };
  const pct = progress.total ? Math.round((progress.completed / progress.total) * 100) : 0;
  const update = link.project?.latestUpdate;
  return (
    <li className="flex flex-col gap-2 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">
          {link.target === "project" ? "Project" : "Initiative"}
        </span>
        <Link className="font-medium underline" href={targetHref(slug, link)}>
          {link.targetName}
        </Link>
        {record && <ProjectStatusBadge status={record.status} />}
        {record?.health && <ProjectHealthBadge health={record.health} />}
        {record?.targetDate && (
          <span className="text-xs text-muted-foreground">Target {formatShortDate(record.targetDate)}</span>
        )}
        {onRemove && (
          <Button
            size="icon-sm"
            variant="ghost"
            className="ml-auto"
            aria-label={`Unlink ${link.targetName}`}
            onClick={onRemove}
          >
            <X />
          </Button>
        )}
      </div>
      <div className="flex items-center gap-3 text-xs text-muted-foreground">
        <Progress value={pct} className="w-32" aria-label={`${link.targetName} progress`} />
        <span className="tabular-nums">
          {progress.completed}/{progress.total} tasks
        </span>
      </div>
      {update && (
        <p className="text-xs text-muted-foreground">
          Latest update {formatShortDate(update.createdAt.slice(0, 10))}
          {update.authorName ? ` by ${update.authorName}` : ""}
          {" · "}
          <span className="text-foreground">{update.excerpt || "No text"}</span>
        </p>
      )}
    </li>
  );
}

/**
 * The goals a project or initiative contributes to, for readers of Governance. Governance writers
 * link and unlink here; the objective page shows the other side.
 */
export function TargetGoals({ target, targetId }: { target: ObjectiveLinkTarget; targetId: string }) {
  const { slug, can, sync } = useWorkspace();
  const readable = can("governance", "read");
  const writable = can("governance", "write");
  const [links, setLinks] = useState<ObjectiveLink[]>();
  const [objectives, setObjectives] = useState<{ id: string; title: string; status: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const requests = useRef(0);

  useEffect(() => {
    if (!readable) return;
    const query = target === "project" ? { projectId: targetId } : { initiativeId: targetId };
    async function refresh() {
      const request = ++requests.current;
      try {
        const next = await unwrap(gov()["objective-links"].$get({ param: { slug }, query }));
        if (request === requests.current) setLinks(next.links);
      } catch {
        if (request === requests.current) setLinks([]);
      }
    }
    void refresh();
    const stop = sync.onChanges((changes) => {
      if (
        changes.some((c) => c.entity === "governance_objective_link" || c.entity === "governance_objective")
      )
        void refresh();
    });
    return () => {
      requests.current++;
      stop();
    };
  }, [slug, target, targetId, readable, sync]);

  useEffect(() => {
    if (!writable) return;
    let live = true;
    unwrap(gov().objectives.$get({ param: { slug } }))
      .then((res) => live && setObjectives(res.objectives))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [slug, writable]);

  if (!readable || !links || (!links.length && !writable)) return null;
  const linked = new Set(links.map((l) => l.objectiveId));
  const choices = objectives.filter((o) => !linked.has(o.id) && o.status === "open");

  async function run(action: () => Promise<void>, done: string) {
    setBusy(true);
    try {
      await action();
      toast.success(done);
      const query = target === "project" ? { projectId: targetId } : { initiativeId: targetId };
      setLinks((await unwrap(gov()["objective-links"].$get({ param: { slug }, query }))).links);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = String(new FormData(event.currentTarget).get("objective") ?? "");
    if (id) void run(() => linkGoal(slug, id, target, targetId), "Goal linked");
  }

  return (
    <section className="border-b px-6 py-4" aria-label="Goals">
      <h2 className="flex items-center gap-2 text-sm font-medium">
        <Target className="size-4" /> Goals this {target} contributes to
      </h2>
      {links.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-2">
          {links.map((link) => (
            <li key={link.id} className="flex items-center gap-1 rounded-md border px-2 py-1 text-sm">
              <Link className="underline" href={objectiveHref(slug, link.objectiveId)}>
                {link.objectiveTitle}
              </Link>
              <span className="text-xs text-muted-foreground">
                {governanceObjectiveStatusLabels[link.objectiveStatus]}
                {link.objectiveDueOn ? ` · by ${formatShortDate(link.objectiveDueOn)}` : ""}
              </span>
              {writable && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Unlink ${link.objectiveTitle}`}
                  onClick={() => void run(() => unlinkGoal(slug, link), "Goal unlinked")}
                >
                  <X />
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">Not linked to a goal yet.</p>
      )}
      {writable && choices.length > 0 && (
        <form onSubmit={add} className="mt-3 flex flex-wrap items-center gap-2">
          <select className={selectStyle} name="objective" aria-label="Goal" defaultValue="">
            <option value="" disabled>
              Choose a goal
            </option>
            {choices.map((o) => (
              <option key={o.id} value={o.id}>
                {o.title}
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" variant="outline" disabled={busy}>
            Link goal
          </Button>
        </form>
      )}
    </section>
  );
}
