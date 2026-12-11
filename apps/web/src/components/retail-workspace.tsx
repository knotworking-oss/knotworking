"use client";

import {
  facilityNounLabel,
  newId,
  retailInputSchema,
  units,
  unitsForItem,
  type RetailInput,
  type RetailKind,
  type RetailReview,
  type retailItemTotals,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { FacilityChip, FacilityPicker } from "@/components/facilities";
import type { getRetailHistory, Item, StockLocation, StockLot } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWritableFacilities } from "@/lib/facilities";
import { useWorkspace } from "@/lib/workspace-store";

type History = Awaited<ReturnType<typeof getRetailHistory>>;
type Totals = ReturnType<typeof retailItemTotals>;
type Preview = RetailReview & { review: string; totals: Totals };
const selectStyle = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";
const sectionStyle = "space-y-4 rounded-lg border p-4";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-sm font-medium">
      {label}
      {children}
    </label>
  );
}

function money(value: number, currency: string) {
  return value.toLocaleString(undefined, {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function Report({ data, totals }: { data: RetailReview; totals: Totals }) {
  return (
    <div className="space-y-3 text-sm">
      <p>{[data.source, data.reason, data.locationName ?? data.locationLabel].filter(Boolean).join(" · ")}</p>
      {data.errors.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-destructive" role="alert">
          {data.errors.map(({ row, message }, i) => (
            <li key={i}>
              Row {row}. {message}
            </li>
          ))}
        </ul>
      )}
      {data.lines.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left [&_td]:px-2 [&_td]:py-1.5 [&_th]:px-2 [&_th]:py-1.5">
            <thead>
              <tr>
                <th>Item</th>
                <th>Quantity</th>
                <th>Unit cost</th>
                <th>Total cost</th>
                <th>Stock</th>
              </tr>
            </thead>
            <tbody>
              {data.lines.map((line) => (
                <tr key={line.row} className="border-t align-top">
                  <td>
                    {line.externalId && (
                      <div className="text-muted-foreground">
                        Row {line.row} · {line.externalId} · {line.soldOn}
                      </div>
                    )}
                    {line.itemName} ({line.itemCode})
                    {line.sku && (
                      <div className="text-muted-foreground">
                        Till SKU {line.sku} · {money(line.revenue!, data.currency)}
                      </div>
                    )}
                  </td>
                  <td>
                    {line.quantity} {line.unit}
                    {line.expected !== undefined && (
                      <div className="text-muted-foreground">
                        Expected {line.expected} {line.baseUnit}
                      </div>
                    )}
                  </td>
                  <td>
                    {line.unitCost === null
                      ? "Unknown"
                      : `${line.unitCost} ${data.currency} / ${line.costUnit}`}
                  </td>
                  <td>{line.cost === null ? "Unknown" : money(line.cost, data.currency)}</td>
                  <td>
                    {line.duplicate
                      ? "Duplicate skipped"
                      : line.allocations.map((lot) => (
                          <div key={lot.lotId}>
                            {lot.lotCode} · {-lot.quantity} {line.baseUnit}
                            {lot.pastBestBefore && " · Past best before"}
                          </div>
                        ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {totals.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left [&_td]:px-2 [&_td]:py-1.5 [&_th]:px-2 [&_th]:py-1.5">
            <caption className="py-2 text-left font-medium">Import totals by item</caption>
            <thead>
              <tr>
                <th>Item</th>
                <th>Sold</th>
                <th>Revenue</th>
                <th>Known cost</th>
                <th>Gross profit</th>
              </tr>
            </thead>
            <tbody>
              {totals.map((item) => (
                <tr key={item.itemId} className="border-t">
                  <td>
                    {item.itemCode} · {item.itemName}
                  </td>
                  <td>
                    {item.quantity} {item.baseUnit}
                  </td>
                  <td>{money(item.revenue, data.currency)}</td>
                  <td>{money(item.knownCost, data.currency)}</td>
                  <td>
                    {item.grossProfit === null ? "Unknown cost" : money(item.grossProfit, data.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export function RetailWorkspace({
  slug,
  kind,
  items,
  locations,
  history,
  offset,
  facility,
  selectedFacilityId,
  stockEnabled,
  canWrite,
  canWriteStock,
  canManageStock,
  canManage,
}: {
  slug: string;
  kind: RetailKind;
  items: Item[];
  locations: StockLocation[];
  history: History;
  offset: number;
  facility?: string;
  selectedFacilityId?: string | null;
  stockEnabled: boolean;
  canWrite: boolean;
  canWriteStock: boolean;
  canManageStock: boolean;
  canManage: boolean;
}) {
  const router = useRouter();
  const { facilities, defaultFacilityId, facilityNoun, canInFacility } = useWorkspace();
  const moduleId = kind === "count" ? "stock" : kind;
  const writeLevel = kind === "count" ? "manage" : "write";
  const moduleWritable = useWritableFacilities(moduleId, writeLevel);
  const writableFacilities =
    kind === "pos_import" && stockEnabled
      ? moduleWritable.filter((f) => canInFacility("stock", "write", f.id))
      : moduleWritable;
  const defaultTarget =
    (selectedFacilityId && writableFacilities.some((f) => f.id === selectedFacilityId)
      ? selectedFacilityId
      : null) ??
    (defaultFacilityId && writableFacilities.some((f) => f.id === defaultFacilityId)
      ? defaultFacilityId
      : null) ??
    (writableFacilities.length === 1 ? writableFacilities[0]!.id : null);
  const workspace = browserApi().v1.workspaces[":slug"];
  const route =
    kind === "count"
      ? workspace.stock["retail-counts"]
      : kind === "waste"
        ? workspace.waste
        : workspace["pos-import"];
  const [draft, setDraft] = useState<{ input: RetailInput; preview: Preview; commandId: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [facilityId, setFacilityId] = useState<string | null>(defaultTarget);
  const [itemId, setItemId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [lots, setLots] = useState<StockLot[]>([]);
  const [lotId, setLotId] = useState("");
  const [lotSearch, setLotSearch] = useState("");
  const [csv, setCsv] = useState("");
  const [mappings, setMappings] = useState<{ key: string; sku: string; itemId: string }[]>([]);
  const activeFacilityId = facilityId ?? (writableFacilities.length === 1 ? writableFacilities[0]!.id : null);
  const scopedLocations = activeFacilityId
    ? locations.filter((l) => {
        if (l.facilityId !== activeFacilityId) return false;
        if (kind === "count") return canInFacility("stock", "manage", l.facilityId);
        if (kind === "pos_import") return canInFacility("stock", "write", l.facilityId);
        return canInFacility("stock", "read", l.facilityId);
      })
    : [];
  const item = items.find((row) => row.id === itemId);
  const lot = lots.find((row) => row.id === lotId);
  const unitItem = item ?? lot?.item;
  const canWriteStockAt = Boolean(
    canWriteStock && activeFacilityId && canInFacility("stock", "write", activeFacilityId),
  );
  const needsLot = kind === "count" || (kind === "waste" && canWriteStockAt && Boolean(locationId && item));
  const canEnter =
    canWrite && (kind !== "pos_import" || !stockEnabled || canWriteStock) && writableFacilities.length > 0;
  const nounLower = facilityNounLabel(facilityNoun, { lower: true });

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function resetLots() {
    setLotId("");
    setLots([]);
    setLotSearch("");
  }

  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeFacilityId) {
      setError(`Choose a ${nounLower}`);
      return;
    }
    const form = new FormData(event.currentTarget);
    const location = locationId || undefined;
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const quantity = Number(text("quantity"));
    const unit = text("unit");
    const reason = text("reason");
    const input = retailInputSchema.safeParse(
      kind === "pos_import"
        ? {
            kind,
            facilityId: activeFacilityId,
            csv,
            locationId: location,
            source: text("source"),
            mapping: mappings.map(({ sku, itemId }) => ({ sku, itemId })),
          }
        : kind === "count"
          ? { kind, facilityId: activeFacilityId, lotId, locationId: location, quantity, unit, reason }
          : {
              kind,
              facilityId: activeFacilityId,
              itemId,
              lotId: lotId || undefined,
              locationId: location,
              locationLabel: text("locationLabel") || undefined,
              quantity,
              unit,
              reason,
            },
    );
    if (!input.success) {
      setError(input.error.issues[0]?.message);
      return;
    }
    void run(async () => {
      const result = await unwrap(route.preview.$post({ param: { slug }, json: input.data }));
      setDraft({ input: input.data, preview: result, commandId: newId() });
    });
  }

  async function apply() {
    if (!draft) return;
    await run(async () => {
      await unwrap(
        route.apply.$post({
          param: { slug },
          json: { input: draft.input, review: draft.preview.review, commandId: draft.commandId },
        }),
      );
      setDraft(undefined);
      toast.success("Record applied");
      router.refresh();
    });
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      {canWrite && !canEnter && (
        <p className="text-sm">
          {kind === "pos_import" && stockEnabled && !canWriteStock
            ? "Applying till sales requires Stock write access while Stock is enabled."
            : `You don't have write access to any active ${nounLower}.`}
        </p>
      )}
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {canEnter && (
        <section className={sectionStyle}>
          <h2 className="font-semibold">
            {kind === "pos_import"
              ? "Import till sales"
              : kind === "waste"
                ? "Log waste"
                : "Count stock by lot"}
          </h2>
          <form onSubmit={preview} onChange={() => setDraft(undefined)}>
            <fieldset disabled={busy} className="space-y-4">
              <FacilityPicker
                id="retail-facility"
                mode="required"
                facilities={writableFacilities}
                value={activeFacilityId}
                noun={facilityNoun}
                onChange={(next) => {
                  setFacilityId(next);
                  setLocationId("");
                  resetLots();
                  setDraft(undefined);
                }}
              />
              {kind === "waste" && (
                <Field label="Item">
                  <select
                    className={selectStyle}
                    value={itemId}
                    required
                    onChange={(e) => {
                      setItemId(e.target.value);
                      resetLots();
                    }}
                  >
                    <option value="">Choose an item</option>
                    {items.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.code} · {item.name}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              {stockEnabled && scopedLocations.length > 0 && (
                <Field label="Stock location">
                  <select
                    className={selectStyle}
                    value={locationId}
                    required={kind !== "waste"}
                    onChange={(e) => {
                      setLocationId(e.target.value);
                      resetLots();
                    }}
                  >
                    <option value="">{kind === "waste" ? "No stock location" : "Choose a location"}</option>
                    {scopedLocations.map((location) => (
                      <option key={location.id} value={location.id}>
                        {location.name}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
              {kind === "waste" && !locationId && (
                <Field label="Waste location (optional)">
                  <Input name="locationLabel" maxLength={120} />
                </Field>
              )}
              {kind !== "waste" && stockEnabled && activeFacilityId && !scopedLocations.length && (
                <p className="text-sm">Create an active stock location at this {nounLower} to continue.</p>
              )}
              {needsLot && locationId && (
                <div className="space-y-2">
                  <Field label="Lot code search">
                    <Input value={lotSearch} onChange={(e) => setLotSearch(e.target.value)} maxLength={200} />
                  </Field>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() =>
                      void run(async () => {
                        const { lots: matches, total } = await unwrap(
                          workspace.stock.lots.$get({
                            param: { slug },
                            query: {
                              q: lotSearch.trim() || undefined,
                              itemId: item?.id,
                              locationId: kind === "waste" ? locationId : undefined,
                              includeEmpty: kind === "count" ? "true" : undefined,
                              limit: "100",
                            },
                          }),
                        );
                        setLotId("");
                        setDraft(undefined);
                        setLots(matches);
                        if (total > matches.length)
                          toast.info("Showing the first 100 lots. Search by lot code to narrow the results.");
                        if (!matches.length) toast.info("No lots match the search.");
                      })
                    }
                  >
                    Find lots
                  </Button>
                  <Field label={kind === "waste" ? "Deduct from lot (optional)" : "Lot"}>
                    <select
                      className={selectStyle}
                      value={lotId}
                      required={kind === "count"}
                      onChange={(e) => setLotId(e.target.value)}
                    >
                      <option value="">{kind === "waste" ? "Log only" : "Choose a lot"}</option>
                      {lots.map((lot) => (
                        <option key={lot.id} value={lot.id}>
                          {lot.lotCode} · {lot.item.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
              )}
              {kind !== "pos_import" ? (
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label={kind === "count" ? "Counted quantity" : "Quantity"}>
                    <Input
                      name="quantity"
                      required
                      type="number"
                      min={kind === "count" ? "0" : "0.0001"}
                      max="1000000000"
                      step="0.0001"
                    />
                  </Field>
                  <Field label="Unit">
                    <select
                      key={unitItem?.id}
                      name="unit"
                      className={selectStyle}
                      required
                      defaultValue={unitItem?.unit}
                    >
                      {unitItem &&
                        unitsForItem(unitItem).map((code) => (
                          <option key={code} value={code}>
                            {units[code].label}
                          </option>
                        ))}
                    </select>
                  </Field>
                  <Field label="Reason">
                    <Input name="reason" required maxLength={240} />
                  </Field>
                </div>
              ) : (
                <div className="space-y-3">
                  <Field label="Till or export source">
                    <Input name="source" required maxLength={100} />
                  </Field>
                  <Field label="CSV file">
                    <Input
                      type="file"
                      accept=".csv,.tsv,text/csv,text/tab-separated-values"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file)
                          void run(async () => {
                            if (file.size > 256_000)
                              throw new Error("Choose a CSV file smaller than 256 KB.");
                            setCsv(await file.text());
                          });
                      }}
                    />
                  </Field>
                  <Field label="CSV contents">
                    <Textarea
                      value={csv}
                      onChange={(e) => setCsv(e.target.value)}
                      required
                      maxLength={256_000}
                      placeholder="external_id,sold_on,sku,quantity,revenue,unit"
                      rows={6}
                    />
                  </Field>
                  <p className="text-sm text-muted-foreground">
                    Use stable sale line IDs, YYYY-MM-DD dates and net line revenue in workspace currency.
                    Unit is optional.
                  </p>
                  {mappings.map((map) => (
                    <div className="flex flex-wrap items-end gap-2" key={map.key}>
                      <Field label="Till SKU">
                        <Input
                          required
                          value={map.sku}
                          maxLength={100}
                          onChange={(e) =>
                            setMappings(
                              mappings.map((row) =>
                                row.key === map.key ? { ...row, sku: e.target.value } : row,
                              ),
                            )
                          }
                        />
                      </Field>
                      <Field label="Workspace item">
                        <select
                          className={selectStyle}
                          required
                          value={map.itemId}
                          onChange={(e) =>
                            setMappings(
                              mappings.map((row) =>
                                row.key === map.key ? { ...row, itemId: e.target.value } : row,
                              ),
                            )
                          }
                        >
                          <option value="">Choose an item</option>
                          {items.map((item) => (
                            <option value={item.id} key={item.id}>
                              {item.code} · {item.name}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          setDraft(undefined);
                          setMappings(mappings.filter((row) => row.key !== map.key));
                        }}
                      >
                        Remove mapping
                      </Button>
                    </div>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    disabled={mappings.length >= 500}
                    onClick={() => {
                      setDraft(undefined);
                      setMappings([...mappings, { key: newId(), sku: "", itemId: "" }]);
                    }}
                  >
                    Add SKU mapping
                  </Button>
                </div>
              )}
              <Button type="submit">Preview</Button>
            </fieldset>
          </form>
          {draft && (
            <div className="space-y-3 border-t pt-4">
              <h3 className="font-medium">Review before applying</h3>
              <Report data={draft.preview} totals={draft.preview.totals} />
              <Button
                onClick={apply}
                disabled={
                  busy ||
                  draft.preview.errors.length > 0 ||
                  draft.preview.lines.every((line) => line.duplicate)
                }
              >
                Apply reviewed record
              </Button>
            </div>
          )}
        </section>
      )}
      <section className="space-y-3">
        <h2 className="font-semibold">History</h2>
        {!history.records.length && <p className="text-sm text-muted-foreground">No records on this page.</p>}
        {history.records.map((record) => (
          <details key={record.id} className={sectionStyle}>
            <summary className="cursor-pointer text-sm font-medium">
              {record.review.source ?? record.review.reason} · {record.appliedAt.slice(0, 10)}
              {record.reversedAt && " · Reversed"}
              {facilities.length > 1 && (
                <FacilityChip
                  facilityId={record.facilityId}
                  facilities={facilities}
                  className="ml-1.5 align-middle"
                />
              )}
            </summary>
            {record.actorName && <p className="text-sm">Applied by {record.actorName}</p>}
            <Report data={record.review} totals={record.totals} />
            {record.reversalReason && (
              <p className="text-sm">
                Reversed {record.reversedAt?.slice(0, 10)}
                {record.reversedByName && ` by ${record.reversedByName}`} · {record.reversalReason}
              </p>
            )}
            {canManage &&
              canInFacility(moduleId, "manage", record.facilityId) &&
              !record.reversedAt &&
              (!record.stockAffected ||
                (canManageStock && canInFacility("stock", "manage", record.facilityId))) && (
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const reason = String(new FormData(event.currentTarget).get("reason") ?? "");
                    void run(async () => {
                      await unwrap(
                        route[":id"].reverse.$post({ param: { slug, id: record.id }, json: { reason } }),
                      );
                      toast.success("Record reversed");
                      router.refresh();
                    });
                  }}
                >
                  <Field label="Reversal reason">
                    <Input name="reason" required maxLength={240} />
                  </Field>
                  <Button disabled={busy} variant="outline" type="submit">
                    Reverse record
                  </Button>
                </form>
              )}
          </details>
        ))}
        <nav aria-label="Record pages" className="flex gap-4 text-sm">
          {offset > 0 && (
            <Link
              href={(() => {
                const params = new URLSearchParams();
                const prev = Math.max(0, offset - 25);
                if (prev > 0 || !facility) params.set("offset", String(prev));
                if (facility) params.set("facility", facility);
                return `?${params}`;
              })()}
            >
              Previous
            </Link>
          )}
          {history.nextOffset !== null && (
            <Link
              href={(() => {
                const params = new URLSearchParams({ offset: String(history.nextOffset) });
                if (facility) params.set("facility", facility);
                return `?${params}`;
              })()}
            >
              Next
            </Link>
          )}
        </nav>
      </section>
    </div>
  );
}
