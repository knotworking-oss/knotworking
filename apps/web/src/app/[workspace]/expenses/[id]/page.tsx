import { expenseClaimParamSchema, hasModuleLevel, todayInZone } from "@knotworking/core";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { getBootstrap, getExpenseClaim, getExpenseSettings, requireModule } from "@/lib/api";
import { ExpenseDetail } from "./expense-detail";

export default async function ExpenseClaimPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  await requireModule(slug, "expenses");
  if (!expenseClaimParamSchema.safeParse({ id }).success) notFound();
  const [detail, { settings }, boot] = await Promise.all([
    getExpenseClaim(slug, id),
    getExpenseSettings(slug),
    getBootstrap(slug),
  ]);
  const allowProjects = hasModuleLevel(boot.modules.find((m) => m.id === "tasks")?.access, "read");
  return (
    <>
      <PageHeader>
        <Link className="text-muted-foreground hover:underline" href={`/${slug}/expenses`}>
          Expenses
        </Link>
        <span aria-hidden>/</span>
        <span className="truncate">{detail.claim.title}</span>
      </PageHeader>
      <main className="workspace-content flex-1 overflow-y-auto py-6">
        <ExpenseDetail
          detail={detail}
          settings={settings}
          today={todayInZone(boot.workspace.timeZone)}
          projects={allowProjects ? boot.projects.map(({ id, name }) => ({ id, name })) : undefined}
        />
      </main>
    </>
  );
}
