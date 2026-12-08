import { requireModule } from "@/lib/api";

export default async function ExpensesLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspace: string }>;
}) {
  const { workspace } = await params;
  await requireModule(workspace, "expenses");
  return children;
}
