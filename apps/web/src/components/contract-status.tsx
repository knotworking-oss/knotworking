import { contractStatusLabels, type ContractStatus } from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";

const statusVariant: Record<ContractStatus, "default" | "secondary" | "destructive" | "outline"> = {
  draft: "outline",
  active: "secondary",
  expiring: "default",
  expired: "destructive",
  terminated: "outline",
  renewed: "outline",
};

/** A contract term's status in words: expiring and expired stand out. */
export function ContractStatusBadge({ status }: { status: ContractStatus }) {
  return <Badge variant={statusVariant[status]}>{contractStatusLabels[status]}</Badge>;
}
