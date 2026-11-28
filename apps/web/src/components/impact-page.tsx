import { despatchImpactQuerySchema, despatchLotParamSchema } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DistributionImpact } from "@/components/distribution-impact";
import { PageHeader } from "@/components/page-header";
import {
  canReadModule,
  findImpactLots,
  getDespatchImpact,
  getRecallImpact,
  getWorkspaceTimeZone,
  requireModule,
} from "@/lib/api";
import { QualityNav } from "@/components/quality-nav";

import { ImpactExportButton } from "./impact-export-button";

export async function ImpactPage({
  params,
  searchParams,
  quality = false,
}: {
  params: Promise<{ workspace: string }>;
  quality?: boolean;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ workspace: slug }, search] = await Promise.all([params, searchParams]);
  const title = quality ? "Recall impact" : "Distribution impact";
  const pathname = `/${slug}/${quality ? "quality/recall-impact" : "despatch/impact"}`;
  if (quality) {
    const modules = [
      { id: "stock", label: "Stock" },
      { id: "production", label: "Production" },
      { id: "despatch", label: "Despatch" },
    ] as const;
    const access = await Promise.all(modules.map(({ id }) => canReadModule(slug, id)));
    const missing = modules.filter((_, i) => !access[i]).map(({ label }) => label);
    if (missing.length) {
      return (
        <>
          <PageHeader>
            <h1 className="font-medium">{title}</h1>
          </PageHeader>
          <div className="workspace-content flex flex-col gap-4 py-6">
            <QualityNav slug={slug} />
            <p role="status" className="rounded-md border p-4 text-sm">
              Recall impact is unavailable. Read access is required for {missing.join(", ")}.
            </p>
          </div>
        </>
      );
    }
  } else {
    await requireModule(slug, "production");
  }
  const query = despatchImpactQuerySchema.safeParse({ depth: search.depth, offset: search.offset });
  if (!query.success) notFound();
  const q = typeof search.q === "string" ? search.q.trim().slice(0, 200) : "";
  if (!search.lot) {
    const choices = q ? await findImpactLots(slug, q) : null;
    return (
      <>
        <PageHeader>
          <h1 className="font-medium">{title}</h1>
        </PageHeader>
        <div className="workspace-content flex flex-1 flex-col gap-4 overflow-y-auto py-6">
          {quality && <QualityNav slug={slug} />}
          {quality && (
            <p className="text-sm text-muted-foreground">
              Choose the ingredient lot to trace affected outputs, stock locations and customer deliveries.
            </p>
          )}
          <form method="get" className="flex gap-2">
            <Input
              name="q"
              aria-label="Find a lot by code"
              defaultValue={q}
              required
              maxLength={200}
              placeholder="Lot code"
            />
            <Button>Find lots</Button>
          </form>
          {choices && (
            <>
              <p className="text-sm text-muted-foreground">
                {choices.total} matching lots
                {choices.total > choices.lots.length
                  ? `; showing the first ${choices.lots.length}. Refine the code to find more.`
                  : "."}
              </p>
              <ul className="divide-y rounded-md border">
                {choices.lots.map((l) => (
                  <li key={l.id} className="p-3">
                    <Link prefetch={false} className="text-sm underline" href={`${pathname}?lot=${l.id}`}>
                      {l.lotCode} · {l.item.code} · {l.item.name}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      </>
    );
  }
  const parsed = despatchLotParamSchema.safeParse({ lotId: search.lot });
  if (!parsed.success) notFound();
  const lotId = parsed.data.lotId;
  const [report, timeZone] = await Promise.all([
    (quality ? getRecallImpact : getDespatchImpact)(slug, lotId, {
      depth: String(query.data.depth),
      offset: String(query.data.offset),
    }),
    getWorkspaceTimeZone(slug),
  ]);
  return (
    <>
      <PageHeader>
        <Link href={`/${slug}/${quality ? "quality" : "despatch"}`} className="text-muted-foreground">
          {quality ? "Quality" : "Despatch"}
        </Link>
        <span>/</span>
        <h1 className="font-medium">{title}</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content flex flex-col gap-6 py-6">
          {quality && <QualityNav slug={slug} />}
          <div className="flex flex-wrap items-end justify-between gap-3">
            <form method="get" className="flex flex-wrap items-end gap-3">
              <input type="hidden" name="lot" value={lotId} />
              <label className="space-y-1 text-sm">
                Maximum trace stages
                <Input
                  type="number"
                  min={1}
                  max={20}
                  name="depth"
                  defaultValue={query.data.depth}
                  required
                  className="w-40"
                />
              </label>
              <Button variant="outline">Refresh trace</Button>
              <Link href={pathname} className="py-2 text-sm underline">
                Choose another lot
              </Link>
            </form>
            <ImpactExportButton slug={slug} lotId={lotId} depth={query.data.depth} />
          </div>
          <DistributionImpact slug={slug} report={report} timeZone={timeZone} pathname={pathname} />
        </div>
      </div>
    </>
  );
}
