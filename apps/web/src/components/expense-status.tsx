import type { ExpenseStatus } from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";

const labels: Record<ExpenseStatus, string> = {
  draft: "Draft",
  submitted: "Submitted",
  approved: "Approved",
  rejected: "Rejected",
  paid: "Paid",
};

export function ExpenseStatusBadge({ status }: { status: ExpenseStatus }) {
  return (
    <Badge variant={status === "rejected" ? "destructive" : status === "draft" ? "outline" : "secondary"}>
      {labels[status]}
    </Badge>
  );
}
