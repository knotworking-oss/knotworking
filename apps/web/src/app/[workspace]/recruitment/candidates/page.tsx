import type { Metadata } from "next";
import Link from "next/link";
import { Input } from "@knotworking/ui/components/input";
import { PageHeader } from "@/components/page-header";
import { ApplicationStatusBadge } from "@/components/recruitment";
import { getRecruitmentCandidates, requireModule } from "@/lib/api";
import { RecruitmentTabs } from "../nav";

export const metadata: Metadata = { title: "Candidates" };

/** Candidates on the openings the viewer hires for (every candidate for recruitment managers). */
export default async function CandidatesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ q?: string }>;
}) {
  const [{ workspace: slug }, { q }] = await Promise.all([params, searchParams]);
  await requireModule(slug, "recruitment", "write");
  const { candidates, total } = await getRecruitmentCandidates(slug, { ...(q ? { q } : {}), limit: "200" });
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Recruitment</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <RecruitmentTabs slug={slug} current="candidates" hiring />
          <form className="max-w-sm">
            <Input
              name="q"
              type="search"
              defaultValue={q}
              placeholder="Search name, email or source"
              aria-label="Search candidates"
            />
          </form>
          {candidates.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">No candidates.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {candidates.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/${slug}/recruitment/candidates/${c.id}`}
                      className="font-medium hover:underline"
                    >
                      {c.firstName} {c.lastName}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      {[c.email, c.source].filter(Boolean).join(" · ")}
                    </p>
                  </div>
                  <ul className="flex flex-wrap gap-2 text-xs">
                    {c.applications.slice(0, 3).map((a) => (
                      <li key={a.id} className="flex items-center gap-1">
                        <Link href={`/${slug}/recruitment/applications/${a.id}`} className="hover:underline">
                          {a.openingTitle}: {a.stageName}
                        </Link>
                        {a.status !== "active" && <ApplicationStatusBadge status={a.status} />}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
          {total > candidates.length && (
            <p className="text-xs text-muted-foreground">
              Showing {candidates.length} of {total}.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
