import { facilityPredicate, assertFacilityAccess } from "../middleware/facilities";
import {
  allergens,
  allergenCodes,
  allergenDrift,
  newId,
  rollUpAllergens,
  type MenuDraft,
  type FacilityAccess,
  type MenuSource,
} from "@knotworking/core";
import {
  foodItems,
  foodMenus,
  menuFacilities,
  facilities,
  items,
  lockWorkspaceLog,
  recipeLines,
  recipes,
  recipeVersions,
  type Database,
  type Executor,
} from "@knotworking/db";
import { and, asc, eq, ilike, inArray, isNull } from "drizzle-orm";
import { ApiError, badRequest, notFound } from "../errors";
import { foodItemJoin } from "./food-items";

const activeItem = and(eq(items.status, "active"), isNull(items.deletedAt))!;
const activeRecipe = and(eq(recipes.status, "active"), isNull(recipes.deletedAt))!;
const sourceKey = (source: MenuSource) => `${source.kind}:${source.id.toLowerCase()}`;

export async function listMenus(db: Database, ws: string, access: FacilityAccess, offset: number) {
  const rows = await db
    .select({
      id: foodMenus.id,
      name: foodMenus.name,
      archived: foodMenus.archived,
    })
    .from(foodMenus)
    .where(eq(foodMenus.workspaceId, ws))
    .orderBy(asc(foodMenus.archived), asc(foodMenus.name), asc(foodMenus.id))
    .limit(51)
    .offset(offset);
  const page = rows.slice(0, 50);
  const labels = page.length
    ? await db
        .select({ menuId: menuFacilities.menuId, id: facilities.id, name: facilities.name })
        .from(menuFacilities)
        .innerJoin(facilities, eq(facilities.id, menuFacilities.facilityId))
        .where(
          and(
            eq(menuFacilities.workspaceId, ws),
            inArray(
              menuFacilities.menuId,
              page.map((m) => m.id),
            ),
            facilityPredicate(access, facilities.id),
          ),
        )
        .orderBy(asc(facilities.name))
    : [];
  return {
    menus: page.map((m) => ({
      ...m,
      outlets: labels.filter((l) => l.menuId === m.id).map(({ id, name }) => ({ id, name })),
    })),
    nextOffset: rows.length > 50 ? offset + 50 : null,
  };
}

export async function menuSourceOptions(db: Database, ws: string, q: string) {
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const [products, versions] = await Promise.all([
    db
      .select({ id: items.id, name: items.name, code: items.code })
      .from(items)
      .innerJoin(foodItems, foodItemJoin)
      .where(and(eq(items.workspaceId, ws), activeItem, ilike(items.name, pattern)))
      .orderBy(asc(items.name), asc(items.id))
      .limit(30),
    db
      .select({ id: recipeVersions.id, name: recipes.name, version: recipeVersions.versionNumber })
      .from(recipeVersions)
      .innerJoin(recipes, eq(recipes.id, recipeVersions.recipeId))
      .where(
        and(
          eq(recipes.workspaceId, ws),
          eq(recipeVersions.workspaceId, ws),
          activeRecipe,
          eq(recipeVersions.status, "approved"),
          isNull(recipeVersions.deletedAt),
          ilike(recipes.name, pattern),
        ),
      )
      .orderBy(asc(recipes.name), asc(recipeVersions.id))
      .limit(30),
  ]);
  return {
    options: [
      ...products.map((row) => ({ kind: "item" as const, id: row.id, label: `${row.name} (${row.code})` })),
      ...versions.map((row) => ({
        kind: "recipe" as const,
        id: row.id,
        label: `${row.name} · version ${row.version}`,
      })),
    ],
  };
}

function menuRow(db: Executor, ws: string, id: string) {
  return db
    .select()
    .from(foodMenus)
    .where(and(eq(foodMenus.workspaceId, ws), eq(foodMenus.id, id)))
    .then(([row]) => {
      if (!row) throw notFound("Menu");
      return row;
    });
}

