import type { Metadata } from "next";
import Link from "next/link";
import { recruitmentInterviewStatusLabels } from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import { PageHeader } from "@/components/page-header";
import { getRecruitmentInterviews, getWorkspaceTimeZone, requireModule } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { RecruitmentTabs } from "../nav";

export const metadata: Metadata = { title: "My interviews" };

/** The viewer's interviews: feedback owed first, then what's coming up. */
export default async function InterviewsPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  await requireModule(slug, "recruitment", "write");
  const [due, upcoming, timeZone] = await Promise.all([
    getRecruitmentInterviews(slug, { mine: "true", feedbackDue: "true", limit: "100" }),
    getRecruitmentInterviews(slug, { mine: "true", from: new Date().toISOString(), limit: "100" }),
    getWorkspaceTimeZone(slug),
  ]);
  const sections = [
    { title: "Feedback due", rows: due.interviews, empty: "No feedback owed." },
    {
      title: "Upcoming",
      rows: upcoming.interviews.filter((i) => i.status === "scheduled"),
      empty: "No interviews scheduled for you.",
    },
  ];
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Recruitment</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          <RecruitmentTabs slug={slug} current="interviews" hiring />
          {sections.map((section) => (
            <section key={section.title} className="space-y-2">
              <h2 className="text-sm font-medium">{section.title}</h2>
              {section.rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">{section.empty}</p>
              ) : (
                <ul className="divide-y rounded-lg border">
                  {section.rows.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center gap-3 p-3 text-sm">
                      <div className="min-w-0 flex-1">
                        <Link
                          href={`/${slug}/recruitment/applications/${i.applicationId}`}
                          className="font-medium hover:underline"
                        >
                          {i.candidateName}
                        </Link>
                        <p className="text-xs text-muted-foreground">
                          {i.openingTitle} · {i.title}
                          {i.location ? ` · ${i.location}` : ""}
                        </p>
                      </div>
                      <span className="text-muted-foreground">{formatDateTime(i.startsAt, timeZone)}</span>
                      {i.feedbackDue ? (
                        <Badge>Feedback due</Badge>
                      ) : (
                        i.status !== "scheduled" && (
                          <Badge variant="outline">{recruitmentInterviewStatusLabels[i.status]}</Badge>
                        )
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      </div>
    </>
  );
}
