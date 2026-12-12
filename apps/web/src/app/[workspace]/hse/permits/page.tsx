import Link from "next/link";
import { hasModuleLevel, parseFacilityParam } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { FacilityChip, SyncFacilityUrl } from "@/components/facilities";
import { PageHeader } from "@/components/page-header";
import { getHsePermits, getBootstrap, getFacilities } from "@/lib/api";
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ offset?: string; facility?: string }>;
}) {
  const [{ workspace: slug }, q] = await Promise.all([params, searchParams]);
  const offset = /^\d{1,8}$/.test(q.offset ?? "") ? Number(q.offset) : 0;
  const register = await getFacilities(slug);
  const selected =
    parseFacilityParam(
      q.facility,
      register.facilities.filter((f) => f.status === "active"),
    ) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const multiFacility = register.facilities.length > 1;
  const [page, boot] = await Promise.all([
    getHsePermits(slug, String(offset), facilityIds),
    getBootstrap(slug),
  ]);
  const href = (o: number) =>
    `?${new URLSearchParams({ ...(q.facility ? { facility: q.facility } : {}), offset: String(o) })}`;
  return (
    <>
      <SyncFacilityUrl facility={q.facility} />
      <PageHeader>
        <h1 className="font-medium">Contractor permits</h1>
      </PageHeader>
      <div className="workspace-content flex-1 space-y-5 overflow-y-auto py-6">
        <div className="flex flex-wrap items-start justify-end gap-3">
          {hasModuleLevel(boot.modules.find((m) => m.id === "hse")?.access, "write") && (
            <Button asChild>
              <Link href={`/${slug}/hse/permits/new`}>Prepare permit</Link>
            </Button>
          )}
        </div>
        {page.permits.map((p) => (
          <article key={p.id} className="space-y-1 rounded-md border p-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Link className="font-medium underline" href={`/${slug}/hse/permits/${p.id}`}>
                {p.title}
              </Link>
              {multiFacility && (
                <FacilityChip facilityId={p.facilityId} facilities={register.facilities} showGroup />
              )}
            </div>
            <p>
              {p.status} · {p.body.startsOn} to {p.body.endsOn}
              {p.expired ? " · expired — review work authorisation" : ""}
            </p>
            <p>{p.body.workScope}</p>
          </article>
        ))}
        {!page.total && <p className="text-sm text-muted-foreground">No permits recorded.</p>}
        <nav className="flex gap-4 text-sm" aria-label="Permit pages">
          <span>{page.total} permits</span>
          {offset > 0 && <Link href={href(Math.max(0, offset - page.limit))}>Previous</Link>}
          {offset + page.permits.length < page.total && <Link href={href(offset + page.limit)}>Next</Link>}
        </nav>
      </div>
    </>
  );
}
