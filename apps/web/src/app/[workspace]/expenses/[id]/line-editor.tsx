"use client";

import {
  currencyDigits,
  expenseLineSchema,
  type ExpenseLineInput,
  type ExpenseSettings,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { useEffect, useState } from "react";
import type { ExpenseClaimDetail } from "@/lib/api";
import { browserApi, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

type Line = ExpenseClaimDetail["lines"][number];
export type ExpenseProjectOption = { id: string; name: string };
const selectClass = "h-9 min-w-0 rounded-md border bg-background px-2";

function ExpenseCustomerSelect({ slug, initial }: { slug: string; initial?: string | null }) {
  const [query, setQuery] = useState("");
  const [choice, setChoice] = useState(initial ?? "");
  const [options, setOptions] = useState<ExpenseProjectOption[]>([]);
  const [selected, setSelected] = useState<ExpenseProjectOption>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const { customers } = await unwrap(
          browserApi().v1.workspaces[":slug"].customers.$get(
            {
              param: { slug },
              query: { ...(query.trim() ? { q: query.trim() } : {}), limit: "30" },
            },
            { init: { signal: abort.signal } },
          ),
        );
        if (!abort.signal.aborted) {
          setOptions(customers);
          setFailed(false);
        }
      } catch {
        if (!abort.signal.aborted) setFailed(true);
      }
    }, 200);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [slug, query]);
  return (
    <div className="grid gap-2">
      <label className="grid gap-1 text-sm">
        Find customer{" "}
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          maxLength={200}
          placeholder="Search by name or code"
        />
      </label>
      <label className="grid gap-1 text-sm">
        Customer
        <select
          className={selectClass}
          name="customerId"
          value={choice}
          onChange={(e) => {
            setChoice(e.target.value);
            setSelected(options.find((value) => value.id === e.target.value));
          }}
        >
          <option value="">No customer</option>
          {choice && !options.some(({ id }) => id === choice) && (
            <option value={choice}>{selected?.name ?? "Current customer"}</option>
          )}
          {options.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      {failed && (
        <p className="text-sm text-destructive" role="alert">
          Customers could not be loaded.
        </p>
      )}
    </div>
  );
}

export function ExpenseLineEditor({
  line,
  settings,
  currency,
  today,
  projects,
  pending,
  onSave,
  onCancel,
}: {
  line?: Line;
  settings: ExpenseSettings;
  currency: string;
  today: string;
  projects?: ExpenseProjectOption[];
  pending: boolean;
  onSave: (line: ExpenseLineInput) => void;
  onCancel: () => void;
}) {
  const { slug, can } = useWorkspace();
  const allowCustomer = can("customers");
  const [kind, setKind] = useState<ExpenseLineInput["kind"]>(line?.kind ?? "expense");
  const [vehicle, setVehicle] = useState(line?.vehicle ?? "");
  const [error, setError] = useState("");
  const rates = settings.mileageRates.filter((rate) => rate.currency === currency);
  const selectedRate = rates.find((rate) => rate.vehicle === vehicle);
  const digits = currencyDigits(currency);
  return (
    <form
      className="space-y-4 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.currentTarget));
        const base = {
          date: data.date,
          categoryId: data.categoryId,
          description: data.description,
          ...(projects && Object.hasOwn(data, "projectId") ? { projectId: data.projectId || null } : {}),
          ...(allowCustomer ? { customerId: data.customerId || null } : {}),
        };
        const parsed = expenseLineSchema.safeParse(
          kind === "expense"
            ? { ...base, kind, amount: data.amount, ...(data.tax ? { tax: data.tax } : {}) }
            : { ...base, kind, vehicle, distance: data.distance },
        );
        if (!parsed.success) {
          setError(parsed.error.issues[0]!.message);
          return;
        }
        setError("");
        onSave(parsed.data);
      }}
    >
      <h2 className="font-semibold">{line ? "Edit line" : "Add expense line"}</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">
          Type
          <select
            className={selectClass}
            value={kind}
            onChange={(e) => setKind(e.target.value === "mileage" ? "mileage" : "expense")}
          >
            <option value="expense">Expense</option>
            <option value="mileage">Mileage</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Date <Input required type="date" name="date" defaultValue={line?.date ?? today} />
        </label>
        <label className="grid gap-1 text-sm">
          Category
          <select className={selectClass} name="categoryId" defaultValue={line?.categoryId ?? ""} required>
            <option value="" disabled>
              Choose category
            </option>
            {settings.categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name} · {category.taxRate}% tax
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          Description <Input required name="description" maxLength={200} defaultValue={line?.description} />
        </label>
        {kind === "expense" ? (
          <>
            <label className="grid gap-1 text-sm">
              Net amount ({currency}){" "}
              <Input
                required
                name="amount"
                inputMode="decimal"
                defaultValue={line?.kind === "expense" ? Number(line.amount).toFixed(digits) : ""}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Tax ({currency}){" "}
              <Input
                name="tax"
                inputMode="decimal"
                placeholder="Use the category default"
                defaultValue={line?.kind === "expense" ? Number(line.tax).toFixed(digits) : ""}
              />
            </label>
          </>
        ) : (
          <>
            <label className="grid gap-1 text-sm">
              Vehicle
              <select
                className={selectClass}
                value={vehicle}
                onChange={(e) => setVehicle(e.target.value)}
                required
              >
                <option value="">Choose vehicle</option>
                {rates.map((rate) => (
                  <option key={rate.vehicle} value={rate.vehicle}>
                    {rate.vehicle} · {rate.rate} {currency}/{rate.unit}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              Distance {selectedRate ? `(${selectedRate.unit})` : ""}{" "}
              <Input
                required
                inputMode="decimal"
                name="distance"
                defaultValue={line?.distance ? String(Number(line.distance)) : ""}
              />
            </label>
            {!rates.length && (
              <p className="text-sm text-muted-foreground sm:col-span-2">
                Set a mileage rate in {currency} in Expense settings.
              </p>
            )}
          </>
        )}
        {projects && (
          <label className="grid content-start gap-1 text-sm">
            Project
            <select className={selectClass} name="projectId" defaultValue={line?.projectId ?? ""}>
              <option value="">No project</option>
              {line?.projectId && !projects.some(({ id }) => id === line.projectId) && (
                <option value={line.projectId} disabled>
                  Archived project
                </option>
              )}
              {projects.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        {allowCustomer && <ExpenseCustomerSelect slug={slug} initial={line?.customerId} />}
      </div>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button disabled={pending || !settings.categories.length || (kind === "mileage" && !rates.length)}>
          Save line
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
