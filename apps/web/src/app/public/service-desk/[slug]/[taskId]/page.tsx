import type { Metadata } from "next";
import { RequestStatus } from "./request-status";

export const metadata: Metadata = {
  title: "Your request",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function RequestStatusPage({
  params,
}: {
  params: Promise<{ slug: string; taskId: string }>;
}) {
  const { slug, taskId } = await params;
  return (
    <main className="mx-auto w-full max-w-2xl space-y-6 px-4 py-10 sm:px-8">
      <RequestStatus key={`${slug}/${taskId}`} slug={slug} taskId={taskId} />
    </main>
  );
}