async function resolveSources(db: Executor, ws: string, sources: MenuSource[], includeIngredients = true) {
  const versionIds = [...new Set(sources.filter((s) => s.kind === "recipe").map((s) => s.id))];
  const versions = versionIds.length
    ? await db
        .select({
          id: recipeVersions.id,
          recipeId: recipes.id,
          name: recipes.name,
          version: recipeVersions.versionNumber,
          status: recipeVersions.status,
          approvedAt: recipeVersions.approvedAt,
          approvedAllergens: recipeVersions.approvedAllergens,
          outputItemId: recipes.outputItemId,
          available: activeRecipe,
        })
        .from(recipeVersions)
        .innerJoin(recipes, eq(recipes.id, recipeVersions.recipeId))
        .where(
          and(
            eq(recipes.workspaceId, ws),
            eq(recipeVersions.workspaceId, ws),
            inArray(recipeVersions.id, versionIds),
            inArray(recipeVersions.status, ["approved", "superseded"]),
            isNull(recipeVersions.deletedAt),
          ),
        )
    : [];
  const lines =
    includeIngredients && versions.length
      ? await db
          .select({
            itemId: recipeLines.itemId,
            versionId: recipeLines.versionId,
          })
          .from(recipeLines)
          .where(
            and(
              eq(recipeLines.workspaceId, ws),
              inArray(
                recipeLines.versionId,
                versions.map(({ id }) => id),
              ),
              isNull(recipeLines.deletedAt),
            ),
          )
          .orderBy(asc(recipeLines.sortOrder), asc(recipeLines.id))
      : [];
  const itemIds = [
    ...new Set([
      ...sources.filter((s) => s.kind === "item").map((s) => s.id),
      ...lines.map(({ itemId }) => itemId),
      ...(includeIngredients ? versions.map(({ outputItemId }) => outputItemId) : []),
    ]),
  ];
  const products = itemIds.length
    ? await db
        .select({
          id: items.id,
          name: items.name,
          code: items.code,
          available: activeItem,
          food: foodItems,
        })
        .from(items)
        .leftJoin(foodItems, foodItemJoin)
        .where(and(eq(items.workspaceId, ws), inArray(items.id, itemIds)))
    : [];
  const productsById = new Map(products.map((product) => [product.id, product]));
  const versionsById = new Map(versions.map((version) => [version.id, version]));
  return { productsById, versionsById, lines };
}

function sourceEvidence(source: MenuSource, data: Awaited<ReturnType<typeof resolveSources>>) {
  const version = source.kind === "recipe" ? data.versionsById.get(source.id) : undefined;
  const ids =
    source.kind === "item"
      ? [source.id]
      : data.lines.filter((line) => line.versionId === source.id).map((line) => line.itemId);
  const itemEvidence = (id: string) => {
    const product = data.productsById.get(id);
    const declaration = product?.food && {
      allergens: product.food.allergens,
      mayContain: product.food.mayContain,
    };
    return {
      id,
      name: product?.name ?? "Unavailable item",
      code: product?.code ?? null,
      available: !!product?.available,
      declaration: declaration ?? null,
    };
  };
  const ingredients = [...new Set(ids)].map(itemEvidence);
  const output = version ? itemEvidence(version.outputItemId) : null;
  const rollup = (rows: typeof ingredients) =>
    rollUpAllergens(rows.flatMap(({ declaration }) => (declaration ? [{ item: declaration }] : [])));
  const current = rollup(output ? [...ingredients, output] : ingredients);
  const approved = version?.approvedAllergens ?? null;
  const issues: string[] = [];
  if (source.kind === "recipe") {
    if (!version?.available) issues.push("Recipe unavailable");
    if (version?.status === "superseded") issues.push("Recipe version superseded");
    if (!approved) issues.push("Approval declaration unavailable");
    if (allergenDrift(approved, rollup(ingredients))) issues.push("Declarations differ from approval");
  }
  if (
    !ingredients.length ||
    ingredients.some((ingredient) => !ingredient.available || !ingredient.declaration)
  ) {
    issues.push("Ingredient or declaration unavailable");
  }
  if (
    ingredients.some(
      ({ declaration }) =>
        declaration && declaration.allergens.length === 0 && declaration.mayContain.length === 0,
    )
  ) {
    issues.push("An ingredient has empty declaration lists");
  }
  if (output && !output.available) issues.push("Recipe output item unavailable");
  return {
    source,
    label: version
      ? `${version.name} · version ${version.version}`
      : (ingredients[0]?.name ?? "Unavailable recipe"),
    recipeId: version?.recipeId ?? null,
    approvedAt: version?.approvedAt ?? null,
    ingredients,
    output,
    current,
    approved,
    issues,
  };
}

