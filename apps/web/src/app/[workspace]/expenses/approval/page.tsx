import { expenseClaimListSchema } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { getExpenseClaims, requireModule } from "@/lib/api";
import { ExpenseClaimList } from "../claim-list";

export default async function ExpenseApprovalPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ q?: string; before?: string; view?: string }>;
}) {
  const { workspace: slug } = await params;
  await requireModule(slug, "expenses", "manage");
  const input = await searchParams;
  const view = input.view === "reviewed" || input.view === "approved" ? input.view : "queue";
  const parsed = expenseClaimListSchema.safeParse({ ...input, view });
  const query = parsed.success ? parsed.data : expenseClaimListSchema.parse({ view });
  const list = await getExpenseClaims(slug, query);
  const path = `/${slug}/expenses/approval`;
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Expense approval queue</h1>
      </PageHeader>
      <main className="workspace-content flex-1 space-y-4 overflow-y-auto py-6">
        <nav aria-label="Claim status" className="flex flex-wrap gap-2">
          {(
            [
              ["queue", "Awaiting review"],
              ["approved", "Awaiting payment"],
              ["reviewed", "Reviewed"],
            ] as const
          ).map(([value, label]) => (
            <Button key={value} variant={view === value ? "secondary" : "ghost"} size="sm" asChild>
              <Link href={`${path}?view=${value}`} aria-current={view === value ? "page" : undefined}>
                {label}
              </Link>
            </Button>
          ))}
        </nav>
        <ExpenseClaimList {...list} slug={slug} path={path} q={query.q} view={view} />
      </main>
    </>
  );
}
