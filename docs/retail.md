# Retail waste, till sales and counts

Enable **Waste** (`waste`) and **Till sales** (`pos_import`) in the installation module list and the workspace. Both depend on **Items**. **Retail counts** appears under **Stock**. Workspace module grants apply independently.

## Costed waste

Choose an item, enter its quantity, unit and reason, and identify where it was discarded. With Stock available, choose a stock location or enter a location name. Choose an existing lot to also deduct stock. Preview shows the quantity, historical standard unit cost, extended cost and any stock adjustment. Apply records the reviewed values and the person who posted them. A blank standard cost stays unknown. Stock deductions protect production reservations and draft despatch allocations. A waste deduction can dispose of expired, quarantined or rejected stock.

## Till sales CSV

Export one row per sale line. Use a source name that stays the same across exports from the same till or system. Keep each source's external line IDs stable across overlapping exports.

```csv
external_id,sold_on,sku,quantity,revenue,unit
sale-1042-1,2026-11-26,COFFEE,2,6.40,each
sale-1042-2,2026-11-26,CAKE,1,3.50,each
```

- Revenue is the net amount for the entire row, after discounts and excluding tax, in workspace currency. Quantities accept up to four decimal places, and revenue accepts up to two. Dates use the workspace's local calendar. Leave out the optional `unit` column or leave it blank to use the item's unit. Import up to 500 sale lines per file.
- SKUs match active item codes case-insensitively. Add explicit SKU-to-item mappings in the form when till codes differ. Mapping applies to the current import. Preview identifies source rows with invalid fields, unknown items, conflicting IDs or insufficient stock. Fix blocking errors and preview again.
- When Stock is enabled, choose one location per import. Eligible lots are released, received by the sale date and within use-by as of review and apply. Lots past best-before are labelled in the preview. Allocation uses earliest expiry first and accounts for other rows in the import, production reservations and draft despatch allocations. Service items have no deduction. When Stock is disabled, the import records sales and costs without inventory movements.
- A matching source and line ID with identical normalized sale data and item mapping is skipped. A reused ID with different data blocks the import. IDs are scoped to the workspace and source, and remain claimed after reversal. Confirm a corrected export with new source-system line IDs before importing it.
- Each import shows per-item net revenue, known cost and gross profit. Any missing unit cost flags the item and leaves gross profit unknown. Cost uses the item's standard cost at apply, converted using the item's unit and rounded to two decimal places per sale line. Changing the master cost later leaves historical records intact. The report covers the imported products themselves. It does not expand recipes or value stock by purchase-lot cost.

## Retail counts

Select an existing lot and location and enter the absolute quantity counted. The preview shows expected stock and the variance, and apply posts a stocktake movement for the difference. Counts require Stock manage access and protect reserved stock from negative adjustments. A manager can use the existing stock opening-balance receipt with a named lot for simple retail goods. Every stock balance and movement requires a lot, including counts. This workflow does not introduce lotless stock or infer how to split an item-level count across multiple lots.

## Apply, reversal and API

Each workflow provides `GET /`, `POST /preview`, `POST /apply`, and `POST /:id/reverse` under the workspace-relative route `/waste`, `/pos-import`, or `/stock/retail-counts`.

Send the input to preview, then send the same input with the returned `review` hash and a client-generated UUID `commandId` to apply. Preview makes no stock changes. Apply recomputes the plan with the stock ledger lock. A changed review or any blocking error writes nothing. The audit record, sale IDs, ledger entries and stock sync changes commit together. Retry a lost response with the same command ID, input and hash. History uses `offset` pagination.

Apply and reversal require a signed-in person. A stock deduction needs Stock write access and a count needs Stock manage access. Reversal requires manage access to the workflow and Stock manage access if the record moved stock. Enter a reason to reverse the whole record. Reversal preserves the original report lines and appends linked ledger entries in one transaction. A count that added stock cannot be reversed if removing it would use reserved or unavailable stock. A reversed till batch is excluded from active totals. There is no live EPOS connection, outbound sending, return/refund import, multi-location import, or accounting posting.
