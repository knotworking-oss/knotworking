"use client";

import {
  initiativeSchema,
  projectHealthLabels,
  projectHealths,
  projectStatusLabels,
  projectStatuses,
  type InitiativeInput,
  type ObjectiveLinkTarget,
  type WorkflowStateType,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { GanttChart, type GanttTask } from "@/components/gantt-chart";
import { linkGoal, objectiveHref, unlinkGoal } from "@/components/goal-links";
import type { getRoadmap } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

type Roadmap = Awaited<ReturnType<typeof getRoadmap>>;
type Initiative = Roadmap["initiatives"][number];
type Objective = { id: string; title: string };

const api = () => browserApi().v1.workspaces[":slug"].roadmap;
const selectStyle = "rounded-md border bg-background px-2 py-1.5 text-sm";
const statusCategory: Record<InitiativeInput["status"], WorkflowStateType> = {
  planned: "unstarted",
  active: "started",
  paused: "started",
  completed: "completed",
  canceled: "canceled",
};

export function roadmapTimelineRows(
  projects: Roadmap["projects"],
  milestones: Roadmap["milestones"],
  slug: string,
): GanttTask[] {
  const byProject = new Map<string, Roadmap["milestones"]>();
  for (const milestone of milestones) {
    const rows = byProject.get(milestone.projectId) ?? [];
    rows.push(milestone);
    byProject.set(milestone.projectId, rows);
  }
  return projects.flatMap((project) => {
    const href = `/${slug}/projects/${project.id}`;
    return [
      {
        id: project.id,
        title: project.name,
        parentId: null,
        sortOrder: project.sortOrder,
        startDate: project.startDate,
        dueDate: project.targetDate,
        status: statusCategory[project.status],
        href,
        statusProgress: project.progress.total
          ? project.progress.completed / project.progress.total
          : undefined,
      },
      ...(byProject.get(project.id) ?? []).map((milestone): GanttTask => ({
        id: milestone.id,
        title: milestone.name,
        parentId: project.id,
        sortOrder: milestone.sortOrder,
        startDate: null,
        dueDate: milestone.targetDate,
        status: milestone.completedAt ? "completed" : "unstarted",
        href,
      })),
    ];
  });
}

export function RoadmapView({
  slug,
  data,
  objectives,
  initialInitiative = "",
  initialQuery = "",
}: {
  slug: string;
  data: Roadmap;
  objectives: Objective[] | null;
  initialInitiative?: string;
  initialQuery?: string;
}) {
  const { idx, can } = useWorkspace();
  const router = useRouter();
  const manage = can("roadmap", "manage");
  // Goal links are Governance's: its writers link and unlink them here.
  const linkGoals = can("governance", "write") && objectives !== null;
  const [selected, select] = useState(initialInitiative);
  const [editing, edit] = useState(false);
  const [groupBy, setGroupBy] = useState<"initiative" | "team" | "goal">("initiative");
  const [group, setGroup] = useState("");
  const [q, setQuery] = useState(initialQuery);
  const selectedInitiative = data.initiatives.find((row) => row.id === selected);
  const parent = data.initiatives.find((row) => row.id === selectedInitiative?.parentId);
  const initiativeProjectIds = (row: Initiative) =>
    new Set([
      ...row.projectIds,
      ...data.initiatives.filter((child) => child.parentId === row.id).flatMap((child) => child.projectIds),
    ]);
  const goalIds = [...new Set(data.goals.map((row) => row.objectiveId))];
  const groups =
    groupBy === "initiative"
      ? data.initiatives.map((row) => ({ id: row.id, name: row.name }))
      : groupBy === "goal"
        ? goalIds.map((id) => ({
            id,
            name: data.goals.find((row) => row.objectiveId === id)!.objectiveTitle,
          }))
        : idx.boot.teams.map((row) => ({ id: row.id, name: row.name }));
  /** A goal's projects: linked directly or through a linked initiative (and its children). */
  const goalProjectIds = (objectiveId: string) => {
    const ids = new Set<string>();
    for (const link of data.goals.filter((row) => row.objectiveId === objectiveId)) {
      if (link.target === "project") ids.add(link.targetId);
      const initiative = data.initiatives.find((row) => row.id === link.targetId);
      if (link.target === "initiative" && initiative)
        for (const id of initiativeProjectIds(initiative)) ids.add(id);
    }
    return ids;
  };
  const noGroup = { initiative: "No initiative", team: "No project team", goal: "No goal" }[groupBy];
  const match = (value: string) => value.toLowerCase().includes(q.trim().toLowerCase());
  const milestoneProjectIds = new Set(
    data.milestones.filter((row) => match(row.name)).map((row) => row.projectId),
  );
  const matchingProjects = data.projects.filter((row) => match(row.name) || milestoneProjectIds.has(row.id));
  const byGroup = groups.map((entry) => {
    const initiative =
      groupBy === "initiative" ? data.initiatives.find((row) => row.id === entry.id) : undefined;
    const projectIds = initiative
      ? initiativeProjectIds(initiative)
      : groupBy === "goal"
        ? goalProjectIds(entry.id)
        : undefined;
    return {
      ...entry,
      projects: matchingProjects.filter((row) =>
        projectIds ? projectIds.has(row.id) : row.teamIds.includes(entry.id),
      ),
    };
  });
  const grouped = new Set(byGroup.flatMap((entry) => entry.projects.map((row) => row.id)));
  const visibleGroups = [
    ...byGroup,
    {
      id: "unlinked",
      name: noGroup,
      projects: matchingProjects.filter((row) => !grouped.has(row.id)),
    },
  ].filter((entry) => (!group || entry.id === group) && entry.projects.length);
  const visibleIds = new Set(visibleGroups.flatMap((entry) => entry.projects.map((row) => row.id)));
  const projects = matchingProjects.filter((row) => visibleIds.has(row.id));
  const goalsOf = (target: ObjectiveLinkTarget, id: string) =>
    data.goals.filter((row) => row.target === target && row.targetId === id);
  const goalLinks = (target: ObjectiveLinkTarget, id: string) => (
    <GoalLinks
      slug={slug}
      target={target}
      id={id}
      links={goalsOf(target, id)}
      objectives={linkGoals ? objectives : null}
    />
  );

  return (
    <>
      <section className="space-y-4" aria-labelledby="initiatives">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold" id="initiatives">
            Initiatives and portfolios
          </h2>
          {manage && (
            <Button
              onClick={() => {
                select("");
                edit(true);
              }}
            >
              New initiative
            </Button>
          )}
        </div>
        <label className="flex flex-wrap items-center gap-2 text-sm">
          Initiative
          <select
            className={selectStyle}
            value={selected}
            onChange={(event) => {
              select(event.target.value);
              edit(false);
            }}
          >
            <option value="">Choose an initiative</option>
            {data.initiatives.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </label>
        {selectedInitiative && (
          <article className="space-y-2 rounded-lg border p-4" id={`initiative-${selectedInitiative.id}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">{selectedInitiative.name}</h3>
              {manage && (
                <Button size="sm" variant="outline" onClick={() => edit(true)}>
                  Edit initiative
                </Button>
              )}
            </div>
            {selectedInitiative.description && (
              <p className="text-sm whitespace-pre-wrap">{selectedInitiative.description}</p>
            )}
            <p className="text-sm">
              {projectStatusLabels[selectedInitiative.status]}
              {selectedInitiative.health && ` · ${projectHealthLabels[selectedInitiative.health]}`}
              {selectedInitiative.targetDate && ` · Target ${selectedInitiative.targetDate}`}
              {parent && ` · Part of ${parent.name}`}
              {selectedInitiative.ownerId &&
                ` · ${idx.users.get(selectedInitiative.ownerId)?.name ?? "Former member"}`}
            </p>
            <p className="text-sm">
              {selectedInitiative.progress.completed} of {selectedInitiative.progress.total} tasks completed
            </p>
            <p className="text-sm text-muted-foreground">
              {projectStatuses
                .filter((key) => selectedInitiative.projectStatuses[key])
                .map(
                  (key) =>
                    `${selectedInitiative.projectStatuses[key]} ${projectStatusLabels[key].toLowerCase()}`,
                )
                .join(" · ") || "No linked projects"}
            </p>
            <ul className="flex flex-wrap gap-x-3 text-sm">
              {data.projects
                .filter((row) => initiativeProjectIds(selectedInitiative).has(row.id))
                .map((row) => (
                  <li key={row.id}>
                    <Link className="underline" href={`/${slug}/projects/${row.id}`}>
                      {row.name}
                    </Link>
                  </li>
                ))}
            </ul>
            {objectives && goalLinks("initiative", selectedInitiative.id)}
          </article>
        )}
        {editing && (
          <InitiativeForm
            key={selected || "new"}
            slug={slug}
            data={data}
            initiative={selectedInitiative}
            members={idx.boot.users}
            onClose={(id) => {
              select(id);
              edit(false);
              router.refresh();
            }}
          />
        )}
      </section>
      <section className="space-y-3" aria-labelledby="timeline">
        <h2 className="text-lg font-semibold" id="timeline">
          Project and milestone timeline
        </h2>
        <div className="flex flex-wrap gap-3">
          <label className="flex items-center gap-2 text-sm">
            Group by
            <select
              className={selectStyle}
              value={groupBy}
              onChange={(event) => {
                const value = event.target.value;
                setGroupBy(value === "team" || value === "goal" ? value : "initiative");
                setGroup("");
              }}
            >
              <option value="initiative">Initiative</option>
              <option value="team">Team</option>
              {objectives && <option value="goal">Goal</option>}
            </select>
          </label>
          <select
            aria-label={{ initiative: "Initiative group", team: "Team group", goal: "Goal group" }[groupBy]}
            className={selectStyle}
            value={group}
            onChange={(event) => setGroup(event.target.value)}
          >
            <option value="">All projects</option>
            {groups.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
            <option value="unlinked">{noGroup}</option>
          </select>
          <Input
            className="w-auto"
            value={q}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find projects or milestones"
            aria-label="Find projects or milestones"
          />
        </div>
        {projects.length ? (
          <>
            {visibleGroups.map((entry) => (
              <section key={entry.id} className="space-y-2 rounded-lg border" aria-label={entry.name}>
                <h3 className="px-4 pt-3 font-medium">{entry.name}</h3>
                <GanttChart
                  tasks={roadmapTimelineRows(entry.projects, data.milestones, slug)}
                  relations={[]}
                  today={data.today}
                  canEdit={false}
                  onReschedule={() => {}}
                  onOpen={(row) => row.href && router.push(row.href)}
                  defaultZoom="month"
                  rowLabel="Projects and milestones"
                />
              </section>
            ))}
            <ul className="grid gap-2 md:grid-cols-2">
              {projects.map((row) => (
                <li key={row.id} className="space-y-2 rounded-md border p-3 text-sm">
                  <Link className="font-medium underline" href={`/${slug}/projects/${row.id}`}>
                    {row.name}
                  </Link>
                  <p>
                    {projectStatusLabels[row.status]}
                    {row.health && ` · ${projectHealthLabels[row.health]}`} · {row.progress.completed} of{" "}
                    {row.progress.total} tasks completed
                  </p>
                  {objectives && goalLinks("project", row.id)}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No projects match this view.</p>
        )}
      </section>
    </>
  );
}

function InitiativeForm({
  slug,
  data,
  initiative,
  members,
  onClose,
}: {
  slug: string;
  data: Roadmap;
  initiative?: Initiative;
  members: { id: string; name: string }[];
  onClose: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const hasChildren = data.initiatives.some((row) => row.parentId === initiative?.id);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const input = initiativeSchema.safeParse({
      name: form.get("name"),
      description: form.get("description"),
      ownerId: form.get("owner") || null,
      parentId: form.get("parent") || null,
      targetDate: form.get("date") || null,
      status: form.get("status"),
      health: form.get("health") || null,
      projectIds: form.getAll("project"),
    });
    if (!input.success) {
      setError(input.error.issues[0]?.message ?? "Check the initiative details");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const route = api().initiatives;
      const saved = await (initiative
        ? unwrap(route[":id"].$put({ param: { slug, id: initiative.id }, json: input.data }))
        : unwrap(route.$post({ param: { slug }, json: input.data })));
      onClose(saved?.id ?? "");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!initiative) return;
    setBusy(true);
    setError("");
    try {
      const response = await api().initiatives[":id"].$delete({ param: { slug, id: initiative.id } });
      if (!response.ok) throw new Error("Could not delete the initiative");
      onClose("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="space-y-4 rounded-lg border p-4">
      <h3 className="font-semibold">{initiative ? "Edit initiative" : "New initiative"}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          Name
          <Input name="name" defaultValue={initiative?.name} maxLength={160} required />
        </label>
        <label className="grid gap-1 text-sm">
          Target date
          <Input name="date" type="date" defaultValue={initiative?.targetDate ?? ""} />
        </label>
        <label className="grid gap-1 text-sm">
          Owner
          <select className={selectStyle} name="owner" defaultValue={initiative?.ownerId ?? ""}>
            <option value="">Unassigned</option>
            {members.map((member) => (
              <option key={member.id} value={member.id}>
                {member.name}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Parent initiative
          <select
            className={selectStyle}
            name="parent"
            defaultValue={initiative?.parentId ?? ""}
            disabled={hasChildren}
          >
            <option value="">Top level</option>
            {data.initiatives
              .filter((row) => !row.parentId && row.id !== initiative?.id)
              .map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name}
                </option>
              ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Status
          <select className={selectStyle} name="status" defaultValue={initiative?.status ?? "planned"}>
            {projectStatuses.map((state) => (
              <option key={state} value={state}>
                {projectStatusLabels[state]}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Health
          <select className={selectStyle} name="health" defaultValue={initiative?.health ?? ""}>
            <option value="">Unset</option>
            {projectHealths.map((health) => (
              <option key={health} value={health}>
                {projectHealthLabels[health]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="grid gap-1 text-sm">
        Description
        <Textarea name="description" defaultValue={initiative?.description} maxLength={4000} />
      </label>
      <fieldset className="max-h-48 space-y-1 overflow-auto rounded-md border p-3">
        <legend className="px-1 text-sm font-medium">Linked projects</legend>
        {data.projects.map((row) => (
          <label className="flex gap-2 text-sm" key={row.id}>
            <input
              type="checkbox"
              name="project"
              value={row.id}
              defaultChecked={initiative?.projectIds.includes(row.id)}
            />
            {row.name}
          </label>
        ))}
        {!data.projects.length && <p className="text-sm text-muted-foreground">No projects available.</p>}
      </fieldset>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy}>
          Save initiative
        </Button>
        <Button type="button" variant="outline" onClick={() => onClose(initiative?.id ?? "")}>
          Cancel
        </Button>
        {initiative && (
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => (confirmDelete ? void remove() : setConfirmDelete(true))}
          >
            {confirmDelete ? "Confirm deletion" : "Delete initiative"}
          </Button>
        )}
      </div>
      {confirmDelete && <p className="text-sm">Child initiatives will become top-level initiatives.</p>}
    </form>
  );
}

/** A project's or initiative's goals, with link and unlink controls for Governance writers. */
function GoalLinks({
  slug,
  target,
  id,
  links,
  objectives,
}: {
  slug: string;
  target: ObjectiveLinkTarget;
  id: string;
  links: Roadmap["goals"];
  objectives: Objective[] | null;
}) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const linked = new Set(links.map((row) => row.objectiveId));
  const choices = (objectives ?? []).filter((row) => !linked.has(row.id));
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
      router.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const objectiveId = String(new FormData(event.currentTarget).get("objective") ?? "");
    if (objectiveId) void run(() => linkGoal(slug, objectiveId, target, id));
  }
  if (!links.length && !objectives) return null;
  return (
    <div className="space-y-2 text-sm">
      {links.length > 0 && (
        <ul className="flex flex-wrap gap-x-3 gap-y-1" aria-label="Goals">
          {links.map((link) => (
            <li key={link.id} className="flex items-center gap-1">
              <span className="text-muted-foreground">Goal</span>
              <Link className="underline" href={objectiveHref(slug, link.objectiveId)}>
                {link.objectiveTitle}
              </Link>
              {objectives && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Unlink ${link.objectiveTitle}`}
                  onClick={() => void run(() => unlinkGoal(slug, link))}
                >
                  <X />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {objectives && choices.length > 0 && (
        <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
          <select className={selectStyle} name="objective" aria-label="Governance objective" defaultValue="">
            <option value="" disabled>
              Link a goal
            </option>
            {choices.map((row) => (
              <option key={row.id} value={row.id}>
                {row.title}
              </option>
            ))}
          </select>
          <Button type="submit" size="sm" variant="outline" disabled={busy}>
            Link goal
          </Button>
        </form>
      )}
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
