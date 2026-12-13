import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createDb } from "@knotworking/db";
import { reconcileAttachments } from "./services/reconcile-attachments";

const { values } = parseArgs({
  options: {
    workspace: { type: "string" },
    apply: { type: "boolean" },
    "include-orphans": { type: "boolean" },
  },
});
if (!values.workspace || !process.env.DATABASE_URL)
  throw new Error("Supply DATABASE_URL and --workspace <uuid>. Read the recovery instructions first.");
const keys = readFileSync(0, "utf8").split(/\r?\n/).filter(Boolean);
const handle = createDb();
try {
  const counts = await reconcileAttachments(handle.db, values.workspace, keys, {
    apply: values.apply,
    includeOrphans: values["include-orphans"],
  });
  console.log(JSON.stringify({ dryRun: !values.apply, ...counts }));
} catch {
  // Database errors may contain the inventory or connection details.
  console.error(
    "Reconciliation failed. Check the database, workspace, batch size and key ownership before retrying.",
  );
  process.exitCode = 1;
} finally {
  await handle.close();
}
