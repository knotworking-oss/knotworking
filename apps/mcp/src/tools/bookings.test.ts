import { describe, expect, it } from "vitest";
import { connect } from "../testing/harness";

const modules = ["bookings"] as const;

describe("Bookings tools", () => {
  it("reads resources and bookings, and finds free time", async () => {
    const { call, fake, close } = await connect({ modules });
    try {
      const { resource } = fake.bookingsModule;
      const resources = await call("list_booking_resources", { workspace: "acme", kind: "room" });
      expect(resources.data.resources.map((r: { id: string }) => r.id)).toEqual([resource.id]);
      expect(resources.data.hasMore).toBe(false);
      expect(
        (await call("get_booking_resource", { workspace: "acme", resource_id: resource.id })).data.name,
      ).toBe("Meeting room 2");

      const listed = await call("list_bookings", {
        workspace: "acme",
        resource_id: resource.id,
        from: "2026-12-08T00:00:00Z",
        to: "2026-12-09T00:00:00Z",
        mine: true,
        status: "active",
      });
      expect(listed.data.bookings).toHaveLength(1);
      expect(fake.bookingsModule.listQueries.at(-1)).toEqual({
        resourceId: resource.id,
        from: "2026-12-08T00:00:00Z",
        to: "2026-12-09T00:00:00Z",
        mine: "true",
        status: "active",
      });

      const free = await call("find_free_booking_slots", {
        workspace: "acme",
        from: "2026-12-08T09:00:00Z",
        to: "2026-12-08T12:00:00Z",
        duration_minutes: 45,
        kind: "room",
      });
      expect(free.data.results[0].slots).toEqual([
        { startsAt: "2026-12-08T09:00:00.000Z", endsAt: "2026-12-08T10:00:00.000Z" },
        { startsAt: "2026-12-08T11:00:00.000Z", endsAt: "2026-12-08T12:00:00.000Z" },
      ]);
    } finally {
      await close();
    }
  });

  it("books, refuses overlaps, changes with the revision read and cancels", async () => {
    const { call, fake, close } = await connect({ modules });
    try {
      const { resource } = fake.bookingsModule;
      const clash = await call("book_resource", {
        workspace: "acme",
        resource_id: resource.id,
        title: "Clash",
        starts_at: "2026-12-08T10:30:00Z",
        ends_at: "2026-12-08T11:30:00Z",
      });
      expect(clash.isError).toBe(true);
      expect(JSON.stringify(clash)).toContain("booking_conflict");

      const booked = await call("book_resource", {
        workspace: "acme",
        resource_id: resource.id,
        title: "Planning",
        starts_at: "2026-12-08T11:00:00Z",
        ends_at: "2026-12-08T12:00:00Z",
        notes: "Bring the roadmap",
      });
      expect(booked.data).toMatchObject({ status: "confirmed", notes: "Bring the roadmap" });

      const stale = await call("change_booking", {
        workspace: "acme",
        booking_id: booked.data.id,
        expected_revision: 7,
        title: "Roadmap planning",
      });
      expect(JSON.stringify(stale)).toContain("booking_changed");
      const changed = await call("change_booking", {
        workspace: "acme",
        booking_id: booked.data.id,
        expected_revision: 1,
        title: "Roadmap planning",
      });
      expect(changed.data).toMatchObject({ title: "Roadmap planning", revision: 2 });
      const nothing = await call("change_booking", {
        workspace: "acme",
        booking_id: booked.data.id,
        expected_revision: 2,
      });
      expect(nothing.isError).toBe(true);

      const cancelled = await call("cancel_booking", {
        workspace: "acme",
        booking_id: booked.data.id,
        reason: "Moved online",
      });
      expect(cancelled.data).toMatchObject({ status: "cancelled", cancelReason: "Moved online" });
    } finally {
      await close();
    }
  });

  it("offers resource management only with the API access switch", async () => {
    const hidden = await connect({ modules });
    try {
      const names = (await hidden.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("book_resource");
      expect(names).not.toContain("save_booking_resource");
    } finally {
      await hidden.close();
    }
    const { call, fake, close } = await connect({ modules, enable: ["bookings.manage_resources"] });
    try {
      const invalid = await call("save_booking_resource", { workspace: "acme", resource: { name: "Van" } });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid)).toContain("kind");
      const added = await call("save_booking_resource", {
        workspace: "acme",
        resource: { name: "Van", kind: "vehicle", requiresApproval: true, bufferMinutes: 30 },
      });
      expect(added.data).toMatchObject({ created: true, name: "Van", requiresApproval: true });
      const renamed = await call("save_booking_resource", {
        workspace: "acme",
        id: added.data.id,
        resource: { name: "Delivery van", expectedRevision: 1 },
      });
      expect(renamed.data).toMatchObject({ created: false, name: "Delivery van" });
      expect(fake.bookingsModule.resources).toHaveLength(2);
    } finally {
      await close();
    }
  });
});
