import { Badge } from "@knotworking/ui/components/badge";
import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getFieldJobTypes, requireModule } from "@/lib/api";
import { checklistOptions } from "../field-options";
import { JobTypeEditor, JobTypeStatusButton } from "../setup-controls";

export const metadata: Metadata = { title: "Job types" };

/** Kinds of field job: the usual visit length and the checklist recorded on site. */
export default async function JobTypesPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  await requireModule(slug, "field_service", "manage");
  const [{ types }, templates] = await Promise.all([getFieldJobTypes(slug), checklistOptions(slug)]);
  return (
    <>
      <PageHeader actions={<JobTypeEditor templates={templates} />}>
        <h1 className="font-medium">Job types</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          {types.length ? (
            <ul className="divide-y rounded-lg border">
              {types.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
                  <span className="min-w-0">
                    <span className="block font-medium">{t.name}</span>
                    <span className="text-muted-foreground">
                      {t.defaultDurationMinutes} min visit
                      {t.checklist ? ` · checklist: ${t.checklist.name}` : ""}
                      {t.description ? ` · ${t.description}` : ""}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    {t.status === "archived" && <Badge variant="outline">Archived</Badge>}
                    <JobTypeEditor type={t} templates={templates} />
                    <JobTypeStatusButton type={t} />
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              No job types yet. Add one (an installation, a service visit, a repair) to start raising jobs.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
