import { fieldWallClock } from "@knotworking/core";
import type { Metadata } from "next";
import Link from "next/link";
import { FieldJobPriorityBadge, FieldJobStatusBadge } from "@/components/field-job-status";
import { PageHeader } from "@/components/page-header";
import { getMyFieldJobs, getWorkspaceTimeZone, getWorkspaceToday } from "@/lib/api";
import { formatLongDate } from "@/lib/format";
import { clockTime, mapsLink, telLink } from "../field-format";
import { StepButtons } from "../job-controls";

export const metadata: Metadata = { title: "My jobs" };

/**
 * The technician's phone view: their open jobs, today first, with the address, a call button and
 * the next step one tap away.
 */
export default async function MyJobsPage({ params }: { params: Promise<{ workspace: string }> }) {
  const { workspace: slug } = await params;
  const [{ jobs }, zone, today] = await Promise.all([
    getMyFieldJobs(slug),
    getWorkspaceTimeZone(slug),
    getWorkspaceToday(slug),
  ]);
  const base = `/${slug}/field-service`;
  const dayOf = (j: (typeof jobs)[number]) =>
    j.scheduledStart ? fieldWallClock(j.scheduledStart, zone).date : today;
  // Work in progress and anything from earlier days first, then today, then the days ahead.
  const groups = new Map<string, typeof jobs>();
  for (const j of jobs) {
    const day = j.status === "on_site" || j.status === "completed" || dayOf(j) < today ? "now" : dayOf(j);
    groups.set(day, [...(groups.get(day) ?? []), j]);
  }
  const order = [...groups.keys()].sort((a, b) => (a === "now" ? -1 : b === "now" ? 1 : a.localeCompare(b)));
  const heading = (day: string) =>
    day === "now" ? "In progress" : day === today ? "Today" : formatLongDate(day);

  return (
    <>
      <PageHeader>
        <h1 className="font-medium">My jobs</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content mx-auto max-w-xl space-y-6 py-4 md:py-6">
          {!jobs.length && (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              No jobs assigned to you. Scheduled jobs show up here.
            </p>
          )}
          {order.map((day) => (
            <section key={day} className="space-y-3">
              <h2 className="text-sm font-semibold">{heading(day)}</h2>
              <ul className="space-y-3">
                {groups.get(day)!.map((j) => (
                  <li key={j.id} className="space-y-3 rounded-xl border p-4">
                    <div className="flex items-start justify-between gap-2">
                      <Link href={`${base}/jobs/${j.id}`} className="min-w-0">
                        <span className="block text-base font-medium break-words">{j.title}</span>
                        <span className="block text-sm text-muted-foreground">
                          {clockTime(j.scheduledStart, zone)}–{clockTime(j.scheduledEnd, zone)} ·{" "}
                          {j.reference}
                        </span>
                      </Link>
                      <span className="flex shrink-0 flex-col items-end gap-1">
                        <FieldJobStatusBadge status={j.status} />
                        <FieldJobPriorityBadge priority={j.priority} />
                      </span>
                    </div>
                    <div className="text-sm">
                      <p className="font-medium">
                        {j.customer?.name ?? ""} · {j.siteName}
                      </p>
                      <a
                        className="block whitespace-pre-wrap underline"
                        href={mapsLink(j.siteAddress)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {j.siteAddress}
                      </a>
                      {j.contactPhone && (
                        <a className="mt-1 inline-block underline" href={telLink(j.contactPhone)}>
                          Call {j.contactName ?? j.contactPhone}
                        </a>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <StepButtons job={j} />
                      <Link className="ml-auto text-sm underline" href={`${base}/jobs/${j.id}`}>
                        {j.status === "completed" ? "Sign-off" : "Open job"}
                      </Link>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </>
  );
}
