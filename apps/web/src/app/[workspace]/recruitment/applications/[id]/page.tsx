import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import {
  recruitmentInterviewStatusLabels,
  recruitmentRecommendationLabels,
  recruitmentRejectionReasonLabels,
  recruitmentSalaryPeriodLabels,
  type RecruitmentEventKind,
} from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import { PageHeader } from "@/components/page-header";
import {
  ApplicationActions,
  ApplicationStatusBadge,
  FeedbackForm,
  InterviewStatusButtons,
  OfferStatusBadge,
  OfferStatusButtons,
} from "@/components/recruitment";
import { getMe, getRecruitmentApplication, getWorkspaceTimeZone } from "@/lib/api";
import { formatDateTime } from "@/lib/format";

export const metadata: Metadata = { title: "Application" };

const eventText: Record<RecruitmentEventKind, string> = {
  created: "Applied",
  moved: "Moved",
  rejected: "Rejected",
  withdrawn: "Withdrew",
  reopened: "Reopened",
  interview_scheduled: "Interview scheduled",
  interview_changed: "Interview changed",
  offer_created: "Offer drafted",
  offer_changed: "Offer updated",
  hired: "Hired",
};

/**
 * One candidate's application to one opening: where it is, its history, interviews with blind
 * feedback, and offers. Hiring team and recruitment managers only.
 */
export default async function ApplicationPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const [app, timeZone, me] = await Promise.all([
    getRecruitmentApplication(slug, id),
    getWorkspaceTimeZone(slug),
    getMe(),
  ]);
  const name = `${app.candidate.firstName} ${app.candidate.lastName}`;
  const liveOffer = app.offers.find((o) => o.status === "draft" || o.status === "made");
  const accepted = app.offers.find((o) => o.status === "accepted");
  const facts: [string, ReactNode][] = [
    [
      "Opening",
      <Link key="o" className="underline" href={`/${slug}/recruitment/openings/${app.opening.id}`}>
        {app.opening.title}
      </Link>,
    ],
    ["Stage", app.stage?.name ?? "—"],
    [
      "Candidate",
      <Link key="c" className="underline" href={`/${slug}/recruitment/candidates/${app.candidate.id}`}>
        {name}
      </Link>,
    ],
  ];
  if (app.rejectionReason)
    facts.push(["Rejection reason", recruitmentRejectionReasonLabels[app.rejectionReason]]);
  if (app.staffId)
    facts.push([
      "People record",
      <Link key="p" className="underline" href={`/${slug}/people`}>
        Created
      </Link>,
    ]);

  return (
    <>
      <PageHeader>
        <Link
          href={`/${slug}/recruitment/openings/${app.opening.id}`}
          className="text-muted-foreground hover:underline"
        >
          {app.opening.title}
        </Link>
        <span className="text-muted-foreground">/</span>
        <h1 className="font-medium">{name}</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          <div className="flex flex-wrap items-center gap-3">
            <ApplicationStatusBadge status={app.status} />
            <ApplicationActions
              slug={slug}
              application={{ id: app.id, status: app.status, stageId: app.stageId, revision: app.revision }}
              stages={app.stages}
              canSchedule
              acceptedOfferStart={accepted?.startDate ?? null}
              liveOffer={!!liveOffer}
            />
          </div>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
            {facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>

          <section className="space-y-2">
            <h2 className="text-sm font-medium">Interviews</h2>
            {app.interviews.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
            {app.interviews.map((i) => {
              const mine = i.interviewers.find((f) => f.userId === me.user.id);
              return (
                <article key={i.id} className="space-y-2 rounded-lg border p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{i.title}</span>
                    <span className="text-muted-foreground">{formatDateTime(i.startsAt, timeZone)}</span>
                    {i.location && <span className="text-muted-foreground">{i.location}</span>}
                    {i.status !== "scheduled" && (
                      <Badge variant="outline">{recruitmentInterviewStatusLabels[i.status]}</Badge>
                    )}
                    <span className="ml-auto flex gap-1">
                      <InterviewStatusButtons slug={slug} interview={i} />
                    </span>
                  </div>
                  <ul className="space-y-1">
                    {i.interviewers.map((f) => (
                      <li key={f.userId}>
                        <span className="font-medium">{f.name ?? "Former member"}</span>{" "}
                        {f.rating != null ? (
                          <>
                            {f.rating}/5
                            {f.recommendation && `, ${recruitmentRecommendationLabels[f.recommendation]}`}
                            {f.notes && (
                              <p className="whitespace-pre-wrap text-muted-foreground">{f.notes}</p>
                            )}
                          </>
                        ) : (
                          <span className="text-muted-foreground">
                            {f.submitted
                              ? "Feedback submitted (hidden until you submit yours)"
                              : "Feedback pending"}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                  {mine && !mine.submitted && i.status !== "cancelled" && (
                    <FeedbackForm slug={slug} interviewId={i.id} />
                  )}
                </article>
              );
            })}
          </section>

          {app.offers.length > 0 && (
            <section className="space-y-2">
              <h2 className="text-sm font-medium">Offers</h2>
              <ul className="divide-y rounded-lg border">
                {app.offers.map((o) => (
                  <li key={o.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                    <span className="font-medium tabular-nums">
                      {o.salary} {recruitmentSalaryPeriodLabels[o.salaryPeriod]}
                    </span>
                    {o.startDate && <span className="text-muted-foreground">Starts {o.startDate}</span>}
                    <OfferStatusBadge status={o.status} />
                    <span className="ml-auto flex gap-1">
                      <OfferStatusButtons slug={slug} offer={o} />
                    </span>
                    {o.notes && <p className="w-full whitespace-pre-wrap text-muted-foreground">{o.notes}</p>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="space-y-2">
            <h2 className="text-sm font-medium">History</h2>
            <ol className="space-y-1 text-sm">
              {app.events.map((e) => (
                <li key={e.id}>
                  <span className="text-muted-foreground">{formatDateTime(e.at, timeZone)}</span>{" "}
                  {eventText[e.kind]}
                  {e.kind === "moved" && e.toStageName ? ` to ${e.toStageName}` : ""}
                  {e.rejectionReason ? ` (${recruitmentRejectionReasonLabels[e.rejectionReason]})` : ""}
                  {e.actorName ? `, by ${e.actorName}` : ""}
                  {e.note && <p className="whitespace-pre-wrap text-muted-foreground">{e.note}</p>}
                </li>
              ))}
            </ol>
          </section>
        </div>
      </div>
    </>
  );
}
