import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import { BookingStatusBadge } from "@/components/bookings";
import { PageHeader } from "@/components/page-header";
import { getBooking, getBookingResources, getWorkspaceTimeZone } from "@/lib/api";
import { formatBookingTime } from "@/lib/bookings";
import { formatDateTime } from "@/lib/format";
import { BookingActions } from "../booking-controls";

export const metadata: Metadata = { title: "Booking" };

/** One booking: when, what, who, its status and decision, and what the viewer can do with it. */
export default async function BookingPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const [booking, timeZone, { resources }] = await Promise.all([
    getBooking(slug, id),
    getWorkspaceTimeZone(slug),
    getBookingResources(slug, { status: "all", limit: "500" }),
  ]);
  const facts: [string, ReactNode][] = [
    ["When", formatBookingTime(booking.startsAt, booking.endsAt, timeZone)],
    [
      "Resource",
      <Link key="r" className="underline" href={`/${slug}/bookings/resources/${booking.resourceId}`}>
        {booking.resourceName}
      </Link>,
    ],
    ["Booked for", booking.bookedByName ?? "—"],
  ];
  if (booking.createdBy && booking.createdBy !== booking.bookedBy)
    facts.push(["Booked by", booking.createdByName ?? "—"]);
  if (booking.attendees.length)
    facts.push(["Attendees", booking.attendees.map((a) => a.name ?? "Former member").join(", ")]);
  if (booking.meeting)
    facts.push([
      "Meeting",
      <Link key="m" className="underline" href={`/${slug}/calendar`}>
        {booking.meeting.title}
      </Link>,
    ]);
  if (booking.decidedAt)
    facts.push([
      booking.status === "rejected" ? "Rejected" : "Approved",
      `${booking.decidedByName ?? "Someone"}, ${formatDateTime(booking.decidedAt, timeZone)}${booking.decisionNote ? `: ${booking.decisionNote}` : ""}`,
    ]);
  if (booking.cancelledAt)
    facts.push([
      "Cancelled",
      `${booking.cancelledByName ?? "Someone"}, ${formatDateTime(booking.cancelledAt, timeZone)}${booking.cancelReason ? `: ${booking.cancelReason}` : ""}`,
    ]);

  return (
    <>
      <PageHeader
        actions={
          <BookingActions
            slug={slug}
            booking={{
              id: booking.id,
              resourceId: booking.resourceId,
              title: booking.title,
              startsAt: booking.startsAt,
              endsAt: booking.endsAt,
              attendeeIds: booking.attendeeIds,
              notes: booking.notes,
              meetingId: booking.meetingId,
              revision: booking.revision,
            }}
            status={booking.status}
            bookedBy={booking.bookedBy}
            createdBy={booking.createdBy}
            resources={resources}
          />
        }
      >
        <Link href={`/${slug}/bookings/mine`} className="text-muted-foreground hover:underline">
          Bookings
        </Link>
        <span className="text-muted-foreground">/</span>
        <h1 className="font-medium">{booking.title}</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-6 py-4 md:py-6">
          <BookingStatusBadge status={booking.status} />
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[10rem_1fr]">
            {facts.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {booking.notes && <p className="text-sm whitespace-pre-wrap">{booking.notes}</p>}
        </div>
      </div>
    </>
  );
}
