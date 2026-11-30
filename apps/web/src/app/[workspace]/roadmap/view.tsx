"use client";

import {
  initiativeSchema,
  projectHealthLabels,
  projectHealths,
  projectStatusLabels,
  projectStatuses,
  type InitiativeInput,
  type RoadmapGoalTarget,
  type WorkflowStateType,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { GanttChart, type GanttTask } from "@/components/gantt-chart";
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
  const [selected, select] = useState(initialInitiative);
  const [editing, edit] = useState(false);
  const [groupBy, setGroupBy] = useState<"initiative" | "team">("initiative");
  const [group, setGroup] = useState("");
  const [q, setQuery] = useState(initialQuery);
  const selectedInitiative = data.initiatives.find((row) => row.id === selected);
  const parent = data.initiatives.find((row) => row.id === selectedInitiative?.parentId);
  const initiativeProjectIds = (row: Initiative) =>
    new Set([
      ...row.projectIds,
      ...data.initiatives.filter((child) => child.parentId === row.id).flatMap((child) => child.projectIds),
    ]);
  const groups =
    groupBy === "initiative"
      ? data.initiatives.map((row) => ({ id: row.id, name: row.name }))
      : idx.boot.teams.map((row) => ({ id: row.id, name: row.name }));
  const match = (value: string) => value.toLowerCase().includes(q.trim().toLowerCase());
  const milestoneProjectIds = new Set(
    data.milestones.filter((row) => match(row.name)).map((row) => row.projectId),
  );
  const matchingProjects = data.projects.filter((row) => match(row.name) || milestoneProjectIds.has(row.id));
  const byGroup = groups.map((entry) => {
    const initiative =
      groupBy === "initiative" ? data.initiatives.find((row) => row.id === entry.id) : undefined;
    const projectIds = initiative ? initiativeProjectIds(initiative) : undefined;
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
      name: groupBy === "initiative" ? "No initiative" : "No project team",
      projects: matchingProjects.filter((row) => !grouped.has(row.id)),
    },
  ].filter((entry) => (!group || entry.id === group) && entry.projects.length);
  const visibleIds = new Set(visibleGroups.flatMap((entry) => entry.projects.map((row) => row.id)));
  const projects = matchingProjects.filter((row) => visibleIds.has(row.id));
  const goal = (target: RoadmapGoalTarget, id: string) =>
    data.goals.find((row) => row.target === target && row.targetId === id);
  const goalLink = (target: RoadmapGoalTarget, id: string) => {
    const link = goal(target, id);
    return link ? (
      <Link className="underline" href={`/${slug}/governance/objectives#objective-${link.objectiveId}`}>
        {link.objectiveTitle}
      </Link>
    ) : null;
  };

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
            {goalLink("initiative", selectedInitiative.id)}
            {manage && objectives && (
              <GoalForm
                key={selectedInitiative.id}
                slug={slug}
                target="initiative"
                id={selectedInitiative.id}
                objectives={objectives}
                current={goal("initiative", selectedInitiative.id)?.objectiveId}
              />
            )}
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
                setGroupBy(event.target.value === "team" ? "team" : "initiative");
                setGroup("");
              }}
            >
              <option value="initiative">Initiative</option>
              <option value="team">Team</option>
            </select>
          </label>
          <select
            aria-label={groupBy === "team" ? "Team group" : "Initiative group"}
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
            <option value="unlinked">{groupBy === "initiative" ? "No initiative" : "No project team"}</option>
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
                  {goalLink("project", row.id)}
                  {manage && objectives && (
                    <GoalForm
                      slug={slug}
                      target="project"
                      id={row.id}
                      objectives={objectives}
                      current={goal("project", row.id)?.objectiveId}
                    />
                  )}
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

function GoalForm({
  slug,
  target,
  id,
  objectives,
  current,
}: {
  slug: string;
  target: RoadmapGoalTarget;
  id: string;
  objectives: Objective[];
  current?: string;
}) {
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const objectiveId = String(new FormData(event.currentTarget).get("objective") ?? "") || null;
    setBusy(true);
    setError("");
    try {
      await unwrap(
        api().goals[":target"][":id"].$put({ param: { slug, target, id }, json: { objectiveId } }),
      );
      router.refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-sm">
        Governance objective
        <select className={selectStyle} key={current} name="objective" defaultValue={current ?? ""}>
          <option value="">Unlinked</option>
          {objectives.map((row) => (
            <option key={row.id} value={row.id}>
              {row.title}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit" size="sm" variant="outline" disabled={busy}>
        Save objective link
      </Button>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
