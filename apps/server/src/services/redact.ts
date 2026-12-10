import {
  attachmentTargetScope,
  usesCycleFilter,
  type TaskViewSpec,
  biCanManagePacks,
  biCanReadDashboardHistory,
  biCanViewPack,
  type BiBoardPackAccessFields,
  biCanViewDashboard,
  type BiDashboardAccessFields,
  hasModuleLevel,
  foodItemFieldNames,
  isAttachmentTargetType,
  isModuleId,
  moduleOfEntity,
  type ModuleAccessMap,
  type ModuleId,
  type SyncChange,
  type WorkspaceRole,
} from "@knotworking/core";

/** Who is asking; decides what parts of a meeting row they may see. */
export interface Viewer {
  role: WorkspaceRole;
  userId: string;
  /** The viewer's module levels; needed to filter dashboards by audience in the sync log. */
  modules?: ModuleAccessMap;
}

/** Meeting columns that identify the organizer's external calendar event. */
const EXTERNAL_LINK_FIELDS = ["connectionId", "externalEventId", "htmlLink"] as const;

const isAdmin = (role: WorkspaceRole) => role === "owner" || role === "admin";

/**
 * A meeting row as one viewer may see it:
 *  - `connectionId`, `externalEventId` and `htmlLink` point into the organizer's own calendar,
 *    so only the organizer and workspace admins get them (everyone else sees `null`).
 */
export function redactMeeting<T extends Record<string, unknown>>(viewer: Viewer, meeting: T): T {
  if (isAdmin(viewer.role) || (meeting.organizerId != null && meeting.organizerId === viewer.userId)) {
    return meeting;
  }
  const out: Record<string, unknown> = { ...meeting };
  for (const field of EXTERNAL_LINK_FIELDS) if (field in out) out[field] = null;
  return out as T;
}

/** Guests (outside collaborators) see attendee names but not the team's email addresses. */
export function redactAttendee<T extends { email: string }>(viewer: Viewer, attendee: T): T {
  return viewer.role === "guest" ? { ...attendee, email: "" } : attendee;
}

/** A meeting with its attendees, as one viewer may see it. */
export function redactMeetingWithAttendees<
  T extends Record<string, unknown> & { attendees: { email: string }[] },
>(viewer: Viewer, meeting: T): T {
  const redacted = redactMeeting(viewer, meeting);
  return { ...redacted, attendees: redacted.attendees.map((a) => redactAttendee(viewer, a)) } as T;
}

/**
 * Applies the viewer's redactions to the raw sync log (`GET /sync`). Guest email blanking is done
 * separately by the route (it applies to every entity carrying an email).
 *  - A meeting's calendar links go only to its organizer and admins.
 *  - A member's access level in a module (`module_access`) goes only to that member and admins:
 *    clients refetch when their own access changes, and nobody else needs to see who may do what
 *    (it would show guests and ungranted members who holds people, payroll or accounting access).
 *  - So does a member's facility scope (`facility_access`): who works at which sites is theirs and
 *    the admins' business, and every other client would otherwise re-bootstrap on each edit.
 */
/** Changes about one member's access, which only that member and admins receive. */
const personalAccessEntities: ReadonlySet<string> = new Set(["module_access", "facility_access"]);

