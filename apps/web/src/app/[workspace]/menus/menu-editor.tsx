"use client";

import { menuDraftSchema, type MenuSource } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import type { getMenu } from "@/lib/api";
import { browserApi, unwrap } from "@/lib/auth-client";
import { useWritableFacilities } from "@/lib/facilities";
import { useWorkspace } from "@/lib/workspace-store";

type Option = MenuSource & { label: string };
type Dish = { key: number; id?: string | null | undefined; name: string; sources: Option[] };
const menuApi = () => browserApi().v1.workspaces[":slug"].menus;

export function MenuEditLink({ href, children }: { href: string; children: ReactNode }) {
  const { can } = useWorkspace();
  if (!can("menus", "write")) return null;
  return (
    <Button asChild variant="outline">
      <Link href={href}>{children}</Link>
    </Button>
  );
}

function SourcePicker({ slug, onAdd }: { slug: string; onAdd: (option: Option) => void }) {
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<Option[]>();
  const [selection, setSelection] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function search() {
    setLoading(true);
    setError("");
    try {
      const result = await unwrap(menuApi().sources.$get({ param: { slug }, query: { q: query } }));
      setOptions(result.options);
      setSelection("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load sources");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="space-y-2">
      <label className="block">
        Find a food item or approved recipe
        <Input
          value={query}
          maxLength={160}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (!loading) void search();
            }
          }}
        />
      </label>
      <Button type="button" variant="outline" disabled={loading} onClick={search}>
        Search sources
      </Button>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {options &&
        (options.length ? (
          <div className="flex flex-wrap items-end gap-2">
            <label className="block">
              Search results
              <select
                className="ml-2 max-w-full rounded border bg-background p-2"
                value={selection}
                onChange={(e) => setSelection(e.target.value)}
              >
                <option value="">Select a source</option>
                {options.map((option, index) => (
                  <option key={`${option.kind}:${option.id}`} value={index}>
                    {option.label} ({option.kind === "item" ? "food item" : "recipe"})
                  </option>
                ))}
              </select>
            </label>
            <Button
              type="button"
              variant="outline"
              disabled={!selection}
              onClick={() => {
                const option = options[Number(selection)];
                if (option) onAdd(option);
                setSelection("");
              }}
            >
              Add source
            </Button>
          </div>
        ) : (
          <p>No matching sources.</p>
        ))}
    </div>
  );
}

export function MenuEditor({ slug, data }: { slug: string; data?: Awaited<ReturnType<typeof getMenu>> }) {
  const router = useRouter();
  const menu = data?.menu;
  const offered = useWritableFacilities("menus");
  const retained = menu?.outlets.filter((o) => !offered.some((f) => f.id === o.id)) ?? [];
  const nextKey = useRef(menu?.dishes.length ?? 1);
  const [dishes, setDishes] = useState<Dish[]>(
    () =>
      menu?.dishes.map((dish, key) => ({
        key,
        id: dish.id,
        name: dish.name,
        sources: dish.sources.map((source, index) => ({
          ...source,
          label: data?.matrix[key]?.provenance[index]?.label ?? "Unavailable source",
        })),
      })) ?? [{ key: 0, id: null, name: "", sources: [] }],
  );
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  function update(key: number, edit: (dish: Dish) => Dish) {
    setDishes((current) => current.map((dish) => (dish.key === key ? edit(dish) : dish)));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const parsed = menuDraftSchema.safeParse({
      name: fields.get("name"),
      facilityIds: offered.length
        ? [...fields.getAll("facilityId"), ...retained.map((o) => o.id)]
        : undefined,
      archived: fields.has("archived"),
      dishes,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Check the menu fields");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const api = menuApi();
      const result = await unwrap(
        menu
          ? api[":id"].$put({
              param: { slug, id: menu.id },
              json: { ...parsed.data, revision: menu.revision },
            })
          : api.$post({ param: { slug }, json: parsed.data }),
      );
      router.push(`/${slug}/menus/${result.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to save menu");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="workspace-content max-w-4xl space-y-4 py-8">
      <Link className="underline" href={menu ? `/${slug}/menus/${menu.id}` : `/${slug}/menus`}>
        Back to {menu ? "matrix" : "menus"}
      </Link>
      <h1 className="text-xl font-semibold">{menu ? "Edit menu" : "Create menu"}</h1>
      <form className="space-y-4" onSubmit={save}>
        <label className="block">
          Menu name
          <Input required name="name" maxLength={160} defaultValue={menu?.name} />
        </label>
        {menu && (
          <label className="flex items-center gap-2">
            <input type="checkbox" name="archived" defaultChecked={menu.archived} /> Archive menu
          </label>
        )}
        {offered.length > 0 && (
          <fieldset className="space-y-1">
            <legend>Served at</legend>
            {retained.map((o) => (
              <p key={o.id} className="text-muted-foreground">
                {o.name} (read only)
              </p>
            ))}
            {offered.map((f) => (
              <label key={f.id} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="facilityId"
                  value={f.id}
                  defaultChecked={menu?.outlets.some((o) => o.id === f.id)}
                />
                {f.name}
              </label>
            ))}
          </fieldset>
        )}
        {dishes.map((dish) => (
          <section key={dish.key} className="space-y-3 rounded-md border p-4">
            <label className="block">
              Dish name
              <Input
                required
                value={dish.name}
                maxLength={160}
                onChange={(e) => update(dish.key, (row) => ({ ...row, name: e.target.value }))}
              />
            </label>
            <ul className="space-y-1">
              {dish.sources.map((source) => (
                <li key={`${source.kind}:${source.id}`} className="flex items-center gap-3">
                  {source.label}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove ${source.label}`}
                    onClick={() =>
                      update(dish.key, (row) => ({
                        ...row,
                        sources: row.sources.filter(
                          (item) => item.id !== source.id || item.kind !== source.kind,
                        ),
                      }))
                    }
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
            {dish.sources.length < 20 && (
              <SourcePicker
                slug={slug}
                onAdd={(source) =>
                  update(dish.key, (row) =>
                    row.sources.some((item) => item.kind === source.kind && item.id === source.id)
                      ? row
                      : { ...row, sources: [...row.sources, source] },
                  )
                }
              />
            )}
            {dishes.length > 1 && (
              <Button
                type="button"
                variant="outline"
                onClick={() => setDishes((rows) => rows.filter(({ key }) => key !== dish.key))}
              >
                Remove dish
              </Button>
            )}
          </section>
        ))}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={dishes.length >= 100}
            onClick={() => {
              const key = nextKey.current++;
              setDishes((rows) => [...rows, { key, id: null, name: "", sources: [] }]);
            }}
          >
            Add dish
          </Button>
          <Button type="submit" disabled={saving}>
            Save menu
          </Button>
        </div>
      </form>
    </main>
  );
}
