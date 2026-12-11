"use client";

import { Button } from "@knotworking/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@knotworking/ui/components/card";
import { Route } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { FacilityChip } from "@/components/facilities";
import { SelectField } from "@/components/haccp-forms";
import { formatCost } from "@/components/costing-badges";
import { JobCardStatusBadge } from "@/components/job-card-status-badge";
import type { BatchJobCards, WorkCentre } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useCanActAt } from "@/lib/facilities";
import { useWorkspace } from "@/lib/workspace-store";

/**
 * A batch's operations (Routings, for people who can read it): its job cards in order with good,
 * scrap and time, or a button to make them from the bill's approved routing.
 */
export function BatchJobCardsPanel({
  slug,
  data,
  currency,
  workCentres,
}: {
  slug: string;
  data: BatchJobCards;
  currency: string;
  workCentres: readonly WorkCentre[];
}) {
  const { facilities, canInFacility } = useWorkspace();
  const canActAt = useCanActAt();
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [selections, setSelections] = useState<Record<string, string>>({});
  const centreOptions = workCentres.map((centre) => [centre.id, `${centre.code} · ${centre.name}`] as const);
  const overrides = Object.fromEntries(
    data.approvedOperations.flatMap((op) => (selections[op.id] ? [[op.id, selections[op.id]!]] : [])),
  );
  const canGenerate =
    !!data.approvedOperations.length &&
    data.approvedOperations.every((op) =>
      centreOptions.some(([id]) => id === (selections[op.id] ?? op.workCentreId)),
    );
  const canMake =
    canActAt("routings", "write", data.batch.facilityId) &&
    data.jobCards.length === 0 &&
    (data.batch.status === "planned" || data.batch.status === "in_progress");
  // Cards left open on a batch closed while Routings was off: closing them stops their timers.
  const canClose =
    canInFacility("routings", "write", data.batch.facilityId) &&
    (data.batch.status === "completed" || data.batch.status === "cancelled") &&
    data.jobCards.some((c) => c.status === "pending" || c.status === "in_progress");
  async function act(kind: "make" | "close") {
    setPending(true);
    try {
      const cards = browserApi().v1.workspaces[":slug"].routings.batches[":batchId"]["job-cards"];
      const param = { slug, batchId: data.batch.id };
      await unwrap(
        kind === "make" ? cards.$post({ param, json: { workCentres: overrides } }) : cards.$delete({ param }),
      );
      toast.success(kind === "make" ? "Job cards made" : "Open job cards closed");
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  }
  if (!data.jobCards.length && !canMake) return null;
  return (
    <div className="workspace-content pb-8">
      <Card>
        <CardHeader className="flex-row items-center justify-between gap-3">
          <CardTitle className="flex items-center gap-2">
            <Route className="size-4" /> Operations
            <FacilityChip facilityId={data.batch.facilityId} facilities={facilities} />
            {data.routing && (
              <Link className="text-sm font-normal underline" href={`/${slug}/routings/${data.routing.id}`}>
                {data.routing.code}
              </Link>
            )}
          </CardTitle>
          {canMake && (
            <Button size="sm" disabled={pending || !canGenerate} onClick={() => void act("make")}>
              Make job cards
            </Button>
          )}
          {canClose && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => void act("close")}>
              Close open job cards
            </Button>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {data.jobCards.length === 0 ? (
            canMake && data.approvedOperations.length > 0 ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {data.approvedOperations.map((op) => (
                  <SelectField
                    key={op.id}
                    id={`job-centre-${op.id}`}
                    label={`${op.position}. ${op.name}`}
                    value={selections[op.id] ?? op.workCentreId ?? ""}
                    placeholder="Choose a local work centre"
                    options={centreOptions}
                    onChange={(id) => setSelections((current) => ({ ...current, [op.id]: id }))}
                  />
                ))}
                {!centreOptions.length && (
                  <p className="text-sm">Add an active work centre at this facility to make job cards.</p>
                )}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {data.approvedOperations.length > 0
                  ? "No job cards made yet."
                  : "This batch's bill of materials has no active routing with an approved version."}
              </p>
            )
          ) : (
            <>
              <ol className="divide-y rounded-lg border text-sm">
                {data.jobCards.map((card) => (
                  <li key={card.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                    <Link className="font-medium underline" href={`/${slug}/routings/job-cards/${card.id}`}>
                      {card.position}. {card.name}
                    </Link>
                    <span className="text-muted-foreground tabular-nums">
                      {card.workCentre?.code} · {card.good.display} good / {card.scrap.display} scrap ·{" "}
                      {card.actualMinutes} of {card.expected.totalMinutes} min
                    </span>
                    <JobCardStatusBadge status={card.status} />
                  </li>
                ))}
              </ol>
              <p className="text-sm text-muted-foreground">
                {data.summary.completed} of {data.summary.cards} operations complete · work-centre cost{" "}
                {formatCost(data.summary.actualCost, currency)} (expected{" "}
                {formatCost(data.summary.expectedCost, currency)})
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
