"use client";

import {
  formatUkDate,
  governanceObjectiveCategoryLabels,
  governanceObjectiveRagLabels,
  governanceProgressModeLabels,
  type ObjectiveLinkTarget,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@knotworking/ui/components/card";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "sonner";
import {
  GovernanceDueBadge,
  GovernanceObjectiveStatusBadge,
  GovernanceRagBadge,
} from "@/components/governance-badges";
import { LinkedRecord, linkGoal, unlinkGoal } from "@/components/goal-links";
import type { GovernanceObjective, ObjectiveLink } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { GovernanceFrame } from "../../governance-nav";
import { DerivedProgress, ObjectiveDialog, ProgressDialog } from "../objectives-board";

const selectStyle = "rounded-md border bg-background px-2 py-1.5 text-sm";

export function ObjectiveDetail({
  slug,
  objective: o,
  links,
}: {
  slug: string;
  objective: GovernanceObjective;
  links: ObjectiveLink[];
}) {
  const { can } = useWorkspace();
  const router = useRouter();
  const canWrite = can("governance", "write");
  const [dialog, setDialog] = useState<"edit" | "progress" | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>, done: string) {
    setBusy(true);
    try {
      await action();
      toast.success(done);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <GovernanceFrame
      slug={slug}
      title={o.title}
      description={`${governanceObjectiveCategoryLabels[o.category]}${o.ownerName ? ` · ${o.ownerName}` : ""}${
        o.dueOn ? ` · by ${formatUkDate(o.dueOn)}` : ""
      }`}
      actions={
        canWrite && (
          <>
            {o.status === "open" && <Button onClick={() => setDialog("progress")}>Report progress</Button>}
            <Button variant="outline" onClick={() => setDialog("edit")}>
              Edit
            </Button>
          </>
        )
      }
    >
      <Link href={`/${slug}/governance/objectives`} className="text-sm text-muted-foreground hover:underline">
        All objectives
      </Link>
      <div className="flex flex-wrap items-center gap-2">
        <GovernanceObjectiveStatusBadge status={o.status} />
        {o.latest && o.status === "open" && <GovernanceRagBadge rag={o.latest.rag} />}
        <GovernanceDueBadge status={o.dueStatus} />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Measure and progress</CardTitle>
            <CardDescription>{governanceProgressModeLabels[o.progressMode]}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {o.measure && <p className="whitespace-pre-wrap">{o.measure}</p>}
            {o.target && <p className="font-medium">Target: {o.target}</p>}
            <DerivedProgress objective={o} />
            {o.progress.length > 0 ? (
              <ul className="flex flex-col gap-1 border-l pl-3">
                {[...o.progress].reverse().map((p) => (
                  <li key={p.at}>
                    <span className="text-muted-foreground">{formatUkDate(p.on)}</span>{" "}
                    <span className="font-medium">{governanceObjectiveRagLabels[p.rag]}</span>
                    {p.value ? ` · ${p.value}` : ""} · {p.note}
                    {p.byName ? <span className="text-muted-foreground"> · {p.byName}</span> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground">No progress reports yet.</p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Linked projects and initiatives</CardTitle>
            <CardDescription>The work that delivers this objective, with its live progress.</CardDescription>
          </CardHeader>
          <CardContent>
            {links.length ? (
              <ul className="divide-y">
                {links.map((link) => (
                  <LinkedRecord
                    key={link.id}
                    slug={slug}
                    link={link}
                    onRemove={
                      canWrite && !busy ? () => void run(() => unlinkGoal(slug, link), "Unlinked") : undefined
                    }
                  />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">Nothing linked yet.</p>
            )}
            {canWrite && (
              <LinkForm
                slug={slug}
                links={links}
                busy={busy}
                onLink={(target, id) => run(() => linkGoal(slug, o.id, target, id), "Linked")}
              />
            )}
          </CardContent>
        </Card>
      </div>
      {dialog === "edit" && <ObjectiveDialog slug={slug} objective={o} onClose={() => setDialog(null)} />}
      {dialog === "progress" && <ProgressDialog slug={slug} objective={o} onClose={() => setDialog(null)} />}
    </GovernanceFrame>
  );
}

/** Pick a project (from the workspace store) or, with Roadmap, an initiative to link. */
function LinkForm({
  slug,
  links,
  busy,
  onLink,
}: {
  slug: string;
  links: ObjectiveLink[];
  busy: boolean;
  onLink: (target: ObjectiveLinkTarget, id: string) => Promise<void>;
}) {
  const { idx, can } = useWorkspace();
  const projectsReadable = can("tasks", "read");
  const roadmapReadable = can("roadmap", "read");
  const [initiatives, setInitiatives] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    if (!roadmapReadable) return;
    let live = true;
    unwrap(browserApi().v1.workspaces[":slug"].roadmap.initiatives.$get({ param: { slug } }))
      .then((res) => live && setInitiatives(res.initiatives))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [slug, roadmapReadable]);
  const linked = new Set(links.map((l) => `${l.target}:${l.targetId}`));
  const projects = projectsReadable ? idx.boot.projects.filter((p) => !linked.has(`project:${p.id}`)) : [];
  const choices = initiatives.filter((i) => !linked.has(`initiative:${i.id}`));
  if (!projects.length && !choices.length) return null;
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("target") ?? "");
    const [target, id] = value.split(":") as [ObjectiveLinkTarget, string];
    if (id) void onLink(target, id);
  }
  return (
    <form onSubmit={submit} className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
      <select className={selectStyle} name="target" aria-label="Project or initiative" defaultValue="">
        <option value="" disabled>
          Choose a project or initiative
        </option>
        {projects.length > 0 && (
          <optgroup label="Projects">
            {projects.map((p) => (
              <option key={p.id} value={`project:${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
        )}
        {choices.length > 0 && (
          <optgroup label="Initiatives">
            {choices.map((i) => (
              <option key={i.id} value={`initiative:${i.id}`}>
                {i.name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
      <Button type="submit" size="sm" variant="outline" disabled={busy}>
        Link
      </Button>
    </form>
  );
}
