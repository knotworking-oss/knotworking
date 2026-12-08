import { serviceDeskTicketListSchema } from "@knotworking/core";
import {
  getServiceDeskQueues,
  getServiceDeskSatisfaction,
  getServiceDeskTickets,
  requireModule,
} from "@/lib/api";
import { ServiceDeskView } from "./service-desk-view";

export default async function ServiceDeskPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ queue?: string; status?: string; before?: string }>;
}) {
  const { workspace } = await params;
  const query = await searchParams;
  await Promise.all([requireModule(workspace, "service_desk"), requireModule(workspace, "tasks")]);
  const parsed = serviceDeskTicketListSchema.safeParse({
    queueId: query.queue || undefined,
    status: query.status || undefined,
    before: query.before || undefined,
  });
  const filter = parsed.success ? parsed.data : { status: "open" as const };
  const [{ queues }, tickets, satisfaction] = await Promise.all([
    getServiceDeskQueues(workspace),
    getServiceDeskTickets(workspace, filter),
    getServiceDeskSatisfaction(workspace),
  ]);
  return (
    <main className="workspace-content space-y-6 py-6">
      <h1 className="text-xl font-semibold">Service desk</h1>
      <ServiceDeskView queues={queues} tickets={tickets} filter={filter} satisfaction={satisfaction.queues} />
    </main>
  );
}
