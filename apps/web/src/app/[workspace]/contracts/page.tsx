import { contractListSchema, contractStatusLabels, contractTypeLabels, formatMoney } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { canReadModule, getBootstrap, getContracts, getSuppliers } from "@/lib/api";
import { formatLongDate } from "@/lib/format";
import { ContractStatusBadge } from "@/components/contract-status";
import { ContractEditor } from "./contract-controls";
import { partyLabel } from "./contract-format";

export const metadata: Metadata = { title: "Contracts" };

const statuses = [
  "current",
  "active",
  "expiring",
  "expired",
  "draft",
  "terminated",
  "renewed",
  "all",
] as const;
const selectClass = "border-input bg-background h-9 rounded-md border px-2 text-sm";

export default async function ContractsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const [{ workspace: slug }, raw] = await Promise.all([params, searchParams]);
  const clean = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = contractListSchema.safeParse(clean);
  const query = parsed.success ? parsed.data : contractListSchema.parse({});
  const [boot, canItems] = await Promise.all([getBootstrap(slug), canReadModule(slug, "items")]);
  const [{ contracts, nextOffset }, suppliers] = await Promise.all([
    getContracts(slug, {
      status: query.status,
      ...(query.q ? { q: query.q } : {}),
      ...(query.ownerId ? { ownerId: query.ownerId } : {}),
      ...(query.type ? { type: query.type } : {}),
      ...(query.expiringWithinDays !== undefined
        ? { expiringWithinDays: String(query.expiringWithinDays) }
        : {}),
      offset: String(query.offset),
    }),
    canItems ? getSuppliers(slug).then((r) => r.suppliers) : null,
  ]);
  const name = (userId: string | null) => boot.users.find((u) => u.id === userId)?.name ?? "No owner";
  const base = `/${slug}/contracts`;
  const next = new URLSearchParams({
    ...(clean as Record<string, string>),
    offset: String(nextOffset ?? 0),
  });
  return (
    <>
      <PageHeader
        actions={
          <ContractEditor
            suppliers={suppliers?.map((s) => ({ id: s.id, name: s.name, code: s.code })) ?? null}
          />
        }
      >
        <h1 className="font-medium">Contracts</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <form className="flex flex-wrap items-end gap-2" action={base}>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Status</span>
              <select name="status" defaultValue={query.status} className={selectClass}>
                {statuses.map((s) => (
                  <option key={s} value={s}>
                    {s === "current" ? "Current" : s === "all" ? "All" : contractStatusLabels[s]}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Party or title</span>
              <Input name="q" defaultValue={query.q ?? ""} placeholder="Search" className="w-48" />
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Owner</span>
              <select name="ownerId" defaultValue={query.ownerId ?? ""} className={selectClass}>
                <option value="">Anyone</option>
                {boot.users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Ending within (days)</span>
              <Input
                name="expiringWithinDays"
                type="number"
                min="0"
                max="3650"
                defaultValue={query.expiringWithinDays ?? ""}
                className="w-32"
              />
            </label>
            <Button type="submit" size="sm" variant="secondary">
              Filter
            </Button>
            <Button asChild size="sm" variant="ghost">
              <Link href={base}>Clear</Link>
            </Button>
          </form>
          {contracts.length ? (
            <ul className="divide-y rounded-lg border">
              {contracts.map((c) => (
                <li key={c.id}>
                  <Link
                    href={`${base}/${c.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm hover:bg-muted/60"
                  >
                    <span className="min-w-0">
                      <span className="block font-medium break-words">{c.title}</span>
                      <span className="text-muted-foreground">
                        {c.reference} · {contractTypeLabels[c.type]} · {partyLabel(c)} · {name(c.ownerId)}
                      </span>
                    </span>
                    <span className="flex flex-wrap items-center gap-3 text-muted-foreground">
                      {c.noticeDeadline && c.recordStatus === "active" && (
                        <span>Notice by {formatLongDate(c.noticeDeadline)}</span>
                      )}
                      <span>{c.endDate ? `Ends ${formatLongDate(c.endDate)}` : "Open-ended"}</span>
                      {c.value !== null && (
                        <span className="text-foreground tabular-nums">
                          {formatMoney(c.value, c.currency)}
                        </span>
                      )}
                      <ContractStatusBadge status={c.status} />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              No contracts match. Add one with New contract.
            </p>
          )}
          {nextOffset !== null && (
            <Button asChild size="sm" variant="outline">
              <Link href={`${base}?${next}`}>More contracts</Link>
            </Button>
          )}
        </div>
      </div>
    </>
  );
}
