import {
  bookingResourceKindLabels,
  bookingResourceKinds,
  bookingResourceListQuerySchema,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import type { Metadata } from "next";
import Link from "next/link";
import { ResourceKindBadge } from "@/components/bookings";
import { canReadModule, getAssets, getBookingResources } from "@/lib/api";
import { resourceRules } from "@/lib/bookings";
import { PageHeader } from "@/components/page-header";
import { NewResourceButton } from "../booking-controls";

export const metadata: Metadata = { title: "Bookable resources" };

/** Rooms, equipment and vehicles people can book, with their rules. */
export default async function ResourcesPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const [{ workspace: slug }, raw] = await Promise.all([params, searchParams]);
  const parsed = bookingResourceListQuerySchema.safeParse(raw);
  const query = parsed.success ? parsed.data : bookingResourceListQuerySchema.parse({});
  const [page, assets] = await Promise.all([
    getBookingResources(slug, {
      ...(query.q ? { q: query.q } : {}),
      ...(query.kind ? { kind: query.kind } : {}),
      status: query.status,
      limit: "500",
    }),
    (await canReadModule(slug, "assets"))
      ? getAssets(slug, { status: "active", limit: "500" }).then((r) =>
          r.assets.filter((a) => a.kind !== "area"),
        )
      : Promise.resolve([]),
  ]);
  const base = `/${slug}/bookings/resources`;
  const href = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams();
    const merged = {
      q: query.q,
      kind: query.kind,
      status: query.status === "active" ? undefined : query.status,
      ...patch,
    };
    for (const [key, value] of Object.entries(merged)) if (value) next.set(key, value);
    const qs = next.toString();
    return qs ? `${base}?${qs}` : base;
  };

  return (
    <>
      <PageHeader
        actions={
          <NewResourceButton
            slug={slug}
            assets={assets.map((a) => ({ id: a.id, name: a.name, code: a.code }))}
          />
        }
      >
        <h1 className="font-medium">Bookable resources</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <form action={base} className="flex flex-wrap items-end gap-2" role="search">
            <input
              name="q"
              defaultValue={query.q ?? ""}
              placeholder="Search name, location or description"
              aria-label="Search resources"
              className="h-8 min-w-60 flex-1 rounded-md border bg-transparent px-2 text-sm"
            />
            {query.kind && <input type="hidden" name="kind" value={query.kind} />}
            {query.status !== "active" && <input type="hidden" name="status" value={query.status} />}
            <Button size="sm" type="submit" variant="outline">
              Search
            </Button>
          </form>
          <nav aria-label="Filter by type" className="flex flex-wrap gap-1.5">
            <Button size="sm" variant={query.kind ? "ghost" : "secondary"} asChild>
              <Link href={href({ kind: undefined })}>All types</Link>
            </Button>
            {bookingResourceKinds.map((kind) => (
              <Button key={kind} size="sm" variant={query.kind === kind ? "secondary" : "ghost"} asChild>
                <Link href={href({ kind })} aria-current={query.kind === kind ? "page" : undefined}>
                  {bookingResourceKindLabels[kind]}
                </Link>
              </Button>
            ))}
            <span className="mx-1 w-px self-stretch bg-border" />
            {(["active", "archived", "all"] as const).map((status) => (
              <Button
                key={status}
                size="sm"
                variant={query.status === status ? "secondary" : "ghost"}
                asChild
              >
                <Link href={href({ status: status === "active" ? undefined : status })}>
                  {status === "active" ? "Active" : status === "archived" ? "Archived" : "All"}
                </Link>
              </Button>
            ))}
          </nav>
          {page.resources.length ? (
            <ul className="divide-y rounded-lg border">
              {page.resources.map((r) => (
                <li key={r.id}>
                  <Link
                    href={`${base}/${r.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm hover:bg-muted/60"
                  >
                    <span className="min-w-0">
                      <span className="block font-medium break-words">{r.name}</span>
                      <span className="text-muted-foreground">
                        {[
                          r.capacity ? `${r.capacity} people` : null,
                          r.location,
                          r.asset ? `Asset ${r.asset.code ?? r.asset.name}` : null,
                          ...resourceRules(r),
                        ]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </span>
                    </span>
                    <ResourceKindBadge kind={r.kind} archived={r.status === "archived"} />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              No resources match.
            </p>
          )}
        </div>
      </div>
    </>
  );
}
