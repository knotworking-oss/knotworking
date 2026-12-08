"use client";

import { BookingTimeline, type BookableResource, type TimelineBooking } from "@/components/bookings";
import { useWorkspace } from "@/lib/workspace-store";
import { useBookingPeople } from "./booking-controls";

/** The timeline with the viewer's access, members and meetings from the workspace snapshot. */
export function TimelineView({
  slug,
  view,
  date,
  timeZone,
  resources,
  bookings,
}: {
  slug: string;
  view: "day" | "week";
  date: string;
  timeZone: string;
  resources: readonly BookableResource[];
  bookings: readonly TimelineBooking[];
}) {
  const { can, viewer } = useWorkspace();
  const { members, meetings } = useBookingPeople();
  return (
    <BookingTimeline
      slug={slug}
      view={view}
      date={date}
      timeZone={timeZone}
      resources={resources}
      bookings={bookings}
      members={members}
      meetings={meetings}
      viewerId={viewer.id}
      canBook={can("bookings", "write")}
      canBookForOthers={can("bookings", "manage")}
    />
  );
}
