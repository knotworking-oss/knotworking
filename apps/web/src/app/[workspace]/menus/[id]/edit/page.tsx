import { getMenu, requireModule } from "@/lib/api";
import { MenuEditor } from "../../menu-editor";

export default async function EditMenuPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  await requireModule(slug, "menus", "write");
  const data = await getMenu(slug, id);
  return <MenuEditor key={data.menu.revision} slug={slug} data={data} />;
}
