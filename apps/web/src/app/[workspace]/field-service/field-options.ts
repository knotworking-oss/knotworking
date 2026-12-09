import { canReadModule, getAssets, getContracts, getGeneralChecklistTemplates } from "@/lib/api";
import type { Option } from "./job-controls";

/** Assets a job can name, when the viewer can read Assets (null hides the field). */
export async function assetOptions(slug: string): Promise<Option[] | null> {
  if (!(await canReadModule(slug, "assets"))) return null;
  const { assets } = await getAssets(slug, { status: "active", limit: "200" });
  return assets.map((a) => ({ id: a.id, label: `${a.code} ${a.name}` }));
}

/** Contracts in force a job or schedule can name, when the viewer can read Contracts. */
export async function contractOptions(slug: string): Promise<Option[] | null> {
  if (!(await canReadModule(slug, "contracts"))) return null;
  const { contracts } = await getContracts(slug, { status: "current" });
  return contracts.map((c) => ({ id: c.id, label: `${c.reference} ${c.title}` }));
}

/** General checklist templates a job type can use, when the viewer can read Checklists. */
export async function checklistOptions(slug: string): Promise<Option[] | null> {
  if (!(await canReadModule(slug, "checklists"))) return null;
  const { templates } = await getGeneralChecklistTemplates(slug);
  return templates.filter((t) => t.status === "active").map((t) => ({ id: t.id, label: t.name }));
}
