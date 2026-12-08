import { expenseClaimListSchema } from "@knotworking/core";
import { PageHeader } from "@/components/page-header";
import { getBootstrap, getExpenseClaims, requireModule } from "@/lib/api";
import { ExpenseClaimList } from "./claim-list";
import { NewExpenseClaim } from "./new-claim";

export default async function ExpensesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ q?: string; before?: string }>;
}) {
  const { workspace: slug } = await params;
  await requireModule(slug, "expenses");
  const parsed = expenseClaimListSchema.safeParse({ ...(await searchParams), view: "mine" });
  const query = parsed.success ? parsed.data : expenseClaimListSchema.parse({});
  const [list, boot] = await Promise.all([getExpenseClaims(slug, query), getBootstrap(slug)]);
  return (
    <>
      <PageHeader actions={<NewExpenseClaim currency={boot.workspace.currency} />}>
        <h1 className="font-medium">My expense claims</h1>
      </PageHeader>
      <main className="workspace-content flex-1 overflow-y-auto py-6">
        <ExpenseClaimList {...list} slug={slug} q={query.q} path={`/${slug}/expenses`} />
      </main>
    </>
  );
}
