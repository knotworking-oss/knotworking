"use client";

import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { useState, useTransition } from "react";
import type { ExpenseClaimDetail, getAccountingConnection, getAccountingConnections } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";

type Connections = Awaited<ReturnType<typeof getAccountingConnections>>;
type ConnectionDetail = Awaited<ReturnType<typeof getAccountingConnection>>;

export function ExpenseAccounting({
  slug,
  claimId,
  lines,
}: {
  slug: string;
  claimId: string;
  lines: ExpenseClaimDetail["lines"];
}) {
  const [connections, setConnections] = useState<Connections>();
  const [selected, setSelected] = useState("");
  const [connection, setConnection] = useState<ConnectionDetail>();
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [pending, start] = useTransition();
  const api = () => browserApi().v1.workspaces[":slug"];
  const run = (action: () => Promise<void>) => {
    setError("");
    start(async () => {
      try {
        await action();
      } catch (error) {
        setError(errorMessage(error));
      }
    });
  };
  const available = connections?.connections.filter(
    (row) => !row.disabled && row.companyId && row.provider !== "xero",
  );
  const mappings = connection?.mappings.filter((row) => row.enabled) ?? [];
  const tax = mappings.filter((row) => row.kind === "tax");
  const missing = lines.some(
    (line) => !mappings.some((row) => row.kind === "account" && row.localReference === line.accountCode),
  );
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h2 className="font-semibold">Accounting</h2>
      {connections === undefined ? (
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() =>
            run(async () => {
              setConnections(await unwrap(api().accounting.connections.$get({ param: { slug }, query: {} })));
            })
          }
        >
          Prepare accounting posting
        </Button>
      ) : (
        <>
          {available?.length ? (
            <label className="grid max-w-lg gap-1 text-sm">
              Connection
              <select
                className="h-9 rounded-md border bg-background px-2"
                value={selected}
                disabled={pending}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelected(id);
                  setConnection(undefined);
                  setResult("");
                  if (id)
                    run(async () =>
                      setConnection(
                        await unwrap(api().accounting.connections[":id"].$get({ param: { slug, id } })),
                      ),
                    );
                }}
              >
                <option value="">Choose connection</option>
                {available.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="text-sm text-muted-foreground">
              Set up an enabled connection for employee expense claims. The current Xero connection supports
              invoices and credit notes.
            </p>
          )}
          {connection && (
            <form
              key={selected}
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                run(async () => {
                  const { state } = await unwrap(
                    api().expenses.claims[":id"].accounting.$post({
                      param: { slug, id: claimId },
                      json: {
                        connectionId: connection.connection.id,
                        connectionRevision: connection.connection.revision,
                        taxKeys: Object.fromEntries(
                          lines.map((line) => [line.id, String(data.get(line.id) ?? "")]),
                        ),
                        reason: String(data.get("reason") ?? ""),
                      },
                    }),
                  );
                  setResult(`Accounting posting status: ${state}.`);
                });
              }}
            >
              {missing && (
                <p className="text-sm text-muted-foreground">
                  Add account mappings for all listed accounting codes before preparing the claim.
                </p>
              )}
              {lines.map((line) => (
                <label key={line.id} className="grid max-w-lg gap-1 text-sm">
                  {line.description} · Account {line.accountCode} · Tax {Number(line.tax)}
                  <select
                    name={line.id}
                    className="h-9 rounded-md border bg-background px-2"
                    required
                    defaultValue=""
                  >
                    <option value="">Choose reviewed tax key</option>
                    {tax.map((row) => (
                      <option key={row.id} value={row.localReference}>
                        {row.localLabel}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
              <label className="grid max-w-lg gap-1 text-sm">
                Review note <Input name="reason" required maxLength={200} />
              </label>
              <Button size="sm" disabled={pending || missing || !tax.length}>
                Queue posting
              </Button>
            </form>
          )}
          <Link className="block text-sm underline" href={`/${slug}/settings/accounting`}>
            Open accounting connections and queue
          </Link>
        </>
      )}
      {result && (
        <p className="text-sm" role="status">
          {result}
        </p>
      )}
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
