"use client";

import { expenseSettingsSchema, newId, type ExpenseSettings } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

export function ExpenseSettingsEditor({
  initial,
  currency,
}: {
  initial: { settings: ExpenseSettings; revision: string | null };
  currency: string;
}) {
  const { slug } = useWorkspace();
  const router = useRouter();
  const [settings, setSettings] = useState(initial.settings);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const update = <K extends keyof ExpenseSettings>(key: K, rows: ExpenseSettings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: rows }));
  };
  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        setError("");
        const result = expenseSettingsSchema.safeParse(settings);
        if (!result.success) {
          setError(result.error.issues[0]!.message);
          return;
        }
        start(async () => {
          try {
            await unwrap(
              browserApi().v1.workspaces[":slug"].expenses.settings.$put({
                param: { slug },
                json: { revision: initial.revision, settings: result.data },
              }),
            );
            toast.success("Expense settings saved");
            router.refresh();
          } catch (error) {
            setError(errorMessage(error));
          }
        });
      }}
    >
      <fieldset disabled={pending} className="space-y-3 rounded-lg border p-4">
        <legend className="px-1 text-sm font-semibold">Categories</legend>
        <p className="text-sm text-muted-foreground">
          Set the default tax percentage and local accounting key for new lines.
        </p>
        {settings.categories.map((category, index) => {
          const patch = (change: Partial<typeof category>) =>
            update(
              "categories",
              settings.categories.map((row, i) => (i === index ? { ...row, ...change } : row)),
            );
          return (
            <div key={category.id} className="grid items-end gap-2 sm:grid-cols-[2fr_1fr_1fr_auto]">
              <label className="grid gap-1 text-sm">
                Category{" "}
                <Input
                  required
                  value={category.name}
                  maxLength={100}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </label>
              <label className="grid gap-1 text-sm">
                Default tax (%){" "}
                <Input
                  required
                  inputMode="decimal"
                  value={category.taxRate}
                  onChange={(e) => patch({ taxRate: e.target.value })}
                />
              </label>
              <label className="grid gap-1 text-sm">
                Accounting code{" "}
                <Input
                  required
                  value={category.accountCode}
                  maxLength={100}
                  onChange={(e) => patch({ accountCode: e.target.value })}
                />
              </label>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove category ${category.name || index + 1}`}
                onClick={() =>
                  update(
                    "categories",
                    settings.categories.filter((_, i) => i !== index),
                  )
                }
              >
                <Trash2 />
              </Button>
            </div>
          );
        })}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={settings.categories.length >= 100}
          onClick={() =>
            update("categories", [
              ...settings.categories,
              { id: newId(), name: "", taxRate: "0", accountCode: "" },
            ])
          }
        >
          <Plus /> Add category
        </Button>
      </fieldset>
      <fieldset disabled={pending} className="space-y-3 rounded-lg border p-4">
        <legend className="px-1 text-sm font-semibold">Mileage rates</legend>
        <p className="text-sm text-muted-foreground">
          Enter one rate per vehicle type in the currency used for its mileage claims.
        </p>
        {settings.mileageRates.map((rate, index) => {
          const patch = (change: Partial<typeof rate>) =>
            update(
              "mileageRates",
              settings.mileageRates.map((row, i) => (i === index ? { ...row, ...change } : row)),
            );
          return (
            <div key={index} className="grid items-end gap-2 sm:grid-cols-[2fr_1fr_1fr_1fr_auto]">
              <label className="grid gap-1 text-sm">
                Vehicle type{" "}
                <Input
                  required
                  maxLength={100}
                  value={rate.vehicle}
                  onChange={(e) => patch({ vehicle: e.target.value })}
                />
              </label>
              <label className="grid gap-1 text-sm">
                Distance unit
                <select
                  className="h-9 rounded-md border bg-background px-2"
                  value={rate.unit}
                  onChange={(e) => patch({ unit: e.target.value === "km" ? "km" : "mi" })}
                >
                  <option value="mi">Miles</option>
                  <option value="km">Kilometres</option>
                </select>
              </label>
              <label className="grid gap-1 text-sm">
                Rate{" "}
                <Input
                  required
                  inputMode="decimal"
                  value={rate.rate}
                  onChange={(e) => patch({ rate: e.target.value })}
                />
              </label>
              <label className="grid gap-1 text-sm">
                Currency{" "}
                <Input
                  required
                  maxLength={3}
                  value={rate.currency}
                  onChange={(e) => patch({ currency: e.target.value })}
                />
              </label>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remove rate for ${rate.vehicle || index + 1}`}
                onClick={() =>
                  update(
                    "mileageRates",
                    settings.mileageRates.filter((_, i) => i !== index),
                  )
                }
              >
                <Trash2 />
              </Button>
            </div>
          );
        })}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={settings.mileageRates.length >= 50}
          onClick={() =>
            update("mileageRates", [
              ...settings.mileageRates,
              { vehicle: "", unit: "mi", rate: "", currency },
            ])
          }
        >
          <Plus /> Add mileage rate
        </Button>
      </fieldset>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <Button disabled={pending}>Save expense settings</Button>
    </form>
  );
}