export async function getMenu(db: Database, ws: string, access: FacilityAccess, id: string) {
  return db.transaction(
    async (tx) => {
      const { workspaceId: _workspace, ...menu } = await menuRow(tx, ws, id);
      const data = await resolveSources(
        tx,
        ws,
        menu.dishes.flatMap((dish) => dish.sources),
      );
      const matrix = menu.dishes.map((dish) => {
        const provenance = dish.sources.map((source) => sourceEvidence(source, data));
        const incomplete = !provenance.length || provenance.some((source) => source.issues.length > 0);
        const declarations = provenance.flatMap(({ current, approved }) =>
          approved ? [current, approved] : [current],
        );
        const columns = allergenCodes.map((code) => ({
          code,
          label: allergens[code],
          status: declarations.some((row) => row.contains.includes(code))
            ? ("Contains" as const)
            : declarations.some((row) => row.mayContain.includes(code))
              ? ("May contain" as const)
              : incomplete
                ? ("Unknown" as const)
                : ("Not declared" as const),
        }));
        return { name: dish.name, incomplete, columns, provenance };
      });
      const outlets = await tx
        .select({ id: facilities.id, name: facilities.name })
        .from(menuFacilities)
        .innerJoin(facilities, eq(facilities.id, menuFacilities.facilityId))
        .where(and(eq(menuFacilities.menuId, id), facilityPredicate(access, facilities.id)))
        .orderBy(asc(facilities.name));
      return { menu: { ...menu, outlets }, matrix, evaluatedAt: new Date().toISOString() };
    },
    { isolationLevel: "repeatable read" },
  );
}

