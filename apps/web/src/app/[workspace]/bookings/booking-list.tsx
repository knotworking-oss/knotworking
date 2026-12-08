import type { BookingStatus } from "@knotworking/core";
import Link from "next/link";
import { BookingStatusBadge } from "@/components/bookings";
import { formatBookingTime } from "@/lib/bookings";

interface Row {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  status: BookingStatus;
  resourceName: string;
  bookedByName: string | null;
}

/** A list of bookings linking to each one: when, what, where and for whom. */
export function BookingList({
  slug,
  bookings,
  timeZone,
  empty,
  showBooker = true,
}: {
  slug: string;
  bookings: readonly Row[];
  timeZone: string;
  empty: string;
  showBooker?: boolean;
}) {
  if (!bookings.length)
    return (
      <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">{empty}</p>
    );
  return (
    <ul className="divide-y rounded-lg border">
      {bookings.map((b) => (
        <li key={b.id}>
          <Link
            href={`/${slug}/bookings/${b.id}`}
            className="flex flex-wrap items-center justify-between gap-3 p-3 text-sm hover:bg-muted/60"
          >
            <span className="min-w-0">
              <span className="block font-medium break-words">{b.title}</span>
              <span className="text-muted-foreground">
                {[
                  formatBookingTime(b.startsAt, b.endsAt, timeZone),
                  b.resourceName,
                  showBooker ? b.bookedByName : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
            <BookingStatusBadge status={b.status} />
          </Link>
        </li>
      ))}
    </ul>
  );
}
