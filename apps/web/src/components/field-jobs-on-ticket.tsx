"use client";

import { fieldJobStatusLabels } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { useEffect, useState } from "react";
import { browserApi, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

type Row = { id: string; reference: string; title: string; status: keyof typeof fieldJobStatusLabels };

/** Field jobs raised from a service desk ticket, and a link to raise one (with Field service). */
export function FieldJobsOnTicket({ taskId }: { taskId: string }) {
  const { slug, can, viewer } = useWorkspace();
  const readable = can("field_service", "read");
  const [jobs, setJobs] = useState<Row[] | null>(null);
  useEffect(() => {
    if (!readable) return;
    let live = true;
    unwrap(
      browserApi().v1.workspaces[":slug"]["field-service"].jobs.$get({
        param: { slug },
        query: { ticketTaskId: taskId, status: "all" },
      }),
    )
      .then((r) => live && setJobs(r.jobs))
      .catch(() => live && setJobs([]));
    return () => {
      live = false;
    };
  }, [readable, slug, taskId]);
  if (!readable || jobs === null) return null;
  const canCreate = viewer.role !== "guest" && can("field_service", "write");
  if (!jobs.length && !canCreate) return null;
  return (
    <div className="grid gap-2 text-sm">
      <div className="flex items-center gap-2">
        <h3 className="mr-auto font-medium">Field jobs</h3>
        {canCreate && (
          <Button asChild size="sm" variant="ghost">
            <Link href={`/${slug}/field-service/jobs/new?ticket=${taskId}`}>New field job</Link>
          </Button>
        )}
      </div>
      {jobs.length ? (
        <ul className="grid gap-1">
          {jobs.map((j) => (
            <li key={j.id}>
              <Link className="hover:underline" href={`/${slug}/field-service/jobs/${j.id}`}>
                {j.reference} {j.title}
              </Link>{" "}
              <span className="text-muted-foreground">· {fieldJobStatusLabels[j.status]}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">None yet. A visit needed? Raise a field job from this ticket.</p>
      )}
    </div>
  );
}
