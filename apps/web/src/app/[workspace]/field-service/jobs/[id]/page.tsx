import { Button } from "@knotworking/ui/components/button";
import type { Metadata } from "next";
import Link from "next/link";
import { FieldJobPriorityBadge, FieldJobStatusBadge } from "@/components/field-job-status";
import { PageHeader } from "@/components/page-header";
import { RecordAttachments } from "@/components/record-attachments";
import {
  canReadModule,
  getBootstrap,
  getFieldDispatch,
  getFieldJob,
  getFieldJobTypes,
  getWorkspaceTimeZone,
  getWorkspaceToday,
} from "@/lib/api";
import { formatDateTime, formatLongDate } from "@/lib/format";
import { clockTime, formatWindow, mapsLink, telLink } from "../../field-format";
import { assetOptions, contractOptions } from "../../field-options";
import { CancelJobButton, JobEditButton, ScheduleButton, StepButtons } from "../../job-controls";
import { ChecklistPanel, PartsPanel, SignOffButton, TimePanel, WorkNotes } from "../../on-site-controls";

export const metadata: Metadata = { title: "Field job" };

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export default async function FieldJobPage({
  params,
}: {
  params: Promise<{ workspace: string; id: string }>;
}) {
  const { workspace: slug, id } = await params;
  const [job, boot, timeZone, today, { types }, assets, contracts, canInvoice, canTime] = await Promise.all([
    getFieldJob(slug, id),
    getBootstrap(slug),
    getWorkspaceTimeZone(slug),
    getWorkspaceToday(slug),
    getFieldJobTypes(slug),
    assetOptions(slug),
    contractOptions(slug),
    canReadModule(slug, "invoicing"),
    canReadModule(slug, "time"),
  ]);
  const schedulable = job.status === "unscheduled" || job.status === "scheduled";
  const technicians = schedulable ? (await getFieldDispatch(slug, today, 1)).technicians : [];
  const name = (userId: string | null) => boot.users.find((u) => u.id === userId)?.name ?? "Someone";
  const type = types.find((t) => t.id === job.typeId);
  const invoicingAccess = boot.modules.find((m) => m.id === "invoicing")?.access;
  const canDraftInvoice = invoicingAccess === "write" || invoicingAccess === "manage";
  const base = `/${slug}/field-service`;

  return (
    <>
      <PageHeader
        actions={
          <span className="flex flex-wrap gap-2">
            <JobEditButton job={job} types={types} assets={assets} contracts={contracts} />
            <ScheduleButton
              job={job}
              technicians={technicians}
              timeZone={timeZone}
              defaultDurationMinutes={type?.defaultDurationMinutes ?? 60}
            />
            <CancelJobButton job={job} />
          </span>
        }
      >
        <h1 className="font-medium">
          <Link href={base} className="text-muted-foreground hover:underline">
            Field jobs
          </Link>{" "}
          / {job.reference}
        </h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <h2 className="text-lg font-semibold break-words">{job.title}</h2>
              <p className="text-sm text-muted-foreground">
                {job.customer?.name ?? "Unknown customer"} · {job.type?.name ?? "Job"}
                {job.dueOn ? ` · due ${formatLongDate(job.dueOn)}` : ""}
              </p>
            </div>
            <span className="flex items-center gap-2">
              <FieldJobPriorityBadge priority={job.priority} />
              <FieldJobStatusBadge status={job.status} />
            </span>
          </div>

          {job.doubleBookings.length > 0 && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/50 bg-destructive/5 p-3 text-sm"
            >
              <p className="font-medium text-destructive">Double-booked</p>
              <ul className="mt-1 space-y-0.5">
                {job.doubleBookings.map((c) => (
                  <li key={`${c.technicianId}-${c.id}`}>
                    {name(c.technicianId)} is also on{" "}
                    <Link className="underline" href={`${base}/jobs/${c.id}`}>
                      {c.reference} {c.title}
                    </Link>{" "}
                    ({formatWindow(c.scheduledStart, c.scheduledEnd, timeZone)})
                  </li>
                ))}
              </ul>
            </div>
          )}

          {job.status === "cancelled" && (
            <p className="rounded-lg border p-3 text-sm">
              Cancelled {job.cancelledAt ? formatDateTime(job.cancelledAt, timeZone) : ""} by{" "}
              {name(job.cancelledBy)}: {job.cancelReason}
            </p>
          )}

          <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <div className="space-y-4">
              <Section title="Visit">
                <dl className="grid gap-2 text-sm sm:grid-cols-[10rem_1fr]">
                  <dt className="text-muted-foreground">Window</dt>
                  <dd>{formatWindow(job.scheduledStart, job.scheduledEnd, timeZone)}</dd>
                  <dt className="text-muted-foreground">Technicians</dt>
                  <dd>
                    {job.technicianIds.length ? job.technicianIds.map(name).join(", ") : "None assigned"}
                  </dd>
                  {job.enRouteAt && (
                    <>
                      <dt className="text-muted-foreground">On the way</dt>
                      <dd>{formatDateTime(job.enRouteAt, timeZone)}</dd>
                    </>
                  )}
                  {job.arrivedAt && (
                    <>
                      <dt className="text-muted-foreground">Arrived</dt>
                      <dd>
                        {formatDateTime(job.arrivedAt, timeZone)} ({name(job.arrivedBy)})
                      </dd>
                    </>
                  )}
                  {job.departedAt && (
                    <>
                      <dt className="text-muted-foreground">Left</dt>
                      <dd>
                        {clockTime(job.departedAt, timeZone)} ({name(job.departedBy)})
                      </dd>
                    </>
                  )}
                </dl>
                <StepButtons job={job} />
              </Section>

              {job.description && (
                <Section title="What needs doing">
                  <p className="text-sm whitespace-pre-wrap">{job.description}</p>
                </Section>
              )}

              <Section title="Work notes">
                <WorkNotes job={job} />
              </Section>

              <Section title="Parts used">
                <PartsPanel job={job} />
              </Section>

              {job.checklist && (
                <Section title="Checklist">
                  <ChecklistPanel job={job} />
                </Section>
              )}

              <Section title="Photos and documents">
                <RecordAttachments entityType="field_job" entityId={job.id} />
              </Section>
            </div>

            <div className="space-y-4">
              <Section title="Site">
                <div className="space-y-1 text-sm">
                  <p className="font-medium">
                    {job.site ? `${job.site.code} ` : ""}
                    {job.siteName}
                  </p>
                  <p className="whitespace-pre-wrap">{job.siteAddress}</p>
                  <a
                    className="text-primary underline"
                    href={mapsLink(job.siteAddress)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open in maps
                  </a>
                  {(job.contactName || job.contactPhone || job.contactEmail) && (
                    <div className="pt-2">
                      {job.contactName && <p>{job.contactName}</p>}
                      {job.contactPhone && (
                        <a className="block underline" href={telLink(job.contactPhone)}>
                          {job.contactPhone}
                        </a>
                      )}
                      {job.contactEmail && (
                        <a className="block underline" href={`mailto:${job.contactEmail}`}>
                          {job.contactEmail}
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </Section>

              <Section title="Customer sign-off">
                {job.status === "signed_off" ? (
                  <div className="space-y-2 text-sm">
                    <p>
                      Signed by <span className="font-medium">{job.signedName}</span>
                      {job.signedOffAt ? ` on ${formatDateTime(job.signedOffAt, timeZone)}` : ""}, captured by{" "}
                      {name(job.signedOffBy)}.
                    </p>
                    {job.signature && (
                      // eslint-disable-next-line @next/next/no-img-element -- a data URL, not an optimisable asset
                      <img
                        src={job.signature}
                        alt={`Signature of ${job.signedName ?? "the customer"}`}
                        className="h-28 w-auto rounded-md border bg-white"
                      />
                    )}
                    <p className="text-muted-foreground">The job is closed and can no longer be changed.</p>
                  </div>
                ) : job.status === "completed" ? (
                  <div className="space-y-2 text-sm">
                    <p className="text-muted-foreground">
                      The work is done. Ask the customer to type their name and sign.
                    </p>
                    <SignOffButton job={job} />
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">Captured on site once the work is done.</p>
                )}
              </Section>

              {canInvoice && (job.invoice || job.status === "signed_off") && (
                <Section title="Invoice">
                  {job.invoice ? (
                    <p className="text-sm">
                      <Link className="underline" href={`/${slug}/invoicing/${job.invoice.id}`}>
                        {job.invoice.number ?? "Draft invoice"}
                      </Link>{" "}
                      <span className="text-muted-foreground">({job.invoice.status})</span>
                    </p>
                  ) : canDraftInvoice ? (
                    <Button asChild size="sm" variant="outline">
                      <Link href={`/${slug}/invoicing/new?source=field_job&id=${job.id}`}>Draft invoice</Link>
                    </Button>
                  ) : (
                    <p className="text-sm text-muted-foreground">Not invoiced yet.</p>
                  )}
                </Section>
              )}

              {canTime && (
                <Section title="Time">
                  <TimePanel job={job} />
                </Section>
              )}

              {(job.assets.length > 0 || job.contract || job.ticket || job.scheduleId) && (
                <Section title="Linked">
                  <ul className="space-y-1 text-sm">
                    {job.assets.map((a) => (
                      <li key={a.id}>
                        Equipment:{" "}
                        <Link className="underline" href={`/${slug}/assets/${a.id}`}>
                          {a.code} {a.name}
                        </Link>
                      </li>
                    ))}
                    {job.contract && (
                      <li>
                        Contract:{" "}
                        <Link className="underline" href={`/${slug}/contracts/${job.contract.id}`}>
                          {job.contract.reference} {job.contract.title}
                        </Link>
                      </li>
                    )}
                    {job.ticket && (
                      <li>
                        Ticket:{" "}
                        <Link className="underline" href={`/${slug}/task/${job.ticket.taskId}`}>
                          {job.ticket.reference} {job.ticket.title}
                        </Link>
                      </li>
                    )}
                    {job.scheduleId && (
                      <li>
                        <Link className="underline" href={`${base}/schedules`}>
                          Recurring job
                        </Link>
                        {job.occurrenceOn ? ` (${formatLongDate(job.occurrenceOn)})` : ""}
                      </li>
                    )}
                  </ul>
                </Section>
              )}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
