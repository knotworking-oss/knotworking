import {
  currencyDigits,
  expenseDecimal,
  expenseUnits,
  type AccountingPosting,
  type expensePreparePostingSchema,
} from "@knotworking/core";
import { expenseClaims, lockWorkspaceLog, type Database } from "@knotworking/db";
import { and, eq, isNull } from "drizzle-orm";
import type { z } from "zod";
import { ApiError, notFound } from "../errors";
import { enabledAccountingMappings, findAccountingConnection } from "../services/accounting";
import { readExpenseLines } from "../services/expenses";
import { enqueueAccountingPostingTx } from "./outbox";
import { providerDocumentIssues } from "./provider-rules";

export function prepareExpensePosting(
  db: Database,
  workspaceId: string,
  actorId: string,
  claimId: string,
  input: z.output<typeof expensePreparePostingSchema>,
) {
  return db.transaction(async (tx) => {
    await lockWorkspaceLog(tx, workspaceId);
    const [claim] = await tx
      .select()
      .from(expenseClaims)
      .where(
        and(
          eq(expenseClaims.workspaceId, workspaceId),
          eq(expenseClaims.id, claimId),
          isNull(expenseClaims.deletedAt),
        ),
      );
    if (!claim || claim.status === "draft") throw notFound("Expense claim");
    if ((claim.status !== "approved" && claim.status !== "paid") || !claim.reviewedOn)
      throw new ApiError(409, "expense_conflict", "Only approved claims can be prepared for accounting.");
    const connection = await findAccountingConnection(tx, workspaceId, input.connectionId);
    if (connection.disabled || !connection.companyId || connection.revision !== input.connectionRevision)
      throw new ApiError(
        409,
        "accounting_conflict",
        "Reload the enabled accounting connection and check its company.",
      );

    const date = claim.reviewedOn;
    const reference = `EXP-${claim.id}`;
    const header = { kind: "expense_claim", date, reference, currency: claim.currency } as const;
    const issues = providerDocumentIssues(connection.provider, header);
    if (issues.length) throw new ApiError(422, "provider_document_invalid", issues.join(". "));

    const lines = await readExpenseLines(tx, workspaceId, claimId);
    if (
      !lines.length ||
      Object.keys(input.taxKeys).length !== lines.length ||
      lines.some((line) => !Object.hasOwn(input.taxKeys, line.id))
    )
      throw new ApiError(400, "expense_line_coding", "Supply one reviewed tax key for each expense line.");
    const mappings = await enabledAccountingMappings(tx, workspaceId, connection.id);
    const digits = currencyDigits(claim.currency);
    // Amounts are stored at four decimal places. Removing trailing zeros must be exact.
    const divisor = 10n ** BigInt(4 - digits);
    const fromStorage = (value: string) => {
      const units = expenseUnits(value, 4);
      if (units % divisor !== 0n)
        throw new ApiError(
          409,
          "expense_precision",
          "The claim amounts do not match the currency precision.",
        );
      return expenseDecimal(units / divisor, digits);
    };
    const coded = lines.map((line) => {
      const taxKey = input.taxKeys[line.id]!;
      const accountReference = mappings.account.get(line.accountCode);
      const taxReference = mappings.tax.get(taxKey);
      if (!accountReference || !taxReference)
        throw new ApiError(
          409,
          "mapping_missing",
          `Review account "${line.accountCode}" and tax "${taxKey}" on the accounting connection.`,
        );
      return {
        accountReference,
        taxReference,
        description: line.description,
        date: line.date,
        net: fromStorage(line.amount),
        tax: fromStorage(line.tax),
      };
    });
    const net = coded.reduce((sum, line) => sum + expenseUnits(line.net, digits), 0n);
    const tax = coded.reduce((sum, line) => sum + expenseUnits(line.tax, digits), 0n);
    const payload: AccountingPosting = {
      ...header,
      version: 1,
      provider: connection.provider,
      connectionId: connection.id,
      companyId: connection.companyId,
      sourceId: claim.id,
      sourceRevision: 1,
      claimantId: claim.claimantId,
      lines: coded,
      net: expenseDecimal(net, digits),
      tax: expenseDecimal(tax, digits),
      gross: expenseDecimal(net + tax, digits),
    };
    const row = await enqueueAccountingPostingTx(tx, workspaceId, `user:${actorId}`, payload, input.reason);
    return { id: row.id, state: row.state };
  });
}
