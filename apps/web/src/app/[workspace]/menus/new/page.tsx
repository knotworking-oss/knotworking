import { requireModule } from "@/lib/api";
import { MenuEditor } from "../menu-editor";

export default async function NewMenuPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  await requireModule(slug, "menus", "write");
  return <MenuEditor slug={slug} />;
}
