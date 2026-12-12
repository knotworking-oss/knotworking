import type { Metadata } from "next";
import { SyncFacilityUrl } from "@/components/facilities";
import { HaccpHeader } from "@/components/haccp-header";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import { getHaccpReviewQueue, requireModule } from "@/lib/api";
import { ReviewBoard } from "./review-board";

export const metadata: Metadata = { title: "Readings awaiting review" };

/** CCP readings recorded through an API token, for a person with manage access to review. */
export default async function HaccpReviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ facility?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  await requireModule(slug, "haccp", "manage");
  const { logs, total } = await getHaccpReviewQueue(slug, await selectedFacilityIds(slug, search.facility));
  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <HaccpHeader slug={slug} />
      <div className="flex-1 overflow-y-auto">
        <ReviewBoard slug={slug} logs={logs} total={total} />
      </div>
    </>
  );
}
