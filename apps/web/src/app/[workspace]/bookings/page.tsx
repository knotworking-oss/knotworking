import {
  addDays,
  bookingResourceKindLabels,
  bookingResourceKinds,
  todayInZone,
  zonedInstant,
  type BookingResourceKind,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { ChevronLeft, ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { getBookingTimeline, getWorkspaceTimeZone } from "@/lib/api";
import { NewBookingButton } from "./booking-controls";
import { TimelineView } from "./timeline-view";

export const metadata: Metadata = { title: "Bookings" };

const isDate = (v: string | undefined): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
/** The Monday on or before a date. */
const monday = (date: string) => {
  const [y, m, d] = date.split("-").map(Number);
  const weekday = (new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() + 6) % 7;
  return addDays(date, -weekday);
};

/** The timeline: one day or week of a resource type, to see what's free and book by dragging. */
export default async function BookingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ view?: string; date?: string; kind?: string }>;
}) {
  const [{ workspace: slug }, raw] = await Promise.all([params, searchParams]);
  const timeZone = await getWorkspaceTimeZone(slug);
  const view = raw.view === "week" ? "week" : "day";
  const picked = isDate(raw.date) ? raw.date : todayInZone(timeZone);
  const date = view === "week" ? monday(picked) : picked;
  const kind = bookingResourceKinds.includes(raw.kind as BookingResourceKind)
    ? (raw.kind as BookingResourceKind)
    : undefined;
  const days = view === "week" ? 7 : 1;
  const timeline = await getBookingTimeline(slug, {
    from: zonedInstant(date, "00:00", timeZone).toISOString(),
    to: zonedInstant(addDays(date, days), "00:00", timeZone).toISOString(),
    ...(kind ? { kind } : {}),
  });
  const href = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams();
    const merged = { view: view === "day" ? undefined : view, date, kind, ...patch };
    for (const [key, value] of Object.entries(merged)) if (value) next.set(key, value);
    const qs = next.toString();
    return qs ? `/${slug}/bookings?${qs}` : `/${slug}/bookings`;
  };
  const heading = new Intl.DateTimeFormat("en-GB", {
    weekday: view === "day" ? "long" : undefined,
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));

  return (
    <>
      <PageHeader actions={<NewBookingButton slug={slug} resources={timeline.resources} />}>
        <h1 className="font-medium">Bookings</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="icon" variant="outline" asChild>
              <Link href={href({ date: addDays(date, -days) })} aria-label={`Previous ${view}`}>
                <ChevronLeft />
              </Link>
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link href={href({ date: undefined })}>Today</Link>
            </Button>
            <Button size="icon" variant="outline" asChild>
              <Link href={href({ date: addDays(date, days) })} aria-label={`Next ${view}`}>
                <ChevronRight />
              </Link>
            </Button>
            <h2 className="mr-auto text-sm font-medium">
              {view === "week" ? `Week of ${heading}` : heading}
            </h2>
            <nav aria-label="Day or week" className="flex gap-1">
              {(["day", "week"] as const).map((v) => (
                <Button key={v} size="sm" variant={view === v ? "secondary" : "ghost"} asChild>
                  <Link
                    href={href({ view: v === "day" ? undefined : v })}
                    aria-current={view === v ? "page" : undefined}
                  >
                    {v === "day" ? "Day" : "Week"}
                  </Link>
                </Button>
              ))}
            </nav>
          </div>
          <nav aria-label="Filter by type" className="flex flex-wrap gap-1.5">
            <Button size="sm" variant={kind ? "ghost" : "secondary"} asChild>
              <Link href={href({ kind: undefined })}>Everything</Link>
            </Button>
            {bookingResourceKinds.map((k) => (
              <Button key={k} size="sm" variant={kind === k ? "secondary" : "ghost"} asChild>
                <Link href={href({ kind: k })} aria-current={kind === k ? "page" : undefined}>
                  {bookingResourceKindLabels[k]}
                </Link>
              </Button>
            ))}
          </nav>
          <TimelineView
            slug={slug}
            view={view}
            date={date}
            timeZone={timeZone}
            resources={timeline.resources}
            bookings={timeline.bookings}
          />
          <p className="text-xs text-muted-foreground">
            Drag across free time in a row to book it, or click a booking to open it. Times are in {timeZone}.
            Dashed bookings are waiting for approval.
          </p>
        </div>
      </div>
    </>
  );
}
