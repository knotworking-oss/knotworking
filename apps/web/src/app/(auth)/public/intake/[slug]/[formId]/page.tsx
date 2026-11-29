import { IntakeSubmission } from "@/components/intake-submission";

export default async function PublicIntakePage({
  params,
}: {
  params: Promise<{ slug: string; formId: string }>;
}) {
  const { slug, formId } = await params;
  return <IntakeSubmission key={`${slug}/${formId}`} slug={slug} formId={formId} publicForm />;
}
