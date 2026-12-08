import { expenseReportSchema, formatMoney } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Label } from "@knotworking/ui/components/label";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { getExpenseReport, requireModule } from "@/lib/api";

export default async function ExpenseReportsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ group?: string; from?: string; to?: string; offset?: string }>;
}) {
  const { workspace: slug } = await params;
  await requireModule(slug, "expenses", "manage");
  const input = await searchParams;
  const parsed = expenseReportSchema.safeParse({
    ...input,
    from: input.from || undefined,
    to: input.to || undefined,
  });
  const filter = parsed.success ? parsed.data : expenseReportSchema.parse({});
  const { group, from, to, offset } = filter;
  const result = parsed.success
    ? await getExpenseReport(slug, { group, from, to, offset: String(offset) })
    : null;
  const pageHref = (next: number) =>
    `?${new URLSearchParams({ group, from: from ?? "", to: to ?? "", offset: String(next) })}`;
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Expense reports</h1>
      </PageHeader>
      <main className="workspace-content flex-1 space-y-5 overflow-y-auto py-6">
        <p className="text-sm text-muted-foreground">
          Approved and paid claims, using the dates on expense lines. Totals are shown per currency.
        </p>
        <form className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 text-sm">
            Group by
            <select name="group" defaultValue={group} className="h-9 rounded-md border bg-background px-2">
              <option value="month">Month</option>
              <option value="person">Person</option>
              <option value="category">Category</option>
            </select>
          </label>
          <div className="space-y-1">
            <Label htmlFor="from">From</Label>
            <Input type="date" id="from" name="from" defaultValue={input.from} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="to">To</Label>
            <Input type="date" id="to" name="to" defaultValue={input.to} />
          </div>
          <Button variant="outline">Run report</Button>
        </form>
        {!parsed.success && (
          <p className="text-sm text-destructive" role="alert">
            {parsed.error.issues[0]!.message}
          </p>
        )}
        {result && (
          <>
            {result.rows.length ? (
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/40 text-muted-foreground">
                    <tr>
                      <th scope="col" className="p-3 text-left font-medium">
                        {group === "month" ? "Month" : group === "person" ? "Person" : "Category"}
                      </th>
                      {["Currency", "Lines", "Net", "Tax", "Total"].map((label) => (
                        <th scope="col" className="p-3 text-right font-medium" key={label}>
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.rows.map((row) => (
                      <tr key={`${row.key}-${row.currency}`} className="border-t">
                        <th scope="row" className="p-3 text-left font-medium">
                          {row.label}
                        </th>
                        <td className="p-3 text-right">{row.currency}</td>
                        <td className="p-3 text-right tabular-nums">{row.lines}</td>
                        {[row.net, row.tax, row.gross].map((amount, i) => (
                          <td key={i} className="p-3 text-right whitespace-nowrap tabular-nums">
                            {formatMoney(Number(amount), row.currency)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">No expenses match these dates.</p>
            )}
            <nav aria-label="Report pages" className="flex gap-2">
              {offset > 0 && (
                <Button asChild variant="outline" size="sm">
                  <Link href={pageHref(Math.max(0, offset - 50))}>Previous</Link>
                </Button>
              )}
              {result.nextOffset !== null && (
                <Button asChild variant="outline" size="sm">
                  <Link href={pageHref(result.nextOffset)}>Next</Link>
                </Button>
              )}
            </nav>
          </>
        )}
      </main>
    </>
  );
}
