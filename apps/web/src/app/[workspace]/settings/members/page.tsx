import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import {
  getFacilities,
  getInvitations,
  getMe,
  getMembers,
  getMemberFacilityAccess,
  getModuleAccess,
} from "@/lib/api";
import { FacilityAccessManager } from "./facility-access-manager";
import { MembersManager } from "./members-manager";
import { ModuleAccessManager } from "./module-access-manager";

export const metadata: Metadata = { title: "Members" };

export default async function MembersPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const [me, { members, canManage }] = await Promise.all([getMe(), getMembers(slug)]);
  const [invitations, moduleAccess, facilityAccess, register] = canManage
    ? await Promise.all([
        getInvitations(slug).then((r) => r.invitations),
        getModuleAccess(slug),
        getMemberFacilityAccess(slug),
        getFacilities(slug),
      ])
    : [[], null, null, null];
  // Shown once there is a second facility, or while someone is limited to some (a new guest has none).
  const showFacilityAccess =
    !!facilityAccess &&
    !!register &&
    (register.facilities.length > 1 || facilityAccess.members.some((m) => m.scope === "selected"));
  const myRole = me.workspaces.find((w) => w.slug === slug)?.role ?? "member";

  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Members</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <MembersManager
          slug={slug}
          members={members}
          invitations={invitations}
          canManage={canManage}
          isOwner={myRole === "owner"}
          currentUserId={me.user.id}
          facilityCount={register?.facilities.filter((f) => f.status === "active").length ?? 1}
          facilityNoun={register?.facilityNoun ?? null}
        />
        {moduleAccess && <ModuleAccessManager slug={slug} access={moduleAccess} />}
        {showFacilityAccess && (
          <FacilityAccessManager
            slug={slug}
            members={facilityAccess!.members}
            facilities={register!.facilities}
            noun={register!.facilityNoun}
          />
        )}
      </div>
    </>
  );
}
