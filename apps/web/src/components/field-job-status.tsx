import {
  fieldJobPriorityLabels,
  fieldJobStatusLabels,
  type FieldJobPriority,
  type FieldJobStatus,
} from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";

const statusVariant: Record<FieldJobStatus, "default" | "secondary" | "destructive" | "outline"> = {
  unscheduled: "outline",
  scheduled: "secondary",
  en_route: "default",
  on_site: "default",
  completed: "secondary",
  signed_off: "outline",
  cancelled: "outline",
};

/** A field job's status in words: work in progress stands out. */
export function FieldJobStatusBadge({ status }: { status: FieldJobStatus }) {
  return <Badge variant={statusVariant[status]}>{fieldJobStatusLabels[status]}</Badge>;
}

/** High and urgent jobs are flagged; normal and low ones say nothing. */
export function FieldJobPriorityBadge({ priority }: { priority: FieldJobPriority }) {
  if (priority !== "high" && priority !== "urgent") return null;
  return (
    <Badge variant={priority === "urgent" ? "destructive" : "outline"}>
      {fieldJobPriorityLabels[priority]}
    </Badge>
  );
}
