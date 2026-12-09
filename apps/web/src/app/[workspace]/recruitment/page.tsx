import { Badge } from "@knotworking/ui/components/badge";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { NewOpeningButton, OpeningStatusBadge } from "@/components/recruitment";
import { getRecruitmentOpenings, hasModuleAccess } from "@/lib/api";
import { RecruitmentTabs } from "./nav";

export const metadata: Metadata = { title: "Recruitment" };

const filters = [
  { key: "live", label: "Live" },
  { key: "draft", label: "Drafts" },
  { key: "filled", label: "Filled" },
  { key: "closed", label: "Closed" },
  { key: "all", label: "All" },
] as const;

/** Openings: every reader sees the roles and their pipeline counts; candidates are behind the board. */
export default async function RecruitmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ status?: string; q?: string; mine?: string }>;
}) {
  const [{ workspace: slug }, raw] = await Promise.all([params, searchParams]);
  const status = filters.some((f) => f.key === raw.status) ? raw.status! : "live";
  const [{ openings, total }, hiring] = await Promise.all([
    getRecruitmentOpenings(slug, {
      status,
      ...(raw.q ? { q: raw.q } : {}),
      ...(raw.mine === "true" ? { mine: "true" as const } : {}),
      limit: "200",
    }),
    hasModuleAccess(slug, "recruitment", "write"),
  ]);
  return (
    <>
      <PageHeader actions={<NewOpeningButton slug={slug} />}>
        <h1 className="font-medium">Recruitment</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <RecruitmentTabs slug={slug} current="openings" hiring={hiring} />
          <div className="flex flex-wrap items-center gap-2 text-sm">
            {filters.map((f) => (
              <Link
                key={f.key}
                href={`/${slug}/recruitment?status=${f.key}${raw.mine === "true" ? "&mine=true" : ""}`}
                className={
                  f.key === status
                    ? "rounded-md bg-muted px-2 py-1 font-medium"
                    : "rounded-md px-2 py-1 text-muted-foreground"
                }
              >
                {f.label}
              </Link>
            ))}
            {hiring && (
              <Link
                href={`/${slug}/recruitment?status=${status}${raw.mine === "true" ? "" : "&mine=true"}`}
                className="ml-auto text-muted-foreground underline"
              >
                {raw.mine === "true" ? "All openings" : "Openings I hire for"}
              </Link>
            )}
          </div>
          {openings.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">No openings here.</p>
          ) : (
            <ul className="divide-y rounded-lg border">
              {openings.map((o) => (
                <li key={o.id} className="flex flex-wrap items-center gap-3 p-3">
                  <div className="min-w-0 flex-1">
                    <Link
                      href={`/${slug}/recruitment/openings/${o.id}`}
                      className="font-medium hover:underline"
                    >
                      {o.title}
                    </Link>
                    <p className="text-xs text-muted-foreground">
                      {[
                        o.department,
                        o.location,
                        o.hiringManagerName && `Hiring manager ${o.hiringManagerName}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {o.counts.active} in pipeline · {o.counts.hired}/{o.headcount} hired
                  </span>
                  {o.canSeeCandidates && <Badge variant="outline">Hiring team</Badge>}
                  <OpeningStatusBadge status={o.status} />
                </li>
              ))}
            </ul>
          )}
          {total > openings.length && (
            <p className="text-xs text-muted-foreground">
              Showing {openings.length} of {total}.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
