"use client";

import {
  addDaysToIsoDate,
  contractCreateSchema,
  contractRenewSchema,
  contractTerminateSchema,
  contractTypeLabels,
  contractTypes,
  contractUpdateSchema,
  newId,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@knotworking/ui/components/dialog";
import { Field, FieldGroup, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import { useRouter } from "next/navigation";
import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import type { ContractDetail } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { SalesPicker } from "../sales/sales-picker";

const selectClass = "border-input bg-background h-9 rounded-md border px-2 text-sm";
const contractsApi = () => browserApi().v1.workspaces[":slug"].contracts;
const firstIssue = (issues: { message: string }[], fallback: string) => issues[0]?.message ?? fallback;

export type SupplierOption = { id: string; name: string; code: string | null };

/** Runs a contract call with a toast, refreshing the page on success. */
function useSubmit() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  async function run(call: () => Promise<unknown>, success: string, after?: () => void) {
    setPending(true);
    try {
      await call();
      after?.();
      router.refresh();
      toast.success(success);
      return true;
    } catch (error) {
      toast.error(errorMessage(error));
      return false;
    } finally {
      setPending(false);
    }
  }
  return { pending, run, router };
}

function FormDialog({
  open,
  onClose,
  title,
  description,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      {open && (
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          {children}
        </DialogContent>
      )}
    </Dialog>
  );
}

const optionalNumber = (value: FormDataEntryValue | null) => {
  const raw = String(value ?? "").trim();
  return raw === "" ? null : Number(raw);
};

/** Adds a contract to the register, or edits a draft or active term. */
export function ContractEditor({
  contract,
  suppliers,
}: {
  contract?: ContractDetail;
  /** Suppliers from Items, when the viewer can read it. */
  suppliers: SupplierOption[] | null;
}) {
  const { slug, can, viewer, idx } = useWorkspace();
  const [commandId, setCommandId] = useState<string | null>(null);
  const [customer, setCustomer] = useState({
    id: contract?.customerId ?? "",
    label: contract?.customer?.name ?? "",
  });
  const { pending, run, router } = useSubmit();
  if (viewer.role === "guest" || !can("contracts", "write")) return null;
  if (contract && contract.recordStatus !== "draft" && contract.recordStatus !== "active") return null;
  const canCustomers = can("customers", "read");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const supplierId = suppliers ? String(form.get("supplier") ?? "") || null : undefined;
    const fields = {
      title: form.get("title"),
      type: form.get("type"),
      partyName: form.get("partyName"),
      ownerId: form.get("owner") || null,
      startDate: form.get("startDate"),
      endDate: form.get("endDate") || null,
      autoRenew: form.get("autoRenew") === "on",
      noticePeriodDays: optionalNumber(form.get("notice")),
      value: optionalNumber(form.get("value")),
      currency: form.get("currency"),
      notes: form.get("notes"),
    };
    if (contract) {
      const parsed = contractUpdateSchema.safeParse({
        ...fields,
        expectedRevision: contract.revision,
        // Only send a link the viewer can see and changed: an unreadable link is left alone.
        ...(canCustomers && customer.id !== (contract.customerId ?? "")
          ? { customerId: customer.id || null }
          : {}),
        ...(supplierId !== undefined && supplierId !== contract.supplierId ? { supplierId } : {}),
      });
      if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the contract"));
      await run(
        () => unwrap(contractsApi()[":id"].$patch({ param: { slug, id: contract.id }, json: parsed.data })),
        "Contract saved",
        () => setCommandId(null),
      );
      return;
    }
    const parsed = contractCreateSchema.safeParse({
      ...fields,
      commandId,
      status: form.get("draft") === "on" ? "draft" : "active",
      customerId: customer.id || null,
      supplierId: supplierId ?? null,
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the contract"));
    let created: { id: string } | undefined;
    const ok = await run(
      async () => {
        created = await unwrap(contractsApi().$post({ param: { slug }, json: parsed.data }));
      },
      "Contract added",
      () => setCommandId(null),
    );
    if (ok && created) router.push(`/${slug}/contracts/${created.id}`);
  }

  return (
    <>
      <Button size="sm" variant={contract ? "outline" : "default"} onClick={() => setCommandId(newId())}>
        {contract ? "Edit" : "New contract"}
      </Button>
      <FormDialog
        open={commandId !== null}
        onClose={() => setCommandId(null)}
        title={contract ? `Edit ${contract.reference}` : "New contract"}
        description="Who it is with, the term, and when notice must be given."
      >
        <form onSubmit={submit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="contract-title">Title</FieldLabel>
              <Input
                id="contract-title"
                name="title"
                required
                maxLength={200}
                defaultValue={contract?.title}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="contract-type">Type</FieldLabel>
              <select
                id="contract-type"
                name="type"
                className={selectClass}
                defaultValue={contract?.type ?? "other"}
              >
                {contractTypes.map((type) => (
                  <option key={type} value={type}>
                    {contractTypeLabels[type]}
                  </option>
                ))}
              </select>
            </Field>
            {canCustomers && (
              <div className="space-y-1">
                <p className="text-sm font-medium">Customer (optional)</p>
                <SalesPicker
                  slug={slug}
                  kind="customers"
                  value={customer.id}
                  label={customer.label}
                  onChange={(id, label) => setCustomer({ id, label })}
                />
              </div>
            )}
            {suppliers && (
              <Field>
                <FieldLabel htmlFor="contract-supplier">Supplier (optional)</FieldLabel>
                <select
                  id="contract-supplier"
                  name="supplier"
                  className={selectClass}
                  defaultValue={contract?.supplierId ?? ""}
                >
                  <option value="">No supplier</option>
                  {suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code ? `${s.code} · ${s.name}` : s.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field>
              <FieldLabel htmlFor="contract-party">
                {canCustomers || suppliers ? "Other party, in words (optional)" : "Other party"}
              </FieldLabel>
              <Input
                id="contract-party"
                name="partyName"
                maxLength={200}
                defaultValue={contract?.partyName ?? ""}
              />
            </Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="contract-start">Start</FieldLabel>
                <Input
                  id="contract-start"
                  name="startDate"
                  type="date"
                  required
                  defaultValue={contract?.startDate ?? ""}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="contract-end">End (empty: open-ended)</FieldLabel>
                <Input id="contract-end" name="endDate" type="date" defaultValue={contract?.endDate ?? ""} />
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="contract-notice">Notice period in days</FieldLabel>
                <Input
                  id="contract-notice"
                  name="notice"
                  type="number"
                  min="0"
                  max="3650"
                  step="1"
                  defaultValue={contract?.noticePeriodDays ?? ""}
                />
              </Field>
              <label className="flex items-center gap-2 self-end pb-2 text-sm">
                <input type="checkbox" name="autoRenew" defaultChecked={contract?.autoRenew ?? false} />
                Renews automatically unless notice is given
              </label>
            </div>
            <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
              <Field>
                <FieldLabel htmlFor="contract-value">Value (optional)</FieldLabel>
                <Input
                  id="contract-value"
                  name="value"
                  type="number"
                  min="0"
                  step="0.01"
                  defaultValue={contract?.value ?? ""}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="contract-currency">Currency</FieldLabel>
                <Input
                  id="contract-currency"
                  name="currency"
                  required
                  maxLength={3}
                  defaultValue={contract?.currency ?? idx.boot.workspace.currency}
                />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="contract-owner">Owner</FieldLabel>
              <select
                id="contract-owner"
                name="owner"
                className={selectClass}
                defaultValue={contract ? (contract.ownerId ?? "") : viewer.id}
              >
                <option value="">No owner</option>
                {idx.boot.users.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field>
              <FieldLabel htmlFor="contract-notes">Notes</FieldLabel>
              <Textarea id="contract-notes" name="notes" maxLength={10_000} defaultValue={contract?.notes} />
            </Field>
            {!contract && (
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="draft" />
                Save as a draft (still being agreed)
              </label>
            )}
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : "Save contract"}
            </Button>
          </FieldGroup>
        </form>
      </FormDialog>
    </>
  );
}

/** Activate a draft (write), renew, terminate or delete a term (manage). */
export function ContractActions({ contract }: { contract: ContractDetail }) {
  const { slug, can, viewer } = useWorkspace();
  const [dialog, setDialog] = useState<"renew" | "terminate" | null>(null);
  const [commandId, setCommandId] = useState(newId);
  const { pending, run, router } = useSubmit();
  if (viewer.role === "guest") return null;
  const canWrite = can("contracts", "write");
  const canManage = can("contracts", "manage");
  const open = contract.recordStatus === "draft" || contract.recordStatus === "active";
  const id = contract.id;

  async function activate() {
    await run(
      () =>
        unwrap(
          contractsApi()[":id"].$patch({
            param: { slug, id },
            json: { expectedRevision: contract.revision, status: "active" },
          }),
        ),
      "Contract activated",
    );
  }

  async function renew(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = contractRenewSchema.safeParse({
      commandId,
      expectedRevision: contract.revision,
      startDate: form.get("startDate") || undefined,
      endDate: form.get("endDate") || null,
      value: optionalNumber(form.get("value")),
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the renewal"));
    let next: { id: string } | undefined;
    const ok = await run(
      async () => {
        next = await unwrap(contractsApi()[":id"].renew.$post({ param: { slug, id }, json: parsed.data }));
      },
      "Renewal recorded",
      () => {
        setDialog(null);
        setCommandId(newId());
      },
    );
    if (ok && next) router.push(`/${slug}/contracts/${next.id}`);
  }

  async function terminate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = contractTerminateSchema.safeParse({
      expectedRevision: contract.revision,
      terminatedOn: form.get("terminatedOn"),
      reason: form.get("reason"),
    });
    if (!parsed.success) return void toast.error(firstIssue(parsed.error.issues, "Check the termination"));
    await run(
      () => unwrap(contractsApi()[":id"].terminate.$post({ param: { slug, id }, json: parsed.data })),
      "Contract terminated",
      () => setDialog(null),
    );
  }

  async function remove() {
    if (!window.confirm(`Delete ${contract.reference} from the register? Its files go with it.`)) return;
    const ok = await run(
      () => unwrap(contractsApi()[":id"].$delete({ param: { slug, id } })),
      "Contract deleted",
    );
    if (ok)
      router.push(contract.previousId ? `/${slug}/contracts/${contract.previousId}` : `/${slug}/contracts`);
  }

  const nextStart = contract.endDate ? addDaysToIsoDate(contract.endDate, 1) : "";
  return (
    <>
      {canWrite && contract.recordStatus === "draft" && (
        <Button size="sm" variant="outline" disabled={pending} onClick={activate}>
          Activate
        </Button>
      )}
      {canManage && contract.recordStatus === "active" && contract.endDate && (
        <Button size="sm" variant="outline" onClick={() => setDialog("renew")}>
          Renew
        </Button>
      )}
      {canManage && open && (
        <Button size="sm" variant="outline" onClick={() => setDialog("terminate")}>
          Terminate
        </Button>
      )}
      {canManage && !contract.renewedById && (
        <Button size="sm" variant="ghost" disabled={pending} onClick={remove}>
          Delete
        </Button>
      )}
      <FormDialog
        open={dialog === "renew"}
        onClose={() => setDialog(null)}
        title={`Renew ${contract.reference}`}
        description="Records the next term. The party, owner, type, notice period and auto-renew carry over; this term becomes renewed."
      >
        <form onSubmit={renew}>
          <FieldGroup>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="renew-start">New term starts</FieldLabel>
                <Input id="renew-start" name="startDate" type="date" defaultValue={nextStart} />
              </Field>
              <Field>
                <FieldLabel htmlFor="renew-end">New term ends (empty: open-ended)</FieldLabel>
                <Input id="renew-end" name="endDate" type="date" />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="renew-value">Value ({contract.currency})</FieldLabel>
              <Input
                id="renew-value"
                name="value"
                type="number"
                min="0"
                step="0.01"
                defaultValue={contract.value ?? ""}
              />
            </Field>
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : "Record renewal"}
            </Button>
          </FieldGroup>
        </form>
      </FormDialog>
      <FormDialog
        open={dialog === "terminate"}
        onClose={() => setDialog(null)}
        title={`Terminate ${contract.reference}`}
        description="The contract ends early. A terminated term can't be edited or renewed."
      >
        <form onSubmit={terminate}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="terminate-on">Ends on</FieldLabel>
              <Input id="terminate-on" name="terminatedOn" type="date" required />
            </Field>
            <Field>
              <FieldLabel htmlFor="terminate-reason">Reason</FieldLabel>
              <Textarea id="terminate-reason" name="reason" required maxLength={2000} />
            </Field>
            <Button type="submit" variant="destructive" disabled={pending}>
              {pending ? "Saving…" : "Terminate"}
            </Button>
          </FieldGroup>
        </form>
      </FormDialog>
    </>
  );
}
