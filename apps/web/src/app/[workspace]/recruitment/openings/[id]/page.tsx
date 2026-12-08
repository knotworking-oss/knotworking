import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { recruitmentEmploymentTypeLabels } from "@knotworking/core";
import { PageHeader } from "@/components/page-header";
import {
  AddApplicationButton,
  EditOpeningButton,
  OpeningStagesEditor,
  OpeningStatusBadge,
  PipelineBoard,
} from "@/components/recruitment";
import { getRecruitmentBoard, getRecruitmentOpening, hasModuleAccess } from "@/lib/api";

export const metadata: Metadata = { title: "Opening" };

/**
 * One opening. The hiring team (and recruitment managers) get the pipeline board with its
 * candidates; everyone else sees the role and how many people are at each stage.
 */
export default async function OpeningPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const [opening, manager] = await Promise.all([
    getRecruitmentOpening(slug, id),
    hasModuleAccess(slug, "recruitment", "manage"),
  ]);
  const board = opening.canSeeCandidates ? await getRecruitmentBoard(slug, id) : null;
  const facts: [string, ReactNode][] = [
    ["Employment", recruitmentEmploymentTypeLabels[opening.employmentType]],
    ["Headcount", `${opening.counts.hired} of ${opening.headcount} hired`],
  ];
  if (opening.department) facts.push(["Team", opening.department]);
  if (opening.location) facts.push(["Location", opening.location]);
  facts.push(["Hiring manager", opening.hiringManagerName ?? "—"]);
  if (opening.hiringTeam.length)
    facts.push(["Hiring team", opening.hiringTeam.map((m) => m.name ?? "Former member").join(", ")]);

  return (
    <>
      <PageHeader
        actions={
          <>
            {board && (opening.status === "open" || opening.status === "on_hold") && (
              <AddApplicationButton slug={slug} openingId={opening.id} />
            )}
            <EditOpeningButton
              slug={slug}
              opening={{
                id: opening.id,
                title: opening.title,
                department: opening.department,
                location: opening.location,
                employmentType: opening.employmentType,
                hiringManagerId: opening.hiringManagerId,
                hiringTeamIds: opening.hiringTeamIds,
                headcount: opening.headcount,
                status: opening.status,
                description: opening.description,
                revision: opening.revision,
              }}
            />
          </>
        }
      >
        <Link href={`/${slug}/recruitment`} className="text-muted-foreground hover:underline">
          Recruitment
        </Link>
        <span className="text-muted-foreground">/</span>
        <h1 className="font-medium">{opening.title}</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          <OpeningStatusBadge status={opening.status} />
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
            {facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {opening.description && <p className="text-sm whitespace-pre-wrap">{opening.description}</p>}
          {board ? (
            <PipelineBoard
              slug={slug}
              stages={opening.stages}
              cards={board.applications.map((a) => ({
                id: a.id,
                candidateName: a.candidateName,
                stageId: a.stageId,
                status: a.status,
                revision: a.revision,
                source: a.source,
                nextInterviewAt: a.nextInterviewAt,
              }))}
            />
          ) : (
            <section className="space-y-2">
              <h2 className="text-sm font-medium">Pipeline</h2>
              <ul className="flex flex-wrap gap-2 text-sm">
                {opening.stages.map((s) => (
                  <li key={s.id} className="rounded-md border px-3 py-2">
                    {s.name} <span className="text-muted-foreground tabular-nums">{s.activeCount}</span>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-muted-foreground">
                Candidates are visible to recruitment managers and this opening&apos;s hiring team.
              </p>
            </section>
          )}
          {manager && (
            <OpeningStagesEditor
              slug={slug}
              openingId={opening.id}
              revision={opening.revision}
              stages={opening.stages}
            />
          )}
        </div>
      </div>
    </>
  );
}
