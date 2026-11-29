"use client";

import { allergenCodes, allergens, toCsv } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import type { getMenu } from "@/lib/api";

export function MatrixExport({ data }: { data: Awaited<ReturnType<typeof getMenu>> }) {
  function download() {
    const { menu, matrix, evaluatedAt } = data;
    const csv = toCsv([
      [
        "Menu",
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
