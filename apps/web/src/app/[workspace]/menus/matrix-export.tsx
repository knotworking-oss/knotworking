"use client";

import { allergenCodes, allergens, toCsv } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { useState } from "react";
import { useFacilitySelection } from "@/lib/facilities";
import type { getMenu } from "@/lib/api";

export function MatrixExport({ data }: { data: Awaited<ReturnType<typeof getMenu>> }) {
  function download() {
    const { menu, matrix, evaluatedAt } = data;
    const csv = toCsv([
      [
        "Menu",
        "Served at",
        "Revision",
        "Status",
        "Evaluated at",
        "Dish",
        ...allergenCodes.map((code) => allergens[code]),
        "Source records",
        "Review issues",
        "Use note",
      ],
      ...matrix.map((dish) => [
        menu.name,
        menu.outlets.map((o) => o.name).join(", "),
        menu.revision,
        menu.archived ? "Archived" : "Current",
        evaluatedAt,
        dish.name,
        ...dish.columns.map(({ status }) => status),
        dish.provenance
          .map(
            ({ label, source, approvedAt }) =>
              `${label} [${source.id}]${approvedAt ? ` approved ${approvedAt}` : ""}`,
          )
          .join("\n") || "No sources linked",
        dish.provenance
          .flatMap(({ label, issues }) => issues.map((issue) => `${label} — ${issue}`))
          .join("\n"),
        "Not declared means the records do not list the allergen. Confirm current ingredients, preparation and cross-contact.",
      ]),
    ]);
    const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `allergen-matrix-${menu.id}-r${menu.revision}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <Button type="button" variant="outline" onClick={download}>
      Download CSV
    </Button>
  );
}

/** Print one outlet heading above the same evaluated matrix. Grouping columns by
 * status keeps every allergen legible on a portrait page without horizontal scroll. */
export function OutletPrint({ data }: { data: Awaited<ReturnType<typeof getMenu>> }) {
  const { menu, matrix } = data;
  const { selection } = useFacilitySelection();
  const initial = menu.outlets.find(
    (o) => selection !== "all" && selection.length === 1 && selection[0] === o.id,
  );
  const [id, setId] = useState(initial?.id ?? menu.outlets[0]?.id);
  const outlet = menu.outlets.find((o) => o.id === id) ?? menu.outlets[0];
  const statuses = ["Contains", "May contain", "Unknown", "Not declared"] as const;
  return (
    <>
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        {menu.outlets.length > 1 && (
          <label className="flex items-center gap-2 text-sm">
            Print for
            <select
              className="rounded-md border bg-background px-2 py-1"
              value={outlet?.id}
              onChange={(event) => setId(event.target.value)}
            >
              {menu.outlets.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <Button type="button" variant="outline" onClick={() => window.print()}>
          Print matrix
        </Button>
      </div>
      <div className="hidden print:block">
        {outlet && <h3 className="mb-3 text-lg font-semibold">{outlet.name}</h3>}
        {matrix.map((dish, index) => (
          <section key={index} className="break-inside-avoid border-t py-2">
            <h4 className="font-semibold">
              {dish.name}
              {dish.incomplete && " · review needed"}
            </h4>
            {statuses.map((status) => {
              const labels = dish.columns.filter((c) => c.status === status).map((c) => c.label);
              return labels.length ? (
                <p key={status}>
                  <strong>{status}</strong> · {labels.join(", ")}
                </p>
              ) : null;
            })}
          </section>
        ))}
      </div>
    </>
  );
}
