import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { RecruitmentSettingsForm } from "@/components/recruitment";
import { getRecruitmentSettings, hasModuleAccess } from "@/lib/api";
import { RecruitmentTabs } from "../nav";

export const metadata: Metadata = { title: "Recruitment settings" };

/** The default stage pipeline and candidate retention (managers edit; others read). */
export default async function RecruitmentSettingsPage({
  params,
}: {
  params: Promise<{ workspace: string }>;
}) {
  const { workspace: slug } = await params;
  const [settings, hiring] = await Promise.all([
    getRecruitmentSettings(slug),
    hasModuleAccess(slug, "recruitment", "write"),
  ]);
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Recruitment</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          <RecruitmentTabs slug={slug} current="settings" hiring={hiring} />
          <RecruitmentSettingsForm slug={slug} settings={settings} />
        </div>
      </div>
    </>
  );
}