export async function saveMenu(
  db: Database,
  ws: string,
  access: FacilityAccess,
  input: MenuDraft,
  update?: { id: string; revision: number },
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, ws);
    const previous = update && (await menuRow(tx, ws, update.id));
    if (update && previous?.revision !== update.revision) {
      throw new ApiError(409, "menu_changed", "This menu changed. Reload it before saving.");
    }
    const previousDishes = previous?.dishes ?? [];
    const explicitIds = new Set(input.dishes.flatMap((dish) => (dish.id ? [dish.id] : [])));
    const unmatched = previousDishes.filter((dish) => !dish.id || !explicitIds.has(dish.id));
    const { productsById, versionsById } = await resolveSources(
      tx,
      ws,
      input.dishes.flatMap((dish) => dish.sources),
      false,
    );
    const current = (source: MenuSource) => {
      if (source.kind === "item") {
        const product = productsById.get(source.id);
        return Boolean(product?.available && product.food);
      }
      const version = versionsById.get(source.id);
      return Boolean(version?.available && version.status === "approved");
    };
    const invalidSource = () =>
      badRequest(
        "New sources must be active food items or current approved recipe versions in this workspace",
      );

    type Dish = (typeof input.dishes)[number];
    const legacyDishes = input.dishes.filter((dish) => dish.id === undefined);
    const pinnedKeys = new Map(
      legacyDishes.map((dish) => [dish, dish.sources.filter((s) => !current(s)).map(sourceKey)]),
    );
    const originalKeys = new Map(unmatched.map((dish) => [dish, new Set(dish.sources.map(sourceKey))]));
    const originalsInUse = new Map<Dish, Dish>();
    // Older requests lack IDs. A superseded source must stay with a same-named original
    // association. Reassign earlier matches if a later dish has fewer possible matches.
    function matchPinned(dish: Dish, seen: Set<Dish>): boolean {
      for (const [original, keys] of originalKeys) {
        if (
          original.name !== dish.name ||
          seen.has(original) ||
          !pinnedKeys.get(dish)!.every((key) => keys.has(key))
        )
          continue;
        seen.add(original);
        const assigned = originalsInUse.get(original);
        if (!assigned || matchPinned(assigned, seen)) {
          originalsInUse.set(original, dish);
          return true;
        }
      }
      return false;
    }
    for (const dish of legacyDishes) {
      if (pinnedKeys.get(dish)!.length && !matchPinned(dish, new Set())) throw invalidSource();
    }
    const legacyMatches = new Map([...originalsInUse].map(([original, dish]) => [dish, original]));
    const available = unmatched.filter((original) => !originalsInUse.has(original));
    for (const exact of [true, false]) {
      for (const dish of legacyDishes) {
        if (legacyMatches.has(dish)) continue;
        const keys = new Set(dish.sources.map(sourceKey));
        const index = available.findIndex(
          (entry) =>
            entry.name === dish.name &&
            (!exact ||
              (entry.sources.length === keys.size &&
                entry.sources.every((source) => keys.has(sourceKey(source))))),
        );
        if (index >= 0) legacyMatches.set(dish, available.splice(index, 1)[0]!);
      }
    }
    const dishes = input.dishes.map((dish) => {
      const existing = dish.id
        ? previousDishes.find((entry) => entry.id === dish.id)
        : legacyMatches.get(dish);
      if (dish.id && !existing) throw badRequest("Choose a dish from the current menu");
      const retained = new Set(existing?.sources.map(sourceKey));
      if (dish.sources.some((source) => !retained.has(sourceKey(source)) && !current(source)))
        throw invalidSource();
      return { ...dish, id: existing?.id ?? newId() };
    });
    const { facilityIds, ...draft } = input;
    async function saveOutlets(menuId: string) {
      if (!facilityIds) return;
      const ids = [...new Set(facilityIds)];
      for (const id of ids) assertFacilityAccess(access, id, "read", "Facility");
      const prior = await tx
        .select({ id: menuFacilities.facilityId })
        .from(menuFacilities)
        .where(and(eq(menuFacilities.menuId, menuId), facilityPredicate(access, menuFacilities.facilityId)));
      const removed = prior.filter((f) => !ids.includes(f.id)).map((f) => f.id);
      for (const id of removed) assertFacilityAccess(access, id, "write", "Facility");
      if (removed.length)
        await tx
          .delete(menuFacilities)
          .where(and(eq(menuFacilities.menuId, menuId), inArray(menuFacilities.facilityId, removed)));
      const added = ids.filter((id) => !prior.some((f) => f.id === id));
      for (const id of added) assertFacilityAccess(access, id, "write", "Facility");
      const active = added.length
        ? await tx
            .select({ id: facilities.id })
            .from(facilities)
            .where(
              and(
                eq(facilities.workspaceId, ws),
                eq(facilities.status, "active"),
                inArray(facilities.id, added),
              ),
            )
        : [];
      if (active.length !== added.length) throw badRequest("Choose active facilities in this workspace");
      if (added.length)
        await tx
          .insert(menuFacilities)
          .values(added.map((facilityId) => ({ workspaceId: ws, menuId, facilityId })));
    }
    if (previous) {
      await saveOutlets(previous.id);
      await tx
        .update(foodMenus)
        .set({ ...draft, dishes, revision: previous.revision + 1, updatedAt: new Date() })
        .where(and(eq(foodMenus.workspaceId, ws), eq(foodMenus.id, previous.id)));
      return { id: previous.id };
    }
    const [created] = await tx
      .insert(foodMenus)
      .values({ ...draft, dishes, workspaceId: ws })
      .returning({ id: foodMenus.id });
    await saveOutlets(created!.id);
    return created!;
  });
}
