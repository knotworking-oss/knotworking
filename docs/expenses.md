# Expenses

Enable `expenses` in `KNOTWORKING_MODULES` and in the workspace's module settings. Expenses has
no required modules. Owners and admins have manage access by default, members can write their own
claims, and guests can read their own records. Workspace administrators can grant or restrict each
member's access.

## Set up and submit a claim

1. Open **Expenses → Settings** as an Expenses manager. Add a category with its default tax
   percentage and local accounting key. For mileage, set a currency and a rate per mile or
   kilometre for each vehicle type.
2. Open **My claims → New claim**. Choose one currency for the claim and enter lines with the
   expense date, category, description and net amount. Leave tax blank to use the category's
   default, or enter the tax from the receipt. The total reimbursable amount is net plus tax.
3. For a mileage line, choose a vehicle and enter distance in the configured unit. The rate must
   use the claim's currency. The server multiplies distance by the rate and rounds half up to the
   currency's minor unit, then calculates tax using the category rate. It stores the category name,
   tax rate, accounting key and mileage rate used when each line is saved.
4. Attach receipts to their lines. Remove the receipts before removing a draft line. Projects and
   customers can be linked on a line when the claimant can read Tasks or Customers, respectively.
5. Submit for review. This freezes the claim and its receipts and notifies the other Expenses
   managers. Managers can see submitted and reviewed claims. Drafts are private to the claimant.

## Review, payment and reporting

A signed-in manager other than the claimant approves or rejects the claim from **Approval queue**.
A rejection requires a reason and is final. Start a new draft to file a corrected claim. The claimant
receives an Inbox notification when the decision is made. Email follows their notification settings.

After reimbursement, a manager records the payment reference and marks the approved claim paid.
The original lines, receipts and sign-off stay fixed. The claim records who reviewed and who
recorded payment, with timestamps for each step.

**Reports** groups approved and paid lines by person, category or calendar month. Dates refer to
the expense lines. Each currency has separate totals. Reports include net, tax and gross amounts
and the count of lines.

## Accounting

With Accounting enabled, an owner or admin who can manage both modules can prepare a posting from
an approved or paid claim. Choose the connection and review the tax mapping for each line. The
category's recorded accounting key must have a reviewed account mapping on that connection.

Preparation writes an `expense_claim` snapshot to the [shared accounting outbox](accounting.md).
The snapshot uses the approval's workspace calendar date and carries exact line values and dates,
reviewed destination references and the claimant's local user ID. The finance queue handles retries
and read-back. The current [Xero adapter](xero.md) accepts supplier and customer invoices and customer
credit notes. It declines expense claims at preparation. A provider needs a registered adapter that
declares `expense_claim` and the relevant currency before it can send a prepared claim.

## API, search and MCP

Routes are under `/v1/workspaces/:slug/expenses`. `GET /claims` lists the caller's own claims,
with manager-only `view=queue|approved|reviewed`. `GET /claims/:id` returns the claim and its lines.
`GET /settings` returns categories and rates. `GET /reports` requires manage access and accepts
`group=person|category|month`, `from`, `to` and `offset`. Draft mutations and workflow commands
require the current claim revision. Receipt routes use the standard `expense_line` attachment
target. Only the claimant can change receipts, while signed in and while the claim is a draft.

Workspace search matches claim titles and line descriptions. Sync sends only claim and settings
invalidations, with claim invalidations restricted to the claimant and, after submission, managers.
Receipt metadata and the financial details are read through the API.

MCP exposes the `expense_claims` resource, read tools for settings, reports and receipt metadata, and
draft and submission tools when their workspace and per-token switches permit them.
`expenses.edit_drafts` and `expenses.submit` are off by default. Settings changes, decisions,
payment recording and accounting preparation require a signed-in person.
