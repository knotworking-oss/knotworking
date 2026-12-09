import { fieldJobListSchema, fieldJobStatusLabels, fieldJobStatuses } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import type { Metadata } from "next";
import Link from "next/link";
import { FieldJobPriorityBadge, FieldJobStatusBadge } from "@/components/field-job-status";
import { PageHeader } from "@/components/page-header";
import { getBootstrap, getFieldJobs, getFieldJobTypes, getWorkspaceTimeZone } from "@/lib/api";
import { formatLongDate } from "@/lib/format";
import { formatWindow } from "./field-format";
import { NewJobLink } from "./new-job-link";

export const metadata: Metadata = { title: "Field jobs" };

const selectClass = "border-input bg-background h-9 rounded-md border px-2 text-sm";
const statuses = ["open", ...fieldJobStatuses, "all"] as const;

export default async function FieldJobsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const [{ workspace: slug }, raw] = await Promise.all([params, searchParams]);
  const clean = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = fieldJobListSchema.safeParse(clean);
  const query = parsed.success ? parsed.data : fieldJobListSchema.parse({});
  const [boot, timeZone, { types }, { jobs, nextOffset }] = await Promise.all([
    getBootstrap(slug),
    getWorkspaceTimeZone(slug),
    getFieldJobTypes(slug),
    getFieldJobs(slug, {
      status: query.status,
      ...(query.q ? { q: query.q } : {}),
      ...(query.technicianId ? { technicianId: query.technicianId } : {}),
      ...(query.typeId ? { typeId: query.typeId } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.scheduleId ? { scheduleId: query.scheduleId } : {}),
      offset: String(query.offset),
    }),
  ]);
  const name = (id: string) => boot.users.find((u) => u.id === id)?.name ?? "Someone";
  const base = `/${slug}/field-service`;
  const next = new URLSearchParams({ ...(clean as Record<string, string>), offset: String(nextOffset ?? 0) });
  return (
    <>
      <PageHeader actions={<NewJobLink />}>
        <h1 className="font-medium">Field jobs</h1>
      </PageHeader>
      <div className="flex-1 overflow-y-auto">
        <div className="workspace-content space-y-4 py-4 md:py-6">
          <form className="flex flex-wrap items-end gap-2" action={base}>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Status</span>
              <select name="status" defaultValue={query.status} className={selectClass}>
                {statuses.map((s) => (
                  <option key={s} value={s}>
                    {s === "open" ? "Open" : s === "all" ? "All" : fieldJobStatusLabels[s]}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Search</span>
              <Input
                name="q"
                defaultValue={query.q ?? ""}
                placeholder="Job, site or customer"
                className="w-52"
              />
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Technician</span>
              <select name="technicianId" defaultValue={query.technicianId ?? ""} className={selectClass}>
                <option value="">Anyone</option>
                {boot.users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid gap-1 text-sm">
              <span className="text-muted-foreground">Type</span>
              <select name="typeId" defaultValue={query.typeId ?? ""} className={selectClass}>
                <option value="">Any</option>
                {types.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <Button type="submit" size="sm" variant="secondary">
              Filter
            </Button>
            <Button asChild size="sm" variant="ghost">
              <Link href={base}>Clear</Link>
            </Button>
          </form>
          {jobs.length ? (
            <ul className="divide-y rounded-lg border">
              {jobs.map((j) => (
                <li key={j.id}>
                  <Link
                    href={`${base}/jobs/${j.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm hover:bg-muted/60"
                  >
                    <span className="min-w-0">
                      <span className="block font-medium break-words">
                        {j.reference} {j.title}
                      </span>
                      <span className="text-muted-foreground">
                        {j.customer?.name ?? "Unknown customer"} · {j.siteName}
                        {j.type ? ` · ${j.type.name}` : ""}
                        {j.technicianIds.length ? ` · ${j.technicianIds.map(name).join(", ")}` : ""}
                      </span>
                    </span>
                    <span className="flex flex-wrap items-center gap-3 text-muted-foreground">
                      <span>
                        {j.scheduledStart
                          ? formatWindow(j.scheduledStart, j.scheduledEnd, timeZone)
                          : j.dueOn
                            ? `Due ${formatLongDate(j.dueOn)}`
                            : "Not scheduled"}
                      </span>
                      <FieldJobPriorityBadge priority={j.priority} />
                      <FieldJobStatusBadge status={j.status} />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              No jobs match. Raise one with New job.
            </p>
          )}
          {nextOffset !== null && (
            <div className="flex justify-center">
              <Button asChild size="sm" variant="outline">
                <Link href={`${base}?${next}`}>More</Link>
              </Button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
