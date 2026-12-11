import { hasModuleLevel, parseFacilityParam, type RetailKind } from "@knotworking/core";
import { SyncFacilityUrl } from "@/components/facilities";
import { PageHeader } from "@/components/page-header";
import { getAllItems, getBootstrap, getRetailHistory, getStockLocations, requireModule } from "@/lib/api";
import { RetailWorkspace } from "./retail-workspace";

export const retailTitles = { waste: "Costed waste", pos_import: "Till sales", count: "Retail counts" };

export async function RetailPage({
  slug,
  kind,
  offset,
  facility,
}: {
  slug: string;
  kind: RetailKind;
  offset?: string;
  facility?: string;
}) {
  const moduleId = kind === "count" ? "stock" : kind;
  await requireModule(slug, moduleId);
  const boot = await getBootstrap(slug);
  const activeFacilities = boot.facilities.filter((f) => f.status === "active");
  const selected = parseFacilityParam(facility, activeFacilities) ?? "all";
  const facilityIds = selected === "all" ? undefined : selected.join(",");
  const selectedFacilityId = selected !== "all" && selected.length === 1 ? selected[0]! : null;
  const access = boot.modules.find((module) => module.id === moduleId)?.access;
  const stock = boot.modules.find((module) => module.id === "stock");
  const canManageStock = hasModuleLevel(stock?.access, "manage");
  const canWriteStock = hasModuleLevel(stock?.access, "write");
  const canWrite = hasModuleLevel(access, kind === "count" ? "manage" : "write");
  const pageOffset = /^\d{1,6}$/.test(offset ?? "") ? Number(offset) : 0;
  const [history, items, locations] = await Promise.all([
    getRetailHistory(slug, kind, pageOffset, facilityIds),
    canWrite && kind !== "count"
      ? getAllItems(slug, { status: kind === "waste" ? "all" : "active" }).then((page) => page.items)
      : [],
    canWrite && hasModuleLevel(stock?.access, "read")
      ? getStockLocations(slug).then((page) => page.locations.filter((l) => l.status === "active"))
      : [],
  ]);
  return (
    <>
      <SyncFacilityUrl facility={facility} />
      <PageHeader>
        <h1 className="font-medium">{retailTitles[kind]}</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <RetailWorkspace
          key={`${kind}:${facilityIds ?? "all"}`}
          slug={slug}
          kind={kind}
          items={items}
          locations={locations}
          history={history}
          offset={pageOffset}
          facility={facility}
          selectedFacilityId={selectedFacilityId}
          stockEnabled={history.stockEnabled}
          canWrite={canWrite}
          canWriteStock={canWriteStock}
          canManageStock={canManageStock}
          canManage={hasModuleLevel(access, "manage")}
        />
      </div>
    </>
  );
}
