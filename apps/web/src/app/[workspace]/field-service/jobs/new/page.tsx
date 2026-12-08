import type { Metadata } from "next";
import { PageHeader } from "@/components/page-header";
import { canReadModule, getFieldJobTypes, getServiceDeskTicket } from "@/lib/api";
import { assetOptions, contractOptions } from "../../field-options";
import { JobForm } from "../../job-controls";

export const metadata: Metadata = { title: "New field job" };

/** The service desk ticket a job is raised from (`?ticket=<taskId>`), when the viewer can read it. */
async function ticketOf(slug: string, taskId: string | undefined) {
  if (!taskId || !(await canReadModule(slug, "service_desk"))) return null;
  try {
    const { ticket } = await getServiceDeskTicket(slug, taskId);
    return {
      taskId,
      label: `${ticket.reference ?? ""} ${ticket.title}`.trim(),
      customerId: ticket.customerId ?? null,
    };
  } catch {
    return null;
  }
}

export default async function NewFieldJobPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ ticket?: string }>;
}) {
  const [{ workspace: slug }, { ticket: ticketId }] = await Promise.all([params, searchParams]);
  const [{ types }, assets, contracts, ticket] = await Promise.all([
    getFieldJobTypes(slug),
    assetOptions(slug),
    contractOptions(slug),
    ticketOf(slug, ticketId),
  ]);
  return (
    <>
      <PageHeader>
        <h1 className="font-medium">New field job</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content max-w-2xl py-4 md:py-6">
          <JobForm types={types} assets={assets} contracts={contracts} ticket={ticket} />
        </div>
      </div>
    </>
  );
}
