import { contractStatusLabels, contractTypeLabels, formatMoney } from "@knotworking/core";
import { Card } from "@knotworking/ui/components/card";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { RecordAttachments } from "@/components/record-attachments";
import { canReadModule, getBootstrap, getContract, getSuppliers } from "@/lib/api";
import { formatLongDate } from "@/lib/format";
import { printDateTime } from "@/lib/print";
import { ContractStatusBadge } from "@/components/contract-status";
import { ContractActions, ContractEditor } from "../contract-controls";

export const metadata: Metadata = { title: "Contract" };

export default async function ContractPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const [c, boot, canItems] = await Promise.all([
    getContract(slug, id),
    getBootstrap(slug),
    canReadModule(slug, "items"),
  ]);
  const suppliers = canItems ? (await getSuppliers(slug)).suppliers : null;
  const name = (userId: string | null) => boot.users.find((u) => u.id === userId)?.name ?? "No one";
  const zone = boot.workspace.timeZone;
  const date = (value: string | null) => (value ? formatLongDate(value) : "Not set");
  return (
    <>
      <PageHeader
        actions={
          <>
            <ContractEditor
              key={`edit-${c.revision}`}
              contract={c}
              suppliers={suppliers?.map((s) => ({ id: s.id, name: s.name, code: s.code })) ?? null}
            />
            <ContractActions key={`actions-${c.revision}`} contract={c} />
          </>
        }
      >
        <Link href={`/${slug}/contracts`} className="hover:underline">
          Contracts
        </Link>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <div className="flex flex-wrap items-start gap-3">
            <h1 className="text-xl font-semibold break-words">{c.title}</h1>
            <ContractStatusBadge status={c.status} />
          </div>
          <p className="text-sm text-muted-foreground">
            {c.reference} · {contractTypeLabels[c.type]} · Owner {name(c.ownerId)}
          </p>
          <Card className="gap-4 p-4 text-sm">
            <dl className="grid gap-4 sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">With</dt>
                {c.customer && (
                  <dd>
                    Customer{" "}
                    <Link
                      href={`/${slug}/customers?${new URLSearchParams({ q: c.customer.code })}`}
                      className="underline"
                    >
                      {c.customer.code} · {c.customer.name}
                    </Link>
                  </dd>
                )}
                {c.supplier && (
                  <dd>
                    Supplier{" "}
                    <Link href={`/${slug}/suppliers/${c.supplier.id}`} className="underline">
                      {c.supplier.name}
                    </Link>
                  </dd>
                )}
                {((c.customerId && !c.customer) || (c.supplierId && !c.supplier)) && (
                  <dd className="text-muted-foreground">
                    A linked party is in a module you can&apos;t open.
                  </dd>
                )}
                {c.partyName && <dd>{c.partyName}</dd>}
              </div>
              <div>
                <dt className="text-muted-foreground">Value</dt>
                <dd className="tabular-nums">
                  {c.value === null ? "Not set" : formatMoney(c.value, c.currency)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Term</dt>
                <dd>
                  {date(c.startDate)} to {c.endDate ? date(c.endDate) : "open-ended"}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Notice</dt>
                <dd>
                  {c.noticePeriodDays === null
                    ? "No notice period"
                    : `${c.noticePeriodDays} days${c.noticeDeadline ? `: give notice by ${date(c.noticeDeadline)}` : ""}`}
                </dd>
                <dd className="text-muted-foreground">
                  {c.autoRenew ? "Renews automatically unless notice is given" : "Does not renew by itself"}
                </dd>
              </div>
              {c.recordStatus === "terminated" && (
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">Terminated</dt>
                  <dd>
                    Ends {date(c.terminatedOn)} · recorded{" "}
                    {c.terminatedAt ? printDateTime(c.terminatedAt, zone) : ""} by {name(c.terminatedBy)}
                  </dd>
                  {c.terminationReason && (
                    <dd className="break-words whitespace-pre-wrap">{c.terminationReason}</dd>
                  )}
                </div>
              )}
              {c.recordStatus === "renewed" && (
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">Renewed</dt>
                  <dd>
                    {c.renewedAt ? printDateTime(c.renewedAt, zone) : ""} by {name(c.renewedBy)}
                    {c.renewedById && (
                      <>
                        {" "}
                        ·{" "}
                        <Link href={`/${slug}/contracts/${c.renewedById}`} className="underline">
                          next term
                        </Link>
                      </>
                    )}
                  </dd>
                </div>
              )}
            </dl>
            {c.notes && <p className="break-words whitespace-pre-wrap">{c.notes}</p>}
          </Card>
          {c.terms.length > 1 && (
            <section className="space-y-2">
              <h2 className="font-medium">Terms</h2>
              <ol className="divide-y rounded-lg border text-sm">
                {c.terms.map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                    {t.id === c.id ? (
                      <span className="font-medium">{t.reference} (this term)</span>
                    ) : (
                      <Link href={`/${slug}/contracts/${t.id}`} className="underline">
                        {t.reference}
                      </Link>
                    )}
                    <span className="text-muted-foreground">
                      {date(t.startDate)} to {t.endDate ? date(t.endDate) : "open-ended"}
                      {t.value !== null ? ` · ${formatMoney(t.value, t.currency)}` : ""} ·{" "}
                      {contractStatusLabels[t.status]}
                    </span>
                  </li>
                ))}
              </ol>
            </section>
          )}
          <RecordAttachments key={c.recordStatus} entityType="contract" entityId={c.id} />
        </div>
      </div>
    </>
  );
}
