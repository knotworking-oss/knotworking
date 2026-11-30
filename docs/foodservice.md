# Kitchen diary and menus

Enable `food_diary` and/or `menus` in `KNOTWORKING_MODULES` and in the workspace's module settings. The kitchen diary requires Checklists. Menus requires Recipes and Food items, which both require Items. Staff need at least read access to each dependency as well as the module itself. New staff grants default to none.

## Kitchen diary

1. In **Checklists**, create the kitchen's opening and closing templates and record the results. Staff who record results need Checklists write access. Failed checklist results use the existing Checklists follow-up process.
2. In **Operations → Kitchen diary**, choose the workspace date and link the two completed checks. A check must belong to that workspace and date. Diary write access lets signed-in staff link results and add timestamped probe readings in Celsius with a subject and optional note.
3. A signed-in manager reads the linked results and readings, enters a review note with any outstanding actions, and signs off the day's evidence. The review preserves the reviewer, timestamp, note, probes and checklist wording/results as reviewed. The history is available when opening that date. A new reading, different linked checks or correction to a linked result changes the evidence and requires review again. For a checklist correction, link the replacement result before signing off.

Probe readings are observations. The diary does not apply limits, prescribe corrective actions, assess equipment calibration, or replace HACCP monitoring. A sign-off records that someone reviewed the evidence, including failures and open actions.

## Menus

In **Operations → Menus**, staff with write access can create, edit or archive a menu. Add dishes and search for each dish's approved recipe version and any separately served food items, such as garnish or bought-in products. Menu edits have a revision number and reject stale writes. Approving a new recipe version leaves the dish linked to its existing version until someone changes the menu. Read access is sufficient to open the front-of-house matrix and download its CSV.

The matrix evaluates the 14 allergen categories against current food item declarations and the recipe's recorded approval roll-up. It includes output-item declarations where available. Presence takes precedence over precautionary entries, and a positive declaration at approval stays visible even if the current declarations omit it. The source details show the linked recipe version, approval snapshot, ingredient records, and any review issues. Missing or archived sources, empty ingredient declarations, superseded versions, and changes from approval cause unlisted allergens to show as **Unknown**. **Not declared** means the linked records do not list the allergen. Dishes with no linked sources have all cells marked **Unknown**.

The CSV captures what the page displayed, including the evaluation time, revision, and source provenance. Recheck substitutions, current ingredient information, preparation and cross-contact before advising a customer. An item's declaration is the source used for a purchased or intermediate ingredient. The matrix does not infer ingredients from an unlinked recipe.

## API

Under `/v1/workspaces/:slug`:

- `GET /food-diary?day=YYYY-MM-DD` returns the date's evidence and recent reviews. The default day is today in the workspace time zone.
- `PUT /food-diary/:day/checks` links opening and closing results with the evidence identifier from the day response. `POST /food-diary/:day/probes` records a reading.
- `POST /food-diary/:day/reviews` requires diary manage access and the current evidence identifier. `GET /food-diary/:day/reviews/:id` returns a signed snapshot. Diary writes require a person’s session.
- `GET /menus`, `GET /menus/sources?q=...`, `GET /menus/:id`, `POST /menus` and `PUT /menus/:id` cover the list, source picker, matrix and editing. Recipe source IDs identify versions. Item source IDs identify catalogue items. Updates require the current menu revision. Include the returned ID when editing an existing dish and use `id: null` for a new dish. Existing dish links retain their pinned recipe version. New links require a current approved version.
