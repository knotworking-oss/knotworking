import { hasModuleLevel } from "@knotworking/core";
import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { getBookingResources, getBookings, getBootstrap, getWorkspaceTimeZone } from "@/lib/api";
import { BookingList } from "../booking-list";
import { NewBookingButton } from "../booking-controls";

export const metadata: Metadata = { title: "My bookings" };

/** The viewer's bookings (booked by or for them, or attending), and for managers what awaits approval. */
export default async function MyBookingsPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const now = new Date().toISOString();
  const [timeZone, boot, upcoming, past, { resources }] = await Promise.all([
    getWorkspaceTimeZone(slug),
    getBootstrap(slug),
    getBookings(slug, { mine: "true", from: now, limit: "200" }),
    getBookings(slug, { mine: "true", to: now, order: "desc", limit: "20" }),
    getBookingResources(slug),
  ]);
  const manager = hasModuleLevel(boot.modules.find((m) => m.id === "bookings")?.access, "manage");
  const awaiting = manager
    ? await getBookings(slug, { awaitingDecision: "true", from: now, limit: "200" })
    : { bookings: [] };

  return (
    <>
      <PageHeader actions={<NewBookingButton slug={slug} resources={resources} />}>
        <h1 className="font-medium">My bookings</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          {manager && (
            <section className="space-y-2">
              <h2 className="text-sm font-medium">Waiting for your approval</h2>
              <BookingList
                slug={slug}
                timeZone={timeZone}
                bookings={awaiting.bookings}
                empty="Nothing is waiting for approval."
              />
            </section>
          )}
          <section className="space-y-2">
            <h2 className="text-sm font-medium">Coming up</h2>
            <BookingList
              slug={slug}
              timeZone={timeZone}
              bookings={upcoming.bookings}
              empty="You have no bookings coming up."
            />
          </section>
          <section className="space-y-2">
            <h2 className="text-sm font-medium">Recent</h2>
            <BookingList slug={slug} timeZone={timeZone} bookings={past.bookings} empty="No past bookings." />
          </section>
        </div>
      </div>
    </>
  );
}
