import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { RecordAttachments } from "@/components/record-attachments";
import { ApplicationStatusBadge, CandidateActions } from "@/components/recruitment";
import { getRecruitmentCandidate, getWorkspaceTimeZone } from "@/lib/api";
import { formatDateTime } from "@/lib/format";

export const metadata: Metadata = { title: "Candidate" };

/** A candidate: contact details, CV and documents, and their applications the viewer may see. */
export default async function CandidatePage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const [candidate, timeZone] = await Promise.all([
    getRecruitmentCandidate(slug, id),
    getWorkspaceTimeZone(slug),
  ]);
  const anonymised = candidate.anonymisedAt != null;
  const facts: [string, ReactNode][] = [];
  if (candidate.email)
    facts.push([
      "Email",
      <a key="e" className="underline" href={`mailto:${candidate.email}`}>
        {candidate.email}
      </a>,
    ]);
  if (candidate.phone) facts.push(["Phone", candidate.phone]);
  if (candidate.source) facts.push(["Source", candidate.source]);
  if (anonymised) facts.push(["Anonymised", formatDateTime(candidate.anonymisedAt!, timeZone)]);
  return (
    <>
      <PageHeader actions={<CandidateActions slug={slug} candidate={candidate} />}>
        <Link href={`/${slug}/recruitment/candidates`} className="text-muted-foreground hover:underline">
          Candidates
        </Link>
        <span className="text-muted-foreground">/</span>
        <h1 className="font-medium">
          {candidate.firstName} {candidate.lastName}
        </h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          {facts.length > 0 && (
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
              {facts.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {candidate.notes && <p className="text-sm whitespace-pre-wrap">{candidate.notes}</p>}
          <section className="space-y-2">
            <h2 className="text-sm font-medium">Applications</h2>
            <ul className="divide-y rounded-lg border">
              {candidate.applications.map((a) => (
                <li key={a.id} className="flex items-center gap-3 p-3 text-sm">
                  <Link href={`/${slug}/recruitment/applications/${a.id}`} className="flex-1 hover:underline">
                    {a.openingTitle}
                  </Link>
                  <span className="text-muted-foreground">{a.stageName}</span>
                  <ApplicationStatusBadge status={a.status} />
                </li>
              ))}
            </ul>
          </section>
          {!anonymised && <RecordAttachments entityType="recruitment_candidate" entityId={candidate.id} />}
        </div>
      </div>
    </>
  );
}
