import { formatMoney } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import Link from "next/link";
import { ExpenseStatusBadge } from "@/components/expense-status";
import type { ExpenseClaimRow } from "@/lib/api";

export function ExpenseClaimList({
  claims,
  slug,
  nextCursor,
  q,
  path,
  view,
}: {
  claims: ExpenseClaimRow[];
  slug: string;
  nextCursor: string | null;
  q?: string;
  path: string;
  view?: string;
}) {
  const params = new URLSearchParams({ ...(q ? { q } : {}), ...(view ? { view } : {}) });
  return (
    <div className="space-y-4">
      <form action={path} className="flex max-w-lg gap-2" role="search">
        {view && <input type="hidden" name="view" value={view} />}
        <Input
          name="q"
          aria-label="Search claims"
          placeholder="Search claims"
          maxLength={200}
          defaultValue={q}
        />
        <Button variant="outline">Search</Button>
      </form>
      {claims.length ? (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-left text-sm">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th scope="col" className="p-3 font-medium">
                  Claim
                </th>
                {view && (
                  <th scope="col" className="p-3 font-medium">
                    Claimant
                  </th>
                )}
                <th scope="col" className="p-3 font-medium">
                  Status
                </th>
                <th scope="col" className="p-3 text-right font-medium">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {claims.map((claim) => (
                <tr key={claim.id} className="border-t">
                  <td className="p-3 font-medium">
                    <Link className="hover:underline" href={`/${slug}/expenses/${claim.id}`}>
                      {claim.title}
                    </Link>
                  </td>
                  {view && <td className="p-3">{claim.claimantName}</td>}
                  <td className="p-3">
                    <ExpenseStatusBadge status={claim.status} />
                  </td>
                  <td className="p-3 text-right whitespace-nowrap tabular-nums">
                    {formatMoney(Number(claim.gross), claim.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="rounded-lg border p-5 text-sm text-muted-foreground">
          {q ? "No matching claims." : "No claims to show."}
        </p>
      )}
      {nextCursor && (
        <Button variant="outline" size="sm" asChild>
          <Link
            href={`${path}?${new URLSearchParams({ ...Object.fromEntries(params), before: nextCursor })}`}
          >
            Older claims
          </Link>
        </Button>
      )}
    </div>
  );
}
