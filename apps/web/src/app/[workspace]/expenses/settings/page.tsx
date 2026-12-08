import { PageHeader } from "@/components/page-header";
import { getBootstrap, getExpenseSettings, requireModule } from "@/lib/api";
import { ExpenseSettingsEditor } from "./settings-editor";

export default async function ExpenseSettingsPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  await requireModule(slug, "expenses", "manage");
  const [settings, boot] = await Promise.all([getExpenseSettings(slug), getBootstrap(slug)]);
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">Expense settings</h1>
      </PageHeader>
      <main className="workspace-content flex-1 overflow-y-auto py-6">
        <ExpenseSettingsEditor
          key={settings.revision ?? "initial"}
          initial={settings}
          currency={boot.workspace.currency}
        />
      </main>
    </>
  );
}
