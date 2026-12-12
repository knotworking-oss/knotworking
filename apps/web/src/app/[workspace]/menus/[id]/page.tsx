import { allergens, allergenCodes } from "@knotworking/core";
import Link from "next/link";
import { getMenu } from "@/lib/api";
import { MatrixExport, OutletPrint } from "../matrix-export";
import { MenuEditLink } from "../menu-editor";

export default async function MenuPage({ params }: { params: Promise<{ workspace: string; id: string }> }) {
  const { workspace: slug, id } = await params;
  const data = await getMenu(slug, id);
  const { menu, matrix, evaluatedAt } = data;
  return (
    <main className="workspace-content space-y-5 py-8">
      <Link className="underline print:hidden" href={`/${slug}/menus`}>
        Menus
      </Link>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">
          {menu.name}
          {menu.outlets.length > 0 && (
            <span className="block text-sm font-normal print:hidden">
              {menu.outlets.map((o) => o.name).join(" · ")}
            </span>
          )}
          {menu.archived && " (archived)"}
        </h1>
        <div className="flex flex-wrap items-center gap-3 print:hidden">
          <MatrixExport data={data} />
          <MenuEditLink href={`/${slug}/menus/${id}/edit`}>Edit menu</MenuEditLink>
        </div>
      </header>
      <h2 className="font-semibold">Allergen matrix</h2>
      <p>
        Revision {menu.revision} · evaluated {evaluatedAt}. “Not declared” means the linked records do not
        list the allergen. Confirm current ingredients, preparation and cross-contact before advising a
        customer.
      </p>
      <OutletPrint key={menu.id} data={data} />
      <div className="overflow-x-auto rounded-md border print:hidden">
        <table className="w-full text-sm">
          <thead className="bg-muted">
            <tr>
              <th scope="col" className="px-3 py-2 text-left">
                Dish
              </th>
              {allergenCodes.map((code) => (
                <th scope="col" key={code} className="px-3 py-2 text-left">
                  {allergens[code]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.map((dish, index) => (
              <tr key={index} className="border-t">
                <th scope="row" className="px-3 py-2 text-left">
                  {dish.name}
                </th>
                {dish.columns.map(({ code, status }) => (
                  <td key={code} className={`min-w-24 px-3 py-2 ${status === "Contains" ? "font-bold" : ""}`}>
                    {status}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <section className="space-y-2 print:hidden">
        <h2 className="font-semibold">Source declarations</h2>
        {matrix.map((dish, index) => (
          <details key={index} className="rounded-md border p-3">
            <summary className="cursor-pointer">
              {dish.name}
              {dish.incomplete && " · review needed"}
            </summary>
            {!dish.provenance.length && <p>No sources linked.</p>}
            <ul className="mt-2 space-y-2">
              {dish.provenance.map((entry, sourceIndex) => (
                <li key={sourceIndex}>
                  <strong>{entry.label}</strong>
                  {entry.approvedAt && <span> · approved {entry.approvedAt}</span>}
                  {entry.issues.map((issue) => (
                    <p key={issue}>{issue}</p>
                  ))}
                  {entry.approved && (
                    <p>
                      At approval · Contains{" "}
                      {entry.approved.contains.map((code) => allergens[code]).join(", ") || "—"} · May contain{" "}
                      {entry.approved.mayContain.map((code) => allergens[code]).join(", ") || "—"}
                    </p>
                  )}
                  <ul className="list-disc pl-5">
                    {[
                      ...entry.ingredients.map((ingredient) => ({ ...ingredient, output: false })),
                      ...(entry.output ? [{ ...entry.output, output: true }] : []),
                    ].map((ingredient) => (
                      <li key={`${ingredient.id}:${ingredient.output}`}>
                        {ingredient.output && "Recipe output · "}
                        {ingredient.name}
                        {ingredient.code && ` (${ingredient.code})`}
                        {!ingredient.available && " · unavailable"}
                        {ingredient.declaration ? (
                          <>
                            {" "}
                            · Contains{" "}
                            {ingredient.declaration.allergens.map((code) => allergens[code]).join(", ") ||
                              "—"}{" "}
                            · May contain{" "}
                            {ingredient.declaration.mayContain.map((code) => allergens[code]).join(", ") ||
                              "—"}
                          </>
                        ) : (
                          " · declaration unavailable"
                        )}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </details>
        ))}
      </section>
    </main>
  );
}
