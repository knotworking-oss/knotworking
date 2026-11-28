"use client";

import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import type { JobCard } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

export function JobCardSchedule({ slug, card }: { slug: string; card: JobCard }) {
  const router = useRouter();
  const { can } = useWorkspace();
  const [day, setDay] = useState(card.scheduledOn ?? "");
  const [pending, setPending] = useState(false);
  const editable =
    can("routings", "write") &&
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
          json: { scheduledOn: day || null },
        }),
      );
      toast.success(day ? "Scheduled day saved" : "Schedule cleared");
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
      {day && (
        <Button type="button" variant="ghost" disabled={pending} onClick={() => setDay("")}>
          Clear date
        </Button>
      )}
      <Button type="submit" variant="outline" disabled={pending || (day || null) === card.scheduledOn}>
        Save schedule
      </Button>
    </form>
  );
}
