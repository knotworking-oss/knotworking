import {
  bookingCancelSchema,
  bookingCreateSchema,
  bookingDecisionSchema,
  bookingFreeSlotsQuerySchema,
  bookingListQuerySchema,
  bookingResourceCreateSchema,
  bookingResourceListQuerySchema,
  bookingResourceUpdateSchema,
  bookingTimelineQuerySchema,
  bookingUpdateSchema,
  hasModuleLevel,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { WorkspaceEnv } from "../env";
import { forbidTokens } from "../middleware/auth";
import { assertModule, hideUnreadableLinks, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import {
  bookingTimeline,
  cancelBooking,
  createBooking,
  createBookingResource,
  decideBooking,
  findFreeBookingSlots,
  getBooking,
  getBookingResource,
  listBookingResources,
  listBookings,
  setBookingResourceStatus,
  updateBooking,
  updateBookingResource,
} from "../services/bookings";
import { emailNotifier } from "../services/notifications";
import { validate } from "../validate";

const idParam = z.object({ id: z.uuid().toLowerCase() });
const manage = requireModuleLevel("bookings", "manage");
// Changing what can be booked and its rules is a manager's job: off for tokens by default.
const manageResources = personOrToken("bookings.manage_resources");
/** Linked records of soft dependencies: an asset (assets) and a meeting (calendar). */
const links = { asset: "assets", meeting: "calendar" } as const;

const viewerOf = (c: Context<WorkspaceEnv>) => ({
  id: c.var.user.id,
  canManage: hasModuleLevel(c.var.workspace.modules.bookings, "manage"),
});
/** Linking to another module's record needs that module active and readable. */
const assertLinks = (
  c: Context<WorkspaceEnv>,
  input: { assetId?: string | null; meetingId?: string | null },
) => {
  if (input.assetId) assertModule(c, "assets", "read");
  if (input.meetingId) assertModule(c, "calendar", "read");
};

/**
 * Bookings (`bookings`): bookable resources and their bookings. Reading needs `read`; booking,
 * changing and cancelling one's own bookings `write`; resources (a token action) and deciding
 * pending bookings (always a person) `manage`. See services/bookings.ts.
 */
export const bookingRoutes = new Hono<WorkspaceEnv>()
  .get("/bookings/resources", validate("query", bookingResourceListQuerySchema), async (c) =>
    c.json(
      hideUnreadableLinks(
        c,
        await listBookingResources(c.var.db, c.var.workspace.id, c.req.valid("query")),
        links,
      ),
    ),
  )
  .post(
    "/bookings/resources",
    manageResources,
    manage,
    validate("json", bookingResourceCreateSchema),
    async (c) => {
      const input = c.req.valid("json");
      assertLinks(c, input);
      return c.json(
        hideUnreadableLinks(
          c,
          await createBookingResource(c.var.db, c.var.workspace.id, c.var.user.id, input),
          links,
        ),
        201,
      );
    },
  )
  .get("/bookings/resources/:id", validate("param", idParam), async (c) =>
    c.json(
      hideUnreadableLinks(
        c,
        await getBookingResource(c.var.db, c.var.workspace.id, c.req.valid("param").id),
        links,
      ),
    ),
  )
  .patch(
    "/bookings/resources/:id",
    manageResources,
    manage,
    validate("param", idParam),
    validate("json", bookingResourceUpdateSchema),
    async (c) => {
      const input = c.req.valid("json");
      assertLinks(c, input);
      return c.json(
        hideUnreadableLinks(
          c,
          await updateBookingResource(
            c.var.db,
            c.var.workspace.id,
            c.var.user.id,
            c.req.valid("param").id,
            input,
          ),
          links,
        ),
      );
    },
  )
  .post("/bookings/resources/:id/archive", manageResources, manage, validate("param", idParam), async (c) =>
    c.json(
      hideUnreadableLinks(
        c,
        await setBookingResourceStatus(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          "archived",
        ),
        links,
      ),
    ),
  )
  .post("/bookings/resources/:id/restore", manageResources, manage, validate("param", idParam), async (c) =>
    c.json(
      hideUnreadableLinks(
        c,
        await setBookingResourceStatus(
          c.var.db,
          c.var.workspace.id,
          c.var.user.id,
          c.req.valid("param").id,
          "active",
        ),
        links,
      ),
    ),
  )
  .get("/bookings/timeline", validate("query", bookingTimelineQuerySchema), async (c) =>
    c.json(
      hideUnreadableLinks(
        c,
        await bookingTimeline(c.var.db, c.var.workspace.id, c.req.valid("query")),
        links,
      ),
    ),
  )
  .get("/bookings/free-slots", validate("query", bookingFreeSlotsQuerySchema), async (c) =>
    c.json(await findFreeBookingSlots(c.var.db, c.var.workspace.id, c.req.valid("query"))),
  )
  .get("/bookings", validate("query", bookingListQuerySchema), async (c) =>
    c.json(
      hideUnreadableLinks(
        c,
        await listBookings(c.var.db, c.var.workspace.id, viewerOf(c), c.req.valid("query")),
        links,
      ),
    ),
  )
  .post("/bookings", validate("json", bookingCreateSchema), async (c) => {
    const input = c.req.valid("json");
    assertLinks(c, input);
    return c.json(
      hideUnreadableLinks(
        c,
        await createBooking(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.var.activeModules,
          input,
          emailNotifier(c.var),
        ),
        links,
      ),
      201,
    );
  })
  .get("/bookings/:id", validate("param", idParam), async (c) =>
    c.json(
      hideUnreadableLinks(c, await getBooking(c.var.db, c.var.workspace.id, c.req.valid("param").id), links),
    ),
  )
  .patch("/bookings/:id", validate("param", idParam), validate("json", bookingUpdateSchema), async (c) => {
    const input = c.req.valid("json");
    assertLinks(c, input);
    return c.json(
      hideUnreadableLinks(
        c,
        await updateBooking(
          c.var.db,
          c.var.workspace.id,
          viewerOf(c),
          c.var.activeModules,
          c.req.valid("param").id,
          input,
          emailNotifier(c.var),
        ),
        links,
      ),
    );
  })
  .post(
    "/bookings/:id/cancel",
    validate("param", idParam),
    validate("json", bookingCancelSchema),
    async (c) =>
      c.json(
        hideUnreadableLinks(
          c,
          await cancelBooking(
            c.var.db,
            c.var.workspace.id,
            viewerOf(c),
            c.var.activeModules,
            c.req.valid("param").id,
            c.req.valid("json"),
            emailNotifier(c.var),
          ),
          links,
        ),
      ),
  )
  .post(
    "/bookings/:id/approve",
    forbidTokens,
    manage,
    validate("param", idParam),
    validate("json", bookingDecisionSchema),
    async (c) =>
      c.json(
        hideUnreadableLinks(
          c,
          await decideBooking(
            c.var.db,
            c.var.workspace.id,
            c.var.user.id,
            c.var.activeModules,
            c.req.valid("param").id,
            "confirmed",
            c.req.valid("json"),
            emailNotifier(c.var),
          ),
          links,
        ),
      ),
  )
  .post(
    "/bookings/:id/reject",
    forbidTokens,
    manage,
    validate("param", idParam),
    validate("json", bookingDecisionSchema),
    async (c) =>
      c.json(
        hideUnreadableLinks(
          c,
          await decideBooking(
            c.var.db,
            c.var.workspace.id,
            c.var.user.id,
            c.var.activeModules,
            c.req.valid("param").id,
            "rejected",
            c.req.valid("json"),
            emailNotifier(c.var),
          ),
          links,
        ),
      ),
  );
