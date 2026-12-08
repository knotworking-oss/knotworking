"use client";

import { bookingHoldsSlot, type BookingStatus } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Archive, ArchiveRestore, Check, PencilLine, Plus, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
  BookingDialog,
  ResourceDialog,
  type BookableResource,
  type EditableBooking,
} from "@/components/bookings";
import { HaccpDialog } from "@/components/haccp-forms";
import { Field, FieldLabel } from "@knotworking/ui/components/field";
import { Textarea } from "@knotworking/ui/components/textarea";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspaceTimeZone } from "@/lib/workspace-time";
import { useWorkspace } from "@/lib/workspace-store";

const bookingsApi = () => browserApi().v1.workspaces[":slug"].bookings;

/** Members to book for or invite, and upcoming meetings to link (while Calendar is readable). */
export function useBookingPeople() {
  const { idx, can } = useWorkspace();
  const users = idx.boot.users;
  const allMeetings = idx.boot.meetings;
  const calendar = can("calendar");
  return useMemo(() => {
    const now = Date.now();
    return {
      members: users.map((u) => ({ id: u.id, name: u.name })),
      meetings: calendar
        ? allMeetings
            .filter((m) => m.status !== "cancelled" && Date.parse(String(m.endsAt)) > now)
            .map((m) => ({ id: m.id, title: m.title, startsAt: String(m.startsAt) }))
        : [],
    };
  }, [users, allMeetings, calendar]);
}

/** "Book" in a page header (write access). */
export function NewBookingButton({
  slug,
  resources,
  resourceId,
}: {
  slug: string;
  resources: readonly BookableResource[];
  resourceId?: string;
}) {
  const { can, viewer } = useWorkspace();
  const timeZone = useWorkspaceTimeZone();
  const { members, meetings } = useBookingPeople();
  const [open, setOpen] = useState(false);
  const bookable = resources.filter((r) => r.status === "active");
  if (!can("bookings", "write") || !bookable.length) return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus /> Book
      </Button>
      {open && (
        <BookingDialog
          slug={slug}
          timeZone={timeZone}
          resources={bookable}
          members={members}
          meetings={meetings}
          defaults={{ resourceId }}
          viewerId={viewer.id}
          canBookForOthers={can("bookings", "manage")}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** "Add resource" on the resource list (manage). */
export function NewResourceButton({
  slug,
  assets,
}: {
  slug: string;
  assets: readonly { id: string; name: string; code: string | null }[];
}) {
  const { can } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (!can("bookings", "manage")) return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus /> Add resource
      </Button>
      {open && <ResourceDialog slug={slug} assets={assets} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Edit, archive and restore a resource (manage). */
export function ResourceActions({
  slug,
  resource,
  assets,
}: {
  slug: string;
  resource: BookableResource;
  assets: readonly { id: string; name: string; code: string | null }[];
}) {
  const { can } = useWorkspace();
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);
  if (!can("bookings", "manage")) return null;
  async function setStatus(action: "archive" | "restore") {
    setPending(true);
    try {
      const api = bookingsApi().resources[":id"];
      await unwrap(
        (action === "archive" ? api.archive : api.restore).$post({ param: { slug, id: resource.id } }),
      );
      toast.success(action === "archive" ? `${resource.name} archived` : `${resource.name} restored`);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      {resource.status === "active" && (
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          <PencilLine /> Edit
        </Button>
      )}
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() => void setStatus(resource.status === "active" ? "archive" : "restore")}
      >
        {resource.status === "active" ? <Archive /> : <ArchiveRestore />}
        {resource.status === "active" ? "Archive" : "Restore"}
      </Button>
      {editing && (
        <ResourceDialog slug={slug} resource={resource} assets={assets} onClose={() => setEditing(false)} />
      )}
    </>
  );
}

/**
 * What the viewer can do with one booking: change and cancel it (the booker or a manager), and
 * approve or reject it while it waits (a manager).
 */
export function BookingActions({
  slug,
  booking,
  status,
  bookedBy,
  createdBy,
  resources,
}: {
  slug: string;
  booking: EditableBooking;
  status: BookingStatus;
  bookedBy: string | null;
  createdBy: string | null;
  resources: readonly BookableResource[];
}) {
  const { can, viewer } = useWorkspace();
  const timeZone = useWorkspaceTimeZone();
  const { members, meetings } = useBookingPeople();
  const [dialog, setDialog] = useState<null | "edit" | "cancel" | "approve" | "reject">(null);
  const [note, setNote] = useState("");
  const manager = can("bookings", "manage");
  const own = bookedBy === viewer.id || createdBy === viewer.id;
  if (!bookingHoldsSlot(status) || !can("bookings", "write")) return null;
  const api = bookingsApi()[":id"];
  const param = { slug, id: booking.id };
  const decide = dialog === "approve" || dialog === "reject";
  return (
    <>
      {(own || manager) && (
        <>
          <Button size="sm" variant="outline" onClick={() => setDialog("edit")}>
            <PencilLine /> Change
          </Button>
          <Button size="sm" variant="outline" onClick={() => setDialog("cancel")}>
            <X /> Cancel booking
          </Button>
        </>
      )}
      {manager && status === "pending" && (
        <>
          <Button size="sm" variant="outline" onClick={() => setDialog("reject")}>
            Reject
          </Button>
          <Button size="sm" onClick={() => setDialog("approve")}>
            <Check /> Approve
          </Button>
        </>
      )}
      {dialog === "edit" && (
        <BookingDialog
          slug={slug}
          timeZone={timeZone}
          resources={resources.filter((r) => r.status === "active" || r.id === booking.resourceId)}
          members={members}
          meetings={meetings}
          booking={booking}
          viewerId={viewer.id}
          onClose={() => setDialog(null)}
        />
      )}
      {(dialog === "cancel" || decide) && (
        <HaccpDialog
          title={
            dialog === "cancel"
              ? `Cancel "${booking.title}"?`
              : dialog === "approve"
                ? `Approve "${booking.title}"?`
                : `Reject "${booking.title}"?`
          }
          description={
            dialog === "cancel"
              ? "The time is freed for others. The booker and attendees are told when someone else cancels."
              : "The booker is told of your decision."
          }
          submitLabel={dialog === "cancel" ? "Cancel booking" : dialog === "approve" ? "Approve" : "Reject"}
          onClose={() => setDialog(null)}
          onSubmit={async () => {
            const json =
              dialog === "cancel" ? { reason: note.trim() || null } : { note: note.trim() || null };
            if (dialog === "cancel") await unwrap(api.cancel.$post({ param, json }));
            else if (dialog === "approve") await unwrap(api.approve.$post({ param, json }));
            else await unwrap(api.reject.$post({ param, json }));
            return dialog === "cancel" ? "Booking cancelled" : dialog === "approve" ? "Approved" : "Rejected";
          }}
        >
          <Field>
            <FieldLabel htmlFor="booking-note">
              {dialog === "cancel" ? "Reason" : "Note"} (optional)
            </FieldLabel>
            <Textarea
              id="booking-note"
              value={note}
              maxLength={1000}
              onChange={(e) => setNote(e.target.value)}
            />
          </Field>
        </HaccpDialog>
      )}
    </>
  );
}
