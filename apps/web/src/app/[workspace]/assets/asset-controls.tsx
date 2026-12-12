"use client";

import { Button } from "@knotworking/ui/components/button";
import { Archive, ArchiveRestore, PencilLine, Plus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { AssetDialog, type EditableAsset } from "@/components/asset-dialog";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useFacilitySelection, useWritableFacilities } from "@/lib/facilities";
import { useWorkspace } from "@/lib/workspace-store";

type Area = { id: string; name: string; code: string | null; facilityId?: string | null };
type Member = { id: string; name: string };

/** "Add asset" on the register (write access). */
export function NewAsset({ slug, areas, members }: { slug: string; areas: Area[]; members: Member[] }) {
  const { can, defaultFacilityId, facilityNoun } = useWorkspace();
  const writableFacilities = useWritableFacilities("assets", "write");
  const { selection } = useFacilitySelection();
  const [open, setOpen] = useState(false);
  if (!can("assets", "write")) return null;
  const preferredFacilityId =
    Array.isArray(selection) && selection.length === 1 ? selection[0]! : defaultFacilityId;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus /> Add asset
      </Button>
      {open && (
        <AssetDialog
          slug={slug}
          areas={areas}
          members={members}
          facilities={writableFacilities}
          defaultFacilityId={preferredFacilityId}
          facilityNoun={facilityNoun}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** Edit (write) and archive or restore (manage) one asset. */
export function AssetActions({
  slug,
  asset,
  status,
  areas,
  members,
}: {
  slug: string;
  asset: EditableAsset;
  status: "active" | "archived";
  areas: Area[];
  members: Member[];
}) {
  const { can, canInFacility, facilities, facilityAccess, defaultFacilityId, facilityNoun } = useWorkspace();
  const writableFacilities = useWritableFacilities("assets", "write");
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [pending, setPending] = useState(false);

  const canWrite = asset.facilityId
    ? canInFacility("assets", "write", asset.facilityId)
    : can("assets", "write");
  const canManage = asset.facilityId
    ? canInFacility("assets", "manage", asset.facilityId)
    : can("assets", "manage");
  const currentFacility = asset.facilityId ? facilities.find((f) => f.id === asset.facilityId) : null;
  const canRestore = canManage && (!currentFacility || currentFacility.status === "active");
  const pickerFacilities =
    currentFacility && !writableFacilities.some((f) => f.id === currentFacility.id)
      ? [currentFacility, ...writableFacilities]
      : writableFacilities;

  async function setStatus(action: "archive" | "restore") {
    setPending(true);
    try {
      const api = browserApi().v1.workspaces[":slug"].assets[":id"];
      await unwrap(
        (action === "archive" ? api.archive : api.restore).$post({ param: { slug, id: asset.id } }),
      );
      toast.success(action === "archive" ? `${asset.name} archived` : `${asset.name} restored`);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      {canWrite && status === "active" && (
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          <PencilLine /> Edit
        </Button>
      )}
      {((status === "active" && canManage) || (status === "archived" && canRestore)) && (
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => void setStatus(status === "active" ? "archive" : "restore")}
        >
          {status === "active" ? <Archive /> : <ArchiveRestore />}
          {status === "active" ? "Archive" : "Restore"}
        </Button>
      )}
      {editing && (
        <AssetDialog
          slug={slug}
          asset={asset}
          areas={areas}
          members={members}
          facilities={pickerFacilities}
          defaultFacilityId={defaultFacilityId}
          facilityNoun={facilityNoun}
          canMoveArea={can("assets", "manage") && facilityAccess.all}
          onClose={() => setEditing(false)}
        />
      )}
    </>
  );
}
