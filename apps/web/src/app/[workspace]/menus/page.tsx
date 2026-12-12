import Link from "next/link";
import { getMenus } from "@/lib/api";
import { MenuEditLink } from "./menu-editor";

export default async function MenusPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ offset?: string }>;
}) {
  const [{ workspace: slug }, query] = await Promise.all([params, searchParams]);
  const offset = /^\d{1,6}$/.test(query.offset ?? "") ? Number(query.offset) : 0;
  const { menus, nextOffset } = await getMenus(slug, String(offset));
  const base = `/${slug}/menus`;
  return (
    <main className="workspace-content space-y-5 py-8">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">Menus</h1>
        <MenuEditLink href={`${base}/new`}>Create menu</MenuEditLink>
      </header>
      {menus.length === 0 && <p>No menus on this page.</p>}
      <ul className="divide-y rounded-md border">
        {menus.map((menu) => (
          <li key={menu.id}>
            <Link className="block px-4 py-3 hover:bg-muted" href={`${base}/${menu.id}`}>
              {menu.name}
              {menu.archived && " (archived)"}
              {menu.outlets.length > 0 && (
                <span className="block text-sm text-muted-foreground">
                  {menu.outlets.map((o) => o.name).join(" · ")}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
      {offset > 0 && (
        <Link className="mr-4 underline" href={`${base}?offset=${Math.max(0, offset - 50)}`}>
          Previous
        </Link>
      )}
      {nextOffset !== null && (
        <Link className="underline" href={`${base}?offset=${nextOffset}`}>
          Next
        </Link>
      )}
    </main>
  );
}
