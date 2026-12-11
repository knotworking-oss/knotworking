"use client";

import { groupMaterialPurchases, newId, type MaterialSelection } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Card } from "@knotworking/ui/components/card";
import { Input } from "@knotworking/ui/components/input";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { FacilityPicker } from "@/components/facilities";
import { ApiError, browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

type Option = { id: string; name: string };
type FacilityOption = Option & { facilityId: string };
export type ProposalChoice = Pick<MaterialSelection, "itemId" | "dueOn" | "action"> & {
  title: string;
  amount: string;
  recommendedOn: string;
};

export function ConversionReview({
  slug,
  today,
  snapshot,
  query,
  selectedFacilityId,
  proposals,
  suppliers,
  lines,
  locations,
  children,
}: {
  slug: string;
  today: string;
  snapshot: string;
  query: { to: string; buyDays?: string; makeDays?: string; facilityIds?: string };
  selectedFacilityId?: string | null;
  proposals: ProposalChoice[];
  suppliers: Option[];
  lines: FacilityOption[];
  locations: FacilityOption[];
  children: ReactNode;
}) {
  const router = useRouter();
  const { canInFacility, defaultFacilityId, facilities, facilityNoun } = useWorkspace();
  const [selected, setSelected] = useState<ProposalChoice[]>([]);
  const [proposalFacilities, setProposalFacilities] = useState<Record<number, string | null>>({});
  const [review, setReview] = useState<{ commandId: string; selections: MaterialSelection[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const name = (options: Option[], id: string | null, fallback: string) =>
    options.find((option) => option.id === id)?.name ?? fallback;
  const key = (itemId: string, dueOn: string) => `${itemId}/${dueOn}`;
  const writableFor = (action: "buy" | "make") =>
    facilities.filter(
      (f) =>
        f.status === "active" && canInFacility(action === "buy" ? "purchasing" : "production", "write", f.id),
    );
  const defaultFacilityFor = (action: "buy" | "make") => {
    const writable = writableFor(action);
    const ids = new Set(writable.map((f) => f.id));
    if (selectedFacilityId && ids.has(selectedFacilityId)) return selectedFacilityId;
    if (defaultFacilityId && ids.has(defaultFacilityId)) return defaultFacilityId;
    return writable.length === 1 ? writable[0]!.id : null;
  };

  function choose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const keys = new Set(new FormData(event.currentTarget).getAll("proposal"));
    const choices = proposals.filter((entry) => keys.has(key(entry.itemId, entry.dueOn)));
    if (!choices.length || choices.length > 50) {
      setError("Select between 1 and 50 proposals.");
      return;
    }
    setError("");
    setProposalFacilities(
      Object.fromEntries(choices.map((entry, index) => [index, defaultFacilityFor(entry.action)])),
    );
    setSelected(choices);
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const selections = selected.map(({ action, itemId, dueOn }, index): MaterialSelection => {
      const requiredOn = String(fields.get(`date-${index}`));
      const locationId = String(fields.get(`location-${index}`)) || null;
      const facilityId = proposalFacilities[index] ?? null;
      const common = { itemId, dueOn, requiredOn, locationId, ...(facilityId ? { facilityId } : {}) };
      return action === "buy"
        ? { ...common, action, supplierId: String(fields.get(`destination-${index}`)) }
        : { ...common, action, lineId: String(fields.get(`destination-${index}`)) || null };
    });
    setError("");
    setReview({ commandId: newId(), selections });
  }

  async function confirm() {
    if (!review || saving) return;
    setSaving(true);
    setError("");
    setStale(false);
    try {
      const result = await unwrap(
        browserApi().v1.workspaces[":slug"].demand["material-conversions"].$post({
          param: { slug },
          json: { ...review, query, snapshot },
        }),
      );
      const count = new Set(result.conversions.map(({ destinationId }) => destinationId)).size;
      toast.success(count === 1 ? "Created one record from Demand" : `Created ${count} records from Demand`, {
        description: "See the resulting drafts and batches in Conversion history.",
      });
      setSelected([]);
      setReview(null);
      router.refresh();
    } catch (err) {
      setStale(err instanceof ApiError && err.code === "material_plan_stale");
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const reviewed = (review?.selections ?? []).map((selection, index) => ({
    selection,
    proposal: selected[index]!,
  }));
  const purchaseGroups = groupMaterialPurchases(
    reviewed.flatMap((entry) =>
      entry.selection.action === "buy" ? [{ ...entry, selection: entry.selection }] : [],
    ),
  );

  return (
    <>
      <form onSubmit={choose}>
        <fieldset disabled={selected.length > 0} className="min-w-0 space-y-3">
          {children}
          {proposals.length > 0 && (
            <Button type="submit" variant="outline">
              Set dates and destinations
            </Button>
          )}
        </fieldset>
      </form>
      {selected.length > 0 && (
        <Card className="p-4">
          <h3 className="font-semibold">
            {review ? "Review drafts and batches" : "Set dates and destinations"}
          </h3>
          <form hidden={review !== null} onSubmit={prepare} className="space-y-4">
            {selected.map((proposal, index) => {
              const writable = writableFor(proposal.action);
              const chosenFacility = proposalFacilities[index] ?? null;
              const scopedLines = chosenFacility
                ? lines.filter((l) => l.facilityId === chosenFacility)
                : lines;
              const scopedLocations = chosenFacility
                ? locations.filter((l) => l.facilityId === chosenFacility)
                : locations;
              return (
                <div key={key(proposal.itemId, proposal.dueOn)} className="space-y-2 border-b pb-3">
                  <p className="font-medium">
                    {proposal.title} · {proposal.amount} · due {proposal.dueOn}
                  </p>
                  <div className="flex flex-wrap gap-3">
                    <FacilityPicker
                      id={`facility-${index}`}
                      facilities={writable}
                      value={chosenFacility}
                      noun={facilityNoun}
                      onChange={(next) => setProposalFacilities((prev) => ({ ...prev, [index]: next }))}
                    />
                    <label className="space-y-1 text-sm">
                      <span>{proposal.action === "buy" ? "Required delivery" : "Planned batch date"}</span>
                      <Input
                        type="date"
                        name={`date-${index}`}
                        min={today}
                        defaultValue={proposal.recommendedOn}
                        required
                      />
                    </label>
                    <label className="space-y-1 text-sm">
                      <span>{proposal.action === "buy" ? "Supplier" : "Production line"}</span>
                      <select
                        key={proposal.action === "make" ? (chosenFacility ?? "any") : "suppliers"}
                        className="block h-9 rounded-md border bg-background px-2"
                        name={`destination-${index}`}
                        required={proposal.action === "buy"}
                      >
                        <option value="">
                          {proposal.action === "buy" ? "Choose supplier" : "Unassigned"}
                        </option>
                        {(proposal.action === "buy" ? suppliers : scopedLines).map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 text-sm">
                      <span>{proposal.action === "buy" ? "Delivery location" : "Output location"}</span>
                      <select
                        key={chosenFacility ?? "any"}
                        className="block h-9 rounded-md border bg-background px-2"
                        name={`location-${index}`}
                      >
                        <option value="">Unassigned</option>
                        {scopedLocations.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>
              );
            })}
            <div className="flex gap-2">
              <Button type="submit">Review conversion</Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setSelected([]);
                  setError("");
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
          {review && (
            <div className="space-y-3 text-sm">
              {purchaseGroups.map((group) => {
                const { selection } = group[0]!;
                return (
                  <section key={key(selection.itemId, selection.dueOn)} className="rounded-md border p-3">
                    <p className="font-medium">
                      Draft purchase order · {name(suppliers, selection.supplierId, "")}
                    </p>
                    <p>
                      {selection.requiredOn} · {name(locations, selection.locationId, "Location unassigned")}
                    </p>
                    <ul className="mt-1 list-disc pl-5">
                      {group.map(({ proposal }) => (
                        <li key={key(proposal.itemId, proposal.dueOn)}>
                          {proposal.title} · {proposal.amount} · due {proposal.dueOn}
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })}
              {reviewed.map(
                ({ selection, proposal }) =>
                  selection.action === "make" && (
                    <section key={key(selection.itemId, selection.dueOn)} className="rounded-md border p-3">
                      <p className="font-medium">
                        Planned batch · {proposal.title} · {proposal.amount}
                      </p>
                      <p>
                        {selection.requiredOn} · {name(lines, selection.lineId, "Line unassigned")} ·{" "}
                        {name(locations, selection.locationId, "Location unassigned")} · due {proposal.dueOn}
                      </p>
                    </section>
                  ),
              )}
              {review.selections.some((entry) => entry.requiredOn > entry.dueOn) && (
                <p className="text-destructive">
                  One or more destinations are dated after the material is due.
                </p>
              )}
              <div className="flex gap-2">
                <Button type="button" disabled={saving || stale} onClick={confirm}>
                  {saving ? "Creating…" : "Create drafts and batches"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => {
                    setReview(null);
                    setError("");
                  }}
                >
                  Edit choices
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}
      {stale && (
        <Button type="button" variant="outline" onClick={() => router.refresh()}>
          Refresh plan
        </Button>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </>
  );
}
