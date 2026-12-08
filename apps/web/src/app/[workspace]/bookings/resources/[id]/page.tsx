import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { ResourceKindBadge } from "@/components/bookings";
import { PageHeader } from "@/components/page-header";
import { RecordAttachments } from "@/components/record-attachments";
import { canReadModule, getAssets, getBookingResource, getBookings, getWorkspaceTimeZone } from "@/lib/api";
import { resourceRules } from "@/lib/bookings";
import { BookingList } from "../../booking-list";
import { NewBookingButton, ResourceActions } from "../../booking-controls";

export const metadata: Metadata = { title: "Resource" };

/** One bookable resource: what it is, its rules, its upcoming bookings and its files. */
export default async function ResourcePage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const now = new Date().toISOString();
  const readsAssets = await canReadModule(slug, "assets");
  const [resource, upcoming, timeZone, assets] = await Promise.all([
    getBookingResource(slug, id),
    getBookings(slug, { resourceId: id, from: now, status: "active", limit: "100" }),
    getWorkspaceTimeZone(slug),
    readsAssets
      ? getAssets(slug, { status: "active", limit: "500" }).then((r) =>
          r.assets.filter((a) => a.kind !== "area"),
        )
      : Promise.resolve([]),
  ]);
  const rules = resourceRules(resource);
  const facts: [string, ReactNode][] = [
    ["Capacity", resource.capacity ? `${resource.capacity} people` : "—"],
    ["Location", resource.location ?? "—"],
    ["Rules", rules.length ? rules.join(" · ") : "None"],
  ];
  if (resource.asset)
    facts.push([
      "Asset",
      <Link key="asset" className="underline" href={`/${slug}/assets/${resource.asset.id}`}>
        {resource.asset.name}
        {resource.asset.code ? ` (${resource.asset.code})` : ""}
      </Link>,
    ]);

  return (
    <>
      <PageHeader
        actions={
          <>
            <ResourceActions
              slug={slug}
              resource={resource}
              assets={assets.map((a) => ({ id: a.id, name: a.name, code: a.code }))}
            />
            <NewBookingButton slug={slug} resources={[resource]} resourceId={resource.id} />
          </>
        }
      >
        <Link href={`/${slug}/bookings/resources`} className="text-muted-foreground hover:underline">
          Resources
        </Link>
        <span className="text-muted-foreground">/</span>
        <h1 className="font-medium">{resource.name}</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          <div className="flex flex-wrap items-center gap-2">
            <ResourceKindBadge kind={resource.kind} archived={resource.status === "archived"} />
            <Link className="text-sm underline" href={`/${slug}/bookings?kind=${resource.kind}`}>
              See the timeline
            </Link>
          </div>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
            {facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {resource.description && <p className="text-sm whitespace-pre-wrap">{resource.description}</p>}
          <section className="space-y-2">
            <h2 className="text-sm font-medium">Coming up</h2>
            <BookingList
              slug={slug}
              timeZone={timeZone}
              bookings={upcoming.bookings}
              empty="Nothing booked yet."
            />
          </section>
          <RecordAttachments entityType="booking_resource" entityId={resource.id} />
        </div>
      </div>
    </>
  );
}