export function redactChanges(viewer: Viewer, changes: SyncChange[]): SyncChange[] {
  const visible = isAdmin(viewer.role)
    ? changes
    : changes.filter(
        (change) =>
          !personalAccessEntities.has(change.entity) || change.data?.userId === viewer.userId,
      );
  const dashboardViewer = { userId: viewer.userId, role: viewer.role, modules: viewer.modules ?? {} };
  return visible.flatMap((change): SyncChange[] => {
    if (change.entity === "task_follower" || change.entity === "project_member")
      return [{ ...change, actorId: null }];
    if (change.entity === "expense_claim") {
      const own = change.data?.claimantId === viewer.userId;
      const reviewer = change.data?.status !== "draft" && hasModuleLevel(viewer.modules?.expenses, "manage");
      return change.data && (own || reviewer) ? [change] : [];
    }
    // Recruitment: an application goes to managers and to its opening's hiring team with write
    // (`team` is stamped at write time and never sent on); a candidate entry only to managers.
    if (change.entity === "recruitment_application") {
      const level = viewer.modules?.recruitment;
      const team = Array.isArray(change.data?.team) ? (change.data.team as string[]) : [];
      const sees =
        hasModuleLevel(level, "manage") || (hasModuleLevel(level, "write") && team.includes(viewer.userId));
      if (!sees || !change.data) return [];
      const { team: _team, ...data } = change.data;
      return [{ ...change, data }];
    }
    if (change.entity === "recruitment_candidate")
      return hasModuleLevel(viewer.modules?.recruitment, "manage") ? [change] : [];
    if (change.entity === "task_view") {
      const view = change.data;
      if (!view || (view.scope === "personal" && view.ownerId !== viewer.userId)) return [];
      const spec = view.spec as TaskViewSpec | undefined;
      const hidden = !hasModuleLevel(viewer.modules?.cycles, "read") && usesCycleFilter(spec?.filter);
      return view.deletedAt || hidden ? [{ ...change, action: "delete", data: null }] : [change];
    }
    // Dashboard versions (the spec history) go only to those who may change the dashboard.
    if (change.entity === "bi_dashboard_version") {
      // A version row carries its dashboard's owner and scope (a module dashboard needs that module).
      const fields = {
        ownerId: (change.data?.ownerId as string | null) ?? null,
        scope: String(change.data?.scope ?? "workspace"),
      };
      return change.action === "upsert" && !biCanReadDashboardHistory(fields, dashboardViewer)
        ? []
        : [change];
    }
    if (change.action !== "upsert" || !change.data) return [change];
    if (change.entity === "task" && !hasModuleLevel(viewer.modules?.cycles, "read"))
      return [{ ...change, data: { ...change.data, cycleId: null, estimatePoints: null } }];
    // Legacy item events and approval snapshots may carry Food items data.
    if (!hasModuleLevel(viewer.modules?.food_items, "read")) {
      if (change.entity === "item" || change.entity === "recipe_version") {
        const data = { ...change.data };
        const fields = change.entity === "item" ? foodItemFieldNames : ["approvedAllergens"];
        for (const field of fields) delete data[field];
        return [{ ...change, data }];
      }
    }
    // A dashboard the viewer may not open arrives as a tombstone (only its id), so one that was
    // unpublished, archived or narrowed to other people disappears from their copy.
    if (change.entity === "bi_dashboard") {
      return biCanViewDashboard(change.data as unknown as BiDashboardAccessFields, dashboardViewer)
        ? [change]
        : [{ ...change, action: "delete", data: null }];
    }
    // Snapshot headers go to the people who may open snapshots; pack headers to the pack's readers.
    if (change.entity === "bi_snapshot") {
      return biCanManagePacks(dashboardViewer) ? [change] : [{ ...change, action: "delete", data: null }];
    }
    if (change.entity === "bi_board_pack") {
      return biCanViewPack(change.data as unknown as BiBoardPackAccessFields, dashboardViewer)
        ? [change]
        : [{ ...change, action: "delete", data: null }];
    }
    if (change.entity === "meeting") {
      return [{ ...change, data: redactMeeting(viewer, change.data) }];
    }
    return [change];
  });
}

/**
 * Drops sync-log changes of modules the viewer can't read (or that are switched off), as the
 * bootstrap does. Platform entities pass, except attachments, which follow the task or document
 * they hang on (a task, a document or a module's record), and API access toggles (`token_action`), which follow their action's module.
 * Deletes carry no data, so an attachment tombstone always passes (it is only an id). The page's
 * cursor is untouched: the viewer still advances past what they may not see.
 */
export function filterChangesByModule(modules: ModuleAccessMap, changes: SyncChange[]): SyncChange[] {
  const can = (id: "tasks" | "docs" | "time" | "calendar") => hasModuleLevel(modules[id], "read");
  return changes.filter((change) => {
    if (change.entity === "roadmap_goal" && !hasModuleLevel(modules.governance, "read")) return false;
    // A goal link shows to readers of both sides (Governance, its owner, is checked below).
    if (change.entity === "governance_objective_link" && change.data) {
      if (change.data.projectId && !can("tasks")) return false;
      if (change.data.initiativeId && !hasModuleLevel(modules.roadmap, "read")) return false;
    }
    if (change.entity === "hse_permit" && !hasModuleLevel(modules.assets, "read")) return false;
    if (change.entity === "quality_recall_test" && !hasModuleLevel(modules.stock, "read")) return false;
    if (
      (change.entity === "quality_sales_volume" || change.entity === "quality_authenticity") &&
      !hasModuleLevel(modules.items, "read")
    )
      return false;
    if (change.entity === "site_asset" && !hasModuleLevel(modules.haccp, "read")) return false;
    if (change.entity.startsWith("site_checklist_") && !hasModuleLevel(modules.checklists, "read"))
      return false;
    const owner = moduleOfEntity(change.entity);
    if (owner) return hasModuleLevel(modules[owner], "read");
    // An API access toggle belongs to the module its action is in.
    if (change.entity === "token_action" && change.data && isModuleId(String(change.data.module))) {
      return hasModuleLevel(modules[change.data.module as ModuleId], "read");
    }
    if (change.entity === "attachment" && change.data) {
      if (change.data.taskId) return can("tasks");
      if (change.data.documentId) return can("docs");
      // A file on a module record follows that record's module.
      if (change.data.entityType) {
        const type = String(change.data.entityType);
        if (!isAttachmentTargetType(type)) return false;
        const target = attachmentTargetScope(type);
        return [target.module, ...target.requiresModules].every((id) => hasModuleLevel(modules[id], "read"));
      }
    }
    return true;
  });
}
