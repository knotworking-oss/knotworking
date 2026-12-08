# Plan: expenses

Item 12 of [modular industries](modular-industries.md). An opt-in module for recording and approving
staff expenses, collecting receipts and preparing reimbursement records for accounting.

## Decisions

1. Members see their own claims. Managers also see the approval queue and workspace reports.
2. A claim starts as a draft and records net, tax and gross amounts in one currency. Mileage uses
   the workspace's rate for the selected vehicle type and records the distance and rate used.
3. Submission freezes the claim and receipts for review. A different member with Expenses manage
   can approve or reject it. A manager can record payment on an approved claim. The signed-off
   financial record and receipts remain fixed.
4. Projects and customers are optional links, subject to their modules and access rules.
5. Accounting preparation uses the shared posting outbox with an expense-claim snapshot and
   an explicit adapter capability. The review queue handles external delivery.

## Delivery

1. Register the module, schemas, routes, receipt target, private sync invalidations and search.
2. Add claim editing, review and payment, workspace categories and mileage rates, and reporting
   by claimant, category and expense month. Notify managers on submission and claimants on review.
3. Provide web pages and scoped MCP tools, verify the lifecycle and document accounting support.
