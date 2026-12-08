import type { Metadata } from "next";
import { RequestSurvey } from "./request-survey";

export const metadata: Metadata = {
  title: "Rate your support",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function RequestSurveyPage({
  params,
}: {
  params: Promise<{ slug: string; taskId: string }>;
}) {
  const { slug, taskId } = await params;
  return (
    <main className="mx-auto w-full max-w-xl px-4 py-10 sm:px-8">
      <RequestSurvey key={`${slug}/${taskId}`} slug={slug} taskId={taskId} />
    </main>
  );
}
