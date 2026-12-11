import {
  addDays,
  canOrderFromSupplier,
  hasModuleLevel,
  materialPlanQuerySchema,
  modules,
  parseFacilityParam,
  stockAmount,
  type ModuleId,
} from "@knotworking/core";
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
import { SyncFacilityUrl } from "@/components/facilities";
import { PageHeader } from "@/components/page-header";
import { formatAmount } from "@/components/stock-badges";
import {
  getBootstrap,
  getMaterialConversions,
  getMaterialPlan,
  getProductionLines,
  getStockLocations,
  getSuppliers,
  getWorkspaceToday,
} from "@/lib/api";
import { ConversionReview, type ProposalChoice } from "./conversion-review";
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
  searchParams: Promise<{
    to?: string;
    buyDays?: string;
    makeDays?: string;
    facility?: string;
    conversionOffset?: string;
  }>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const [today, boot] = await Promise.all([getWorkspaceToday(slug), getBootstrap(slug)]);
  const activeFacilities = boot.facilities.filter((f) => f.status === "active");
  const selected = parseFacilityParam(search.facility, activeFacilities) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const selectedFacilityId = selected !== "all" && selected.length === 1 ? selected[0]! : null;
  const parsed = materialPlanQuerySchema.safeParse({
    to: search.to,
    buyDays: search.buyDays || undefined,
    makeDays: search.makeDays || undefined,
    facilityIds,
  });
  const invalid =
    !parsed.success ||
    (parsed.data.to !== undefined && (parsed.data.to < today || parsed.data.to > addDays(today, 365)));
  const plan = await getMaterialPlan(
    slug,
    invalid
      ? { ...(facilityIds ? { facilityIds } : {}) }
      : {
          ...(parsed.data.to && { to: parsed.data.to }),
          ...(parsed.data.buyDays !== undefined && { buyDays: String(parsed.data.buyDays) }),
          ...(parsed.data.makeDays !== undefined && { makeDays: String(parsed.data.makeDays) }),
          ...(facilityIds && { facilityIds }),
        },
  );

  const access = (id: ModuleId) => boot.modules.find((module) => module.id === id)?.access;
  const writableFacilityIds = new Set(
    activeFacilities.filter((f) => boot.viewerFacilities.all || f.cap === "full").map((f) => f.id),
  );
  const hasWritableFacility = writableFacilityIds.size > 0;
  const canConvert = plan.available && hasModuleLevel(access("demand"), "write") && hasWritableFacility;
  const canBuy =
    canConvert && hasModuleLevel(access("purchasing"), "write") && hasModuleLevel(access("items"), "read");
  const canMake = canConvert && hasModuleLevel(access("production"), "write");
  const conversionOffset = /^\d{1,6}$/.test(search.conversionOffset ?? "")
    ? search.conversionOffset
    : undefined;
  const [suppliers, lines, locations, history] = await Promise.all([
    canBuy
      ? getSuppliers(slug).then(({ suppliers }) =>
          suppliers.filter((supplier) => canOrderFromSupplier(supplier.approvalStatus)),
        )
      : [],
    canMake
      ? getProductionLines(slug).then(({ lines }) =>
          lines.filter((line) => line.active && writableFacilityIds.has(line.facilityId)),
        )
      : [],
    canBuy || canMake
      ? getStockLocations(slug).then(({ locations }) =>
          locations.filter((location) => writableFacilityIds.has(location.facilityId)),
        )
      : [],
    plan.available ? getMaterialConversions(slug, conversionOffset, facilityIds) : null,
  ]);
  const proposals: ProposalChoice[] = plan.available
    ? plan.rows.flatMap(({ item, periods }) =>
        periods.flatMap(({ date, proposal }) => {
          if (!proposal || proposal.action === "review") return [];
          if (proposal.action === "buy" ? !suppliers.length : !canMake) return [];
          const suggested = proposal.action === "make" ? (proposal.releaseOn ?? date) : date;
          return [
            {
              itemId: item.id,
              dueOn: date,
              action: proposal.action,
              title: `${item.name} (${item.code})${proposal.recipe ? ` · ${proposal.recipe.code}` : ""}`,
              amount: formatAmount(stockAmount(proposal.quantity, item)),
              recommendedOn: suggested < today ? today : suggested,
            },
          ];
        }),
      )
    : [];
  const selectable = new Set(proposals.map(({ itemId, dueOn }) => `${itemId}/${dueOn}`));
  const conversionPage = (offset: number) => ({
    pathname: `/${slug}/demand/materials`,
    query: { ...search, conversionOffset: offset ? String(offset) : undefined },
    hash: "conversions",
  });
  const destination = (action: "buy" | "make", id: string) =>
    action === "buy" ? `/${slug}/purchasing/orders/${id}` : `/${slug}/production/batches/${id}`;

  return (
    <>
      <SyncFacilityUrl facility={search.facility} />
      <PageHeader>
        <h1 className="font-medium">Demand</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content flex flex-col gap-5 py-8">
          <DemandNav slug={slug} current="materials" facility={search.facility} />
          <h2 className="text-xl font-semibold">Sales and material planning</h2>
          {!plan.available ? (
            <p className="text-sm text-muted-foreground">
              Enable and grant read access to {plan.missing.map((id) => modules[id].name).join(", ")} to run
              this plan.
            </p>
          ) : (
            <>
              <form className="flex flex-wrap items-end gap-3">
                {search.facility && <input type="hidden" name="facility" value={search.facility} />}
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
                batch output normally count from their due date. Linked drafts and batches count toward their
                original requirement. Check late or undated supply before relying on it. Lead times use
                calendar days. Check component proposals and capacity before committing batches.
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
                <ConversionReview
                  key={plan.snapshot}
                  slug={slug}
                  today={today}
                  snapshot={plan.snapshot}
                  query={{
                    to: plan.to,
                    ...(plan.buyDays !== null && { buyDays: String(plan.buyDays) }),
                    ...(plan.makeDays !== null && { makeDays: String(plan.makeDays) }),
                    ...(facilityIds && { facilityIds }),
                  }}
                  selectedFacilityId={selectedFacilityId}
                  proposals={proposals}
                  suppliers={suppliers.map(({ id, name }) => ({ id, name }))}
                  lines={lines.map(({ id, name, facilityId }) => ({ id, name, facilityId }))}
                  locations={locations.map(({ id, name, facilityId }) => ({ id, name, facilityId }))}
                >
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
                                      {row.supply.some(
                                        (supply) =>
                                          supply.coverageOn &&
                                          (!supply.date ||
                                            supply.date < plan.today ||
                                            supply.date > supply.coverageOn),
                                      ) && (
                                        <p className="text-xs text-destructive">Check linked supply timing</p>
                                      )}
                                      {row.supply.length > 0 && (
                                        <details className="mt-2 text-xs whitespace-normal">
                                          <summary>Incoming supply</summary>
                                          <ul>
                                            {row.supply.map((supply, i) => (
                                              <li key={i}>
                                                {supply.referenceId ? (
                                                  <Link
                                                    className="underline"
                                                    href={destination(
                                                      supply.source === "purchase" ? "buy" : "make",
                                                      supply.referenceId,
                                                    )}
                                                  >
                                                    {supply.reference}
                                                  </Link>
                                                ) : (
                                                  supply.reference
                                                )}
                                                {" · "}
                                                {amount(supply.quantity)} · {supply.date ?? "Undated"}
                                                {supply.draft && " · draft"}
                                                {supply.coverageOn &&
                                                  supply.coverageOn !== supply.date &&
                                                  ` · assigned to ${supply.coverageOn}; check timing`}
                                                {!supply.coverageOn &&
                                                  (!supply.date || supply.date < plan.today) &&
                                                  " · excluded"}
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
                                      <label className="flex items-center gap-2 font-medium">
                                        {selectable.has(`${row.item.id}/${period.date}`) && (
                                          <input
                                            type="checkbox"
                                            name="proposal"
                                            value={`${row.item.id}/${period.date}`}
                                            aria-label={`Select ${row.item.name} due ${period.date}`}
                                          />
                                        )}
                                        {proposal.action === "buy" ? "Buy" : "Make"}{" "}
                                        {amount(proposal.quantity)}
                                      </label>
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
                </ConversionReview>
              )}
              {history && (history.conversions.length > 0 || history.offset > 0) && (
                <section id="conversions" className="space-y-2 text-sm">
                  <h3 className="font-semibold">Conversion history</h3>
                  {history.conversions.map((entry) => (
                    <div key={entry.id} className="rounded-md border p-3">
                      <Link
                        className="font-medium underline"
                        href={destination(entry.selection.action, entry.destinationId)}
                      >
                        {entry.destinationReference}
                      </Link>
                      {" · "}
                      {entry.lineage[0]?.itemCode} · due {entry.selection.dueOn}
                      <details className="mt-1">
                        <summary>Reviewed requirements</summary>
                        {entry.lineage.map((origin) => (
                          <div key={`${origin.itemId}/${origin.dueOn}`} className="mt-2">
                            <p>
                              {origin.itemCode} · {origin.quantity} {origin.unit} · {origin.dueOn}
                            </p>
                            <ul className="list-disc pl-5 text-muted-foreground">
                              {origin.sources.map((source, index) => (
                                <li key={index}>
                                  {sourceLabels[source.source]} {source.reference} · {source.quantity}{" "}
                                  {origin.unit} · {source.date}
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </details>
                    </div>
                  ))}
                  <div className="flex gap-4">
                    {history.offset > 0 && (
                      <Link className="underline" href={conversionPage(Math.max(0, history.offset - 50))}>
                        Newer conversions
                      </Link>
                    )}
                    {history.hasMore && (
                      <Link className="underline" href={conversionPage(history.offset + 50)}>
                        Older conversions
                      </Link>
                    )}
                  </div>
                </section>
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
                        {line.reason === "no_matching_commitment" && " · no matching sales quantity"}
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
