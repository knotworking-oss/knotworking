"use client";

import { formatMoney, type ExpenseLineInput, type ExpenseSettings } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Plus } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ExpenseStatusBadge } from "@/components/expense-status";
import { RecordAttachments } from "@/components/record-attachments";
import type { ExpenseClaimDetail } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { printDate, printDateTime } from "@/lib/print";
import { useWorkspace } from "@/lib/workspace-store";
import { ExpenseAccounting } from "./expense-accounting";
import { ExpenseLineEditor, type ExpenseProjectOption } from "./line-editor";

export function ExpenseDetail({
  detail,
  settings,
  today,
  projects,
}: {
  detail: ExpenseClaimDetail;
  settings: ExpenseSettings;
  today: string;
  projects?: ExpenseProjectOption[];
}) {
  const { claim, lines } = detail;
  const { slug, can, viewer, idx } = useWorkspace();
  const router = useRouter();
  const endpoint = () => browserApi().v1.workspaces[":slug"].expenses.claims[":id"];
  const param = { slug, id: claim.id };
  const revision = { revision: claim.revision };
  const [editingLine, setEditingLine] = useState<{ id: string; revision: string } | null>(null);
  const [renameRevision, setRenameRevision] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [pending, start] = useTransition();
  const own = claim.claimantId === viewer.id;
  const editable = own && claim.status === "draft" && can("expenses", "write");
  const manage = can("expenses", "manage");
  const reviewable = manage && !own && claim.status === "submitted";
  const canPay = manage && claim.status === "approved";
  const canPrepare =
    manage &&
    can("accounting", "manage") &&
    (viewer.role === "owner" || viewer.role === "admin") &&
    (claim.status === "approved" || claim.status === "paid");
  const money = (amount: string) => formatMoney(Number(amount), claim.currency);
  const date = (value: string) => printDateTime(value, idx.boot.workspace.timeZone);
  const name = (id: string | null) => (id && idx.users.get(id)?.name) || "Former member";

  const run = (action: () => Promise<unknown>, onSuccess?: () => void) => {
    setError("");
    start(async () => {
      try {
        await action();
        onSuccess?.();
        router.refresh();
      } catch (error) {
        setError(errorMessage(error));
      }
    });
  };

  const saveLine = (input: ExpenseLineInput) => {
    if (!editingLine) return;
    const { id: lineId, revision } = editingLine;
    const json = { revision, line: input };
    run(
      () =>
        lineId === "new"
          ? unwrap(endpoint().lines.$post({ param, json }))
          : unwrap(endpoint().lines[":lineId"].$put({ param: { ...param, lineId }, json })),
      () => setEditingLine(null),
    );
  };

  const editor = (line?: ExpenseClaimDetail["lines"][number]) => (
    <ExpenseLineEditor
      key={line?.id ?? "new"}
      {...(line ? { line } : {})}
      settings={settings}
      currency={claim.currency}
      today={today}
      projects={projects}
      pending={pending}
      onSave={saveLine}
      onCancel={() => setEditingLine(null)}
    />
  );

  return (
    <article className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold">{claim.title}</h1>
            <ExpenseStatusBadge status={claim.status} />
          </div>
          <p className="text-sm text-muted-foreground">
            {claim.claimantName} · {claim.currency}
          </p>
        </div>
        <div className="text-right">
          <div className="text-sm text-muted-foreground">Claim total</div>
          <div className="text-xl font-semibold tabular-nums">{money(claim.gross)}</div>
        </div>
      </header>

      {editable &&
        (renameRevision ? (
          <form
            className="flex max-w-lg flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const title = String(new FormData(e.currentTarget).get("title") ?? "").trim();
              if (!title) {
                setError("Enter a title.");
                return;
              }
              run(
                () => unwrap(endpoint().$patch({ param, json: { revision: renameRevision, title } })),
                () => setRenameRevision(null),
              );
            }}
          >
            <label className="grid flex-1 gap-1 text-sm">
              Title <Input name="title" required maxLength={100} defaultValue={claim.title} />
            </label>
            <Button disabled={pending} size="sm">
              Save title
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setRenameRevision(null)}>
              Cancel
            </Button>
          </form>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setRenameRevision(claim.revision)}>
            Edit title
          </Button>
        ))}

      {claim.submittedAt && (
        <dl className="grid gap-3 rounded-lg border p-4 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-muted-foreground">Submitted</dt>
            <dd>{date(claim.submittedAt)}</dd>
          </div>
          {claim.reviewedAt && (
            <div>
              <dt className="text-muted-foreground">Reviewed</dt>
              <dd>
                {name(claim.reviewedBy)} · {date(claim.reviewedAt)}
              </dd>
            </div>
          )}
          {claim.paidAt && (
            <div>
              <dt className="text-muted-foreground">Payment recorded</dt>
              <dd>
                {name(claim.paidBy)} · {date(claim.paidAt)}
              </dd>
              <dd className="break-all">{claim.paymentReference}</dd>
            </div>
          )}
          {claim.rejectionReason && (
            <div className="sm:col-span-3">
              <dt className="text-muted-foreground">Rejection reason</dt>
              <dd className="break-words">{claim.rejectionReason}</dd>
            </div>
          )}
        </dl>
      )}

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-semibold">Expense lines</h2>
          {editable && settings.categories.length > 0 && (
            <Button
              size="sm"
              variant="outline"
              disabled={pending || editingLine !== null || lines.length >= 100}
              onClick={() => setEditingLine({ id: "new", revision: claim.revision })}
            >
              <Plus /> Add line
            </Button>
          )}
        </div>
        {editable && !settings.categories.length && (
          <p className="text-sm text-muted-foreground">
            {manage ? (
              <Link className="underline" href={`/${slug}/expenses/settings`}>
                Add a category in Expense settings to enter lines.
              </Link>
            ) : (
              "Ask an Expenses manager to set up categories."
            )}
          </p>
        )}
        {editingLine?.id === "new" && editable && editor()}
        {!lines.length && (
          <p className="rounded-lg border p-4 text-sm text-muted-foreground">This claim has no lines yet.</p>
        )}
        {lines.map((line) => (
          <section key={line.id} className="space-y-3 rounded-lg border p-4">
            {editingLine?.id === line.id && editable ? (
              editor(line)
            ) : (
              <>
                <div className="flex flex-wrap justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="font-medium break-words">{line.description}</h3>
                    <p className="text-sm text-muted-foreground">
                      {printDate(line.date)} · {line.categoryName}
                    </p>
                  </div>
                  <div className="text-sm tabular-nums">
                    {money(line.amount)} + {money(line.tax)} tax
                  </div>
                </div>
                {line.vehicle && (
                  <p className="text-sm text-muted-foreground">
                    {line.vehicle} · {Number(line.distance)} {line.mileageUnit} ×{" "}
                    {money(line.mileageRate ?? "0")}
                  </p>
                )}
                <div className="flex flex-wrap gap-x-4 text-sm">
                  {line.projectId && (
                    <Link className="underline" href={`/${slug}/projects/${line.projectId}`}>
                      {projects?.find(({ id }) => id === line.projectId)?.name ?? "Project"}
                    </Link>
                  )}
                  {line.customerId && (
                    <Link className="underline" href={`/${slug}/customers/${line.customerId}`}>
                      Customer
                    </Link>
                  )}
                </div>
                {editable && (
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={pending || editingLine !== null}
                      onClick={() => setEditingLine({ id: line.id, revision: claim.revision })}
                    >
                      Edit line
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending}
                      onClick={() =>
                        run(() =>
                          unwrap(
                            endpoint().lines[":lineId"].$delete({
                              param: { ...param, lineId: line.id },
                              query: revision,
                            }),
                          ),
                        )
                      }
                    >
                      Remove line
                    </Button>
                  </div>
                )}
              </>
            )}
            <RecordAttachments
              entityType="expense_line"
              entityId={line.id}
              readOnly={!editable}
              expenseClaimId={claim.id}
            />
          </section>
        ))}
      </section>

      {error && (
        <p className="rounded-md border border-destructive/50 p-3 text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      {editable && (
        <div className="space-y-2">
          <Button
            disabled={pending || !lines.length || editingLine !== null || renameRevision !== null}
            onClick={() => run(() => unwrap(endpoint().submit.$post({ param, json: revision })))}
          >
            Submit for review
          </Button>
          <p className="text-sm text-muted-foreground">Submitting locks the claim and its receipts.</p>
        </div>
      )}
      {reviewable && (
        <section className="space-y-3 rounded-lg border p-4">
          <h2 className="font-semibold">Review claim</h2>
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              const reason = String(new FormData(e.currentTarget).get("reason") ?? "").trim();
              if (!reason) {
                setError("Enter a rejection reason.");
                return;
              }
              run(() =>
                unwrap(
                  endpoint().review.$post({ param, json: { ...revision, decision: "rejected", reason } }),
                ),
              );
            }}
          >
            <label className="grid max-w-lg gap-1 text-sm">
              Reason for rejection <Input name="reason" maxLength={200} />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={pending}
                onClick={() =>
                  run(() =>
                    unwrap(endpoint().review.$post({ param, json: { ...revision, decision: "approved" } })),
                  )
                }
              >
                Approve claim
              </Button>
              <Button variant="destructive" disabled={pending}>
                Reject claim
              </Button>
            </div>
          </form>
        </section>
      )}
      {canPay && (
        <form
          className="space-y-3 rounded-lg border p-4"
          onSubmit={(e) => {
            e.preventDefault();
            const paymentReference = String(
              new FormData(e.currentTarget).get("paymentReference") ?? "",
            ).trim();
            if (!paymentReference) {
              setError("Enter a payment reference.");
              return;
            }
            run(() => unwrap(endpoint().pay.$post({ param, json: { ...revision, paymentReference } })));
          }}
        >
          <h2 className="font-semibold">Record payment</h2>
          <p className="text-sm text-muted-foreground">
            Record the reference after reimbursing the claimant.
          </p>
          <label className="grid max-w-lg gap-1 text-sm">
            Payment reference <Input required name="paymentReference" maxLength={100} />
          </label>
          <Button disabled={pending}>Mark paid</Button>
        </form>
      )}
      {canPrepare && <ExpenseAccounting slug={slug} claimId={claim.id} lines={lines} />}
    </article>
  );
}
