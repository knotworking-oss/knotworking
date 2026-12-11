"use client";

import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { SelectField } from "@/components/haccp-forms";
import { useCanActAt } from "@/lib/facilities";
import type { JobCard, WorkCentre } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";

export function JobCardSchedule({
  slug,
  card,
  workCentres,
}: {
  slug: string;
  card: JobCard;
  workCentres: readonly WorkCentre[];
}) {
  const router = useRouter();
  const canActAt = useCanActAt();
  const [day, setDay] = useState(card.scheduledOn ?? "");
  const [workCentreId, setWorkCentreId] = useState(
    workCentres.find((centre) => centre.id === card.workCentre?.id)?.id ?? "",
  );
  const [pending, setPending] = useState(false);
  const reassigning = !!workCentreId && workCentreId !== card.workCentre?.id;
  const editable =
    canActAt("routings", "write", card.facilityId) &&
    (card.status === "pending" || card.status === "in_progress") &&
    (card.batch.status === "planned" || card.batch.status === "in_progress");

  if (!editable) return <p className="text-sm">Scheduled day · {card.scheduledOn ?? "Unscheduled"}</p>;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    try {
      await unwrap(
        browserApi().v1.workspaces[":slug"].routings["job-cards"][":id"].schedule.$put({
          param: { slug, id: card.id },
          json: { scheduledOn: day || null, ...(reassigning ? { workCentreId } : {}) },
        }),
      );
      toast.success(reassigning ? "Work centre saved" : day ? "Scheduled day saved" : "Schedule cleared");
      router.refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={save} className="flex flex-wrap items-end gap-2">
      <label className="space-y-1 text-sm">
        <span>Scheduled day</span>
        <Input type="date" value={day} onChange={(event) => setDay(event.target.value)} disabled={pending} />
      </label>
      {card.status === "pending" && workCentres.length > 0 && (
        <SelectField
          id="job-card-centre"
          label="Work centre"
          value={workCentreId}
          onChange={setWorkCentreId}
          options={workCentres.map((centre) => [centre.id, `${centre.code} · ${centre.name}`] as const)}
          placeholder="Choose a work centre"
        />
      )}
      {day && (
        <Button type="button" variant="ghost" disabled={pending} onClick={() => setDay("")}>
          Clear date
        </Button>
      )}
      <Button
        type="submit"
        variant="outline"
        disabled={pending || (!reassigning && (day || null) === card.scheduledOn)}
      >
        Save schedule
      </Button>
    </form>
  );
}
