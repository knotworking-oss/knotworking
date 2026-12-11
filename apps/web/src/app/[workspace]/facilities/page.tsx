import { ApiError } from "@knotworking/api-client";
import { supportedTimeZones } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import {
  getFacilities,
  getMemberFacilityAccess,
  getFacilityAssignments,
  getFacilityProduction,
  getFacilityStock,
  getMembers,
} from "@/lib/api";
import { FacilitySettings } from "./facility-settings";

export const metadata: Metadata = { title: "Facilities" };

export default async function FacilitiesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ scope?: string; view?: string; offset?: string; from?: string; to?: string }>;
}) {
  const [{ workspace: slug }, query] = await Promise.all([params, searchParams]);
  const { facilities, canManage, stock, production, primaryFacilityId, facilityNoun } =
    await getFacilities(slug);
  const scope = query.scope ?? (canManage ? "all" : facilities[0]?.id);
  const site = facilities.find(({ id }) => id === scope);
  if (!scope || (!site && !(scope === "all" && canManage))) notFound();

  const view = query.view ?? (stock ? "stock" : "production");
  if (!(
    (view === "stock" && stock) ||
    (view === "production" && production) ||
    (view === "manage" && canManage)
  )) {
    notFound();
  }

  const base = `/${slug}/facilities`;
  const href = (next: { scope?: string; view?: string; offset?: number; from?: string; to?: string }) => {
    const search = new URLSearchParams({ scope, view });
    for (const [key, value] of Object.entries(next)) if (value !== undefined) search.set(key, String(value));
    return `${base}?${search}`;
  };

  const stockReport = view === "stock" ? await getFacilityStock(slug, scope, query.offset) : null;
  const productionResult =
    view === "production"
      ? await getFacilityProduction(slug, scope, { from: query.from, to: query.to, offset: query.offset })
          .then((data) => ({ data, error: null }))
          .catch((error: unknown) => {
            if (error instanceof ApiError && error.status === 400)
              return { data: null, error: error.message };
            throw error;
          })
      : null;
  const plan = productionResult?.data;
  const settings =
    view === "manage"
      ? await Promise.all([
          site ? null : getFacilityAssignments(slug),
          site ? getMembers(slug) : null,
          site ? getMemberFacilityAccess(slug) : null,
        ])
      : null;
  const nextOffset = stockReport?.nextOffset ?? plan?.nextOffset;
  const offset = Number(query.offset ?? 0);

  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Facilities</h1>
      </PageHeader>
      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 p-4 sm:p-6">
          <nav aria-label="Facility" className="flex flex-wrap gap-2">
            {canManage && (
              <Button asChild variant={scope === "all" ? "default" : "outline"}>
                <Link href={href({ scope: "all" })}>
                  {view === "manage" ? "Register & assignments" : "All facilities"}
                </Link>
              </Button>
            )}
            {facilities.map((facility) => (
              <Button asChild key={facility.id} variant={scope === facility.id ? "default" : "outline"}>
                <Link href={href({ scope: facility.id })}>
                  {facility.name} ({facility.code}){facility.status === "archived" ? " · Archived" : ""}
                </Link>
              </Button>
            ))}
          </nav>
          <nav aria-label="Facility view" className="flex flex-wrap gap-3 text-sm">
            {[
              { id: "stock", name: "Stock on hand", visible: stock },
              { id: "production", name: "Production plan", visible: production },
              { id: "manage", name: "Manage facilities", visible: canManage },
            ]
              .filter(({ visible }) => visible)
              .map(({ id, name }) => (
                <Link
                  key={id}
                  href={href({ view: id })}
                  aria-current={view === id ? "page" : undefined}
                  className={
                    view === id
                      ? "font-medium underline underline-offset-4"
                      : "text-muted-foreground hover:underline"
                  }
                >
                  {name}
                </Link>
              ))}
          </nav>
          {settings && (
            <FacilitySettings
              slug={slug}
              facilities={facilities}
              site={site}
              assignments={settings[0]}
              members={settings[1]?.members ?? []}
              access={settings[2]?.members ?? []}
              primaryFacilityId={primaryFacilityId}
              facilityNoun={facilityNoun}
              timeZones={supportedTimeZones()}
            />
          )}
          {stockReport && (
            <>
              <p className="text-sm text-muted-foreground">
                On-hand balances include all lot statuses at assigned locations.
              </p>
              <ReportTable
                columns={["Facility", "Item", "On hand"]}
                rows={stockReport.rows.map((row) => ({
                  key: `${row.facility.id}/${row.itemId}`,
                  values: [
                    row.facility.name,
                    `${row.itemCode} · ${row.itemName}`,
                    `${row.onHand} ${row.unit}`,
                  ],
                }))}
                empty="No stock balances at assigned locations."
              />
            </>
          )}
          {productionResult && (
            <>
              <form action={base} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="scope" value={scope} />
                <input type="hidden" name="view" value="production" />
                <label className="grid gap-1 text-sm">
                  From <Input type="date" name="from" defaultValue={plan?.from ?? query.from} required />
                </label>
                <label className="grid gap-1 text-sm">
                  Through <Input type="date" name="to" defaultValue={plan?.to ?? query.to} required />
                </label>
                <Button>Apply dates</Button>
              </form>
            </>
          )}
          {productionResult?.error && (
            <p role="alert" className="text-sm text-destructive">
              {productionResult.error}
            </p>
          )}
          {plan && (
            <>
              <p className="text-sm text-muted-foreground">
                Open batches at each facility: a batch is made at its line&apos;s facility, or (on no line)
                where its output goes.
              </p>
              <ReportTable
                columns={["Date", "Facility", "Line", "Batch", "Item", "Planned output", "Status"]}
                rows={plan.rows.map((row) => ({
                  key: row.id,
                  values: [
                    row.plannedOn,
                    row.facility.name,
                    row.lineName ?? "No line",
                    row.code,
                    `${row.itemCode} · ${row.itemName}`,
                    `${row.plannedQuantity} ${row.unit}`,
                    row.status === "in_progress" ? "In progress" : "Planned",
                  ],
                }))}
                empty="No matching batches in the selected dates."
              />
            </>
          )}
          {(stockReport || plan) && (offset > 0 || nextOffset != null) && (
            <nav aria-label="Report pages" className="flex gap-3">
              {offset > 0 && (
                <Button asChild variant="outline">
                  <Link
                    href={href({
                      offset: Math.max(0, offset - 50),
                      from: plan?.from,
                      to: plan?.to,
                    })}
                  >
                    Previous page
                  </Link>
                </Button>
              )}
              {nextOffset != null && (
                <Button asChild variant="outline">
                  <Link
                    href={href({
                      offset: nextOffset,
                      from: plan?.from,
                      to: plan?.to,
                    })}
                  >
                    Next page
                  </Link>
                </Button>
              )}
            </nav>
          )}
        </div>
      </main>
    </>
  );
}

function ReportTable({
  columns,
  rows,
  empty,
}: {
  columns: string[];
  rows: { key: string; values: string[] }[];
  empty: string;
}) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-sm whitespace-nowrap">
        <thead className="bg-muted/50 text-left">
          <tr>
            {columns.map((column) => (
              <th scope="col" key={column} className="px-3 py-2 font-medium">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map(({ key, values }) => (
            <tr key={key}>
              {values.map((value, index) => (
                <td key={columns[index]} className="px-3 py-2">
                  {value}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
