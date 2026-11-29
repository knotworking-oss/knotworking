import { addDays, materialPlanQuerySchema, modules, stockAmount } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Card } from "@knotworking/ui/components/card";
import { Field, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@knotworking/ui/components/table";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { formatAmount } from "@/components/stock-badges";
import { getMaterialPlan, getWorkspaceToday } from "@/lib/api";
import { DemandNav } from "../demand-nav";

export const metadata: Metadata = { title: "Sales and material planning" };

const issueLabels = {
  inactive_item: "Item is inactive",
  recipe_choice: "Multiple approved recipes. Choose which to use.",
  missing_recipe: "No active recipe with an approved version",
  invalid_recipe: "Recipe yield or component data needs correction",
  recipe_cycle: "Recipe contains a circular material dependency",
};

const sourceLabels = {
  sales: "Sales order",
  forecast: "Forecast",
  batch: "Open batch",
  recipe: "Proposed batch",
};

export default async function MaterialsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ to?: string; buyDays?: string; makeDays?: string }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const today = await getWorkspaceToday(slug);
  const parsed = materialPlanQuerySchema.safeParse({
    to: search.to,
    buyDays: search.buyDays || undefined,
    makeDays: search.makeDays || undefined,
  });
  const invalid =
    !parsed.success ||
    (parsed.data.to !== undefined && (parsed.data.to < today || parsed.data.to > addDays(today, 365)));
  const plan = await getMaterialPlan(
    slug,
    invalid
      ? {}
      : {
          ...(parsed.data.to && { to: parsed.data.to }),
          ...(parsed.data.buyDays !== undefined && { buyDays: String(parsed.data.buyDays) }),
          ...(parsed.data.makeDays !== undefined && { makeDays: String(parsed.data.makeDays) }),
        },
  );

  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Demand</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content flex flex-col gap-5 py-8">
          <DemandNav slug={slug} current="materials" />
          <h2 className="text-xl font-semibold">Sales and material planning</h2>
          {!plan.available ? (
            <p className="text-sm text-muted-foreground">
              Enable and grant read access to {plan.missing.map((id) => modules[id].name).join(", ")} to run
              this plan.
            </p>
          ) : (
            <>
              <form className="flex flex-wrap items-end gap-3">
                <Field className="w-44">
                  <FieldLabel htmlFor="material-to">Plan through</FieldLabel>
                  <Input
                    id="material-to"
                    name="to"
                    type="date"
                    min={today}
                    max={addDays(today, 365)}
                    defaultValue={plan.to}
                    required
                  />
                </Field>
                <Field className="w-40">
                  <FieldLabel htmlFor="material-buy-days">Buy lead days</FieldLabel>
                  <Input
                    id="material-buy-days"
                    name="buyDays"
                    type="number"
                    min={0}
                    max={365}
                    defaultValue={plan.buyDays ?? ""}
                    placeholder="Unknown"
                  />
                </Field>
                <Field className="w-40">
                  <FieldLabel htmlFor="material-make-days">Make lead days</FieldLabel>
                  <Input
                    id="material-make-days"
                    name="makeDays"
                    type="number"
                    min={0}
                    max={365}
                    defaultValue={plan.makeDays ?? ""}
                    placeholder="Unknown"
                  />
                </Field>
                <Button type="submit" variant="outline">
                  Update plan
                </Button>
              </form>
              {invalid && (
                <p className="text-sm text-destructive">
                  Invalid date or lead time. Showing the default plan.
                </p>
              )}
              <p className="text-sm text-muted-foreground">
                Released stock is reduced by active reservations and allocations. Sent purchases and open
                batch output count from their due date. Check overdue or undated receipts before ordering.
                Lead times use calendar days. Check component proposals and capacity before committing
                batches.
              </p>
              {plan.warnings.length > 0 && (
                <ul className="list-disc px-5 text-sm">
                  {plan.warnings.map((warning, i) => (
                    <li key={i}>{warning}</li>
                  ))}
                </ul>
              )}
              {plan.rows.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No outstanding material demand through {plan.to}.
                </p>
              ) : (
                <Card className="overflow-x-auto py-0">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Item</TableHead>
                        <TableHead>Stock today</TableHead>
                        <TableHead>Due</TableHead>
                        <TableHead>Demand and cover</TableHead>
                        <TableHead>Proposal</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {plan.rows.flatMap((row) => {
                        const amount = (quantity: number) => formatAmount(stockAmount(quantity, row.item));
                        return row.periods.map((period, index) => {
                          const proposal = period.proposal;
                          return (
                            <TableRow key={`${row.item.id}/${period.date}`} className="align-top">
                              {index === 0 && (
                                <>
                                  <TableCell rowSpan={row.periods.length} className="whitespace-normal">
                                    <div className="font-medium">{row.item.name}</div>
                                    <div className="font-mono text-xs text-muted-foreground">
                                      {row.item.code}
                                    </div>
                                  </TableCell>
                                  <TableCell rowSpan={row.periods.length}>
                                    {amount(row.free)} free
                                    <div className="text-xs text-muted-foreground">
                                      {amount(row.held)} held of {amount(row.onHand)}
                                    </div>
                                    {row.supply.length > 0 && (
                                      <details className="mt-2 text-xs whitespace-normal">
                                        <summary>Incoming supply</summary>
                                        <ul>
                                          {row.supply.map((supply, i) => (
                                            <li key={i}>
                                              {supply.reference} · {amount(supply.quantity)} ·{" "}
                                              {supply.date ?? "Undated"}
                                              {(!supply.date || supply.date < plan.today) && " · excluded"}
                                            </li>
                                          ))}
                                        </ul>
                                      </details>
                                    )}
                                  </TableCell>
                                </>
                              )}
                              <TableCell>{period.date}</TableCell>
                              <TableCell className="whitespace-normal">
                                <details>
                                  <summary>
                                    {amount(
                                      period.sources.reduce(
                                        (sum, source) => sum + source.quantity + (source.reserved ?? 0),
                                        0,
                                      ),
                                    )}{" "}
                                    required
                                  </summary>
                                  <ul className="text-xs text-muted-foreground">
                                    {period.sources.map((source, i) => (
                                      <li key={i}>
                                        {sourceLabels[source.source]}
                                        {source.source !== "forecast" && ` ${source.reference}`} ·{" "}
                                        {amount(source.quantity + (source.reserved ?? 0))}
                                        {!!source.reserved &&
                                          ` (${amount(source.reserved)} held for this batch)`}
                                        {source.date < plan.today && ` · due ${source.date}`}
                                      </li>
                                    ))}
                                  </ul>
                                </details>
                                <div className="text-xs text-muted-foreground">
                                  {amount(period.fromStock)} from free stock · {amount(period.fromSupply)}{" "}
                                  from expected supply
                                  {period.fromProposedSurplus > 0 &&
                                    ` · ${amount(period.fromProposedSurplus)} from proposed batches`}
                                </div>
                              </TableCell>
                              <TableCell className="whitespace-normal">
                                {!proposal ? (
                                  period.fromProposedSurplus > 0 ? (
                                    "Depends on proposals"
                                  ) : (
                                    "Covered"
                                  )
                                ) : proposal.action === "review" ? (
                                  <>
                                    <div className="font-medium">
                                      Review · {amount(proposal.quantity)} short
                                    </div>
                                    {proposal.reason && (
                                      <div className="text-xs">{issueLabels[proposal.reason]}</div>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    <Link
                                      className="font-medium underline-offset-4 hover:underline"
                                      href={
                                        proposal.action === "buy"
                                          ? `/${slug}/purchasing`
                                          : `/${slug}/production?week=${period.date}`
                                      }
                                    >
                                      {proposal.action === "buy" ? "Buy" : "Make"} {amount(proposal.quantity)}
                                    </Link>
                                    {proposal.recipe && (
                                      <div className="text-xs">
                                        <Link
                                          className="hover:underline"
                                          href={`/${slug}/recipes/${proposal.recipe.id}`}
                                        >
                                          {proposal.recipe.code}
                                        </Link>
                                        {" · "}
                                        {proposal.recipe.batches}{" "}
                                        {proposal.recipe.batches === 1 ? "batch" : "batches"}
                                      </div>
                                    )}
                                    <div
                                      className={
                                        proposal.late
                                          ? "text-xs text-destructive"
                                          : "text-xs text-muted-foreground"
                                      }
                                    >
                                      {proposal.releaseOn
                                        ? `${proposal.action === "buy" ? "Order by" : "Start by"} ${proposal.releaseOn}${proposal.late ? " · late" : ""}`
                                        : "Lead time unknown"}
                                    </div>
                                  </>
                                )}
                              </TableCell>
                            </TableRow>
                          );
                        });
                      })}
                    </TableBody>
                  </Table>
                </Card>
              )}
              {plan.forecasts.length > 0 && (
                <details className="text-sm">
                  <summary className="font-medium">Forecast consumption</summary>
                  <p className="my-2 text-muted-foreground">
                    Consumption requires matching item, ISO week and a sales customer ID on the forecast line.
                    Unmatched quantities are added to outstanding sales.
                  </p>
                  <ul className="space-y-1">
                    {plan.forecasts.map((line) => (
                      <li key={line.id}>
                        {line.item.code} · {line.periodStart} ·{" "}
                        {formatAmount(stockAmount(line.consumed, line.item))} consumed,{" "}
                        {formatAmount(stockAmount(line.remaining, line.item))} remaining
                        {line.reason === "no_stable_customer_reference" && " · no sales customer ID"}
                        {line.reason === "no_matching_commitment" &&
                          " · no matching outstanding sales quantity"}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
