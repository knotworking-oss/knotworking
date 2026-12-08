import { riskPageSchema } from "@knotworking/core";
import Link from "next/link";
import { getRisk, getRiskActivity, getRiskReviews } from "@/lib/api";
import { RiskDetail } from "./risk-detail";

export default async function RiskDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string; id: string }>;
  searchParams: Promise<{ reviews?: string; activity?: string }>;
}) {
  const [{ workspace, id }, q] = await Promise.all([params, searchParams]);
  const offset = (value: string | undefined) => {
    const parsed = riskPageSchema.safeParse({ offset: value });
    return parsed.success ? parsed.data.offset : 0;
  };
  const reviewOffset = offset(q.reviews);
  const activityOffset = offset(q.activity);
  const [detail, reviews, activity] = await Promise.all([
    getRisk(workspace, id),
    getRiskReviews(workspace, id, String(reviewOffset)),
    getRiskActivity(workspace, id, String(activityOffset)),
  ]);
  return (
    <main className="workspace-content flex-1 space-y-5 overflow-y-auto py-6">
      <Link href={`/${workspace}/risk`} className="text-sm text-muted-foreground hover:underline">
        Risk register
      </Link>
      <RiskDetail
        detail={detail}
        reviews={reviews}
        activity={activity}
        reviewOffset={reviewOffset}
        activityOffset={activityOffset}
      />
    </main>
  );
}
