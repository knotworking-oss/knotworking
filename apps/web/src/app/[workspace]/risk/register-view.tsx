"use client";

import { riskStatuses, type RiskMatrix } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { useState } from "react";
import type { getRisks } from "@/lib/api";
import { RiskScore } from "@/components/risk-register";
import { useWorkspace } from "@/lib/workspace-store";
import { control, Field, labelFor, OwnerSelect } from "./forms";
import { RiskEditor } from "./risk-editor";

export function RiskRegisterView({
  data,
  matrix,
  query,
}: {
  data: Awaited<ReturnType<typeof getRisks>>;
  matrix: RiskMatrix;
  query: Record<string, string>;
}) {
  const { slug, can, idx } = useWorkspace();
  const [creating, setCreating] = useState(false);
  const href = `/${slug}/risk`;
  const url = (offset: number) => `${href}?${new URLSearchParams({ ...query, offset: String(offset) })}`;
  const offset = Number(query.offset ?? 0);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" asChild>
          <Link href={`${href}/heat-map`}>Residual heat map</Link>
        </Button>
        {can("risk", "write") && !creating && <Button onClick={() => setCreating(true)}>New risk</Button>}
      </div>
      {creating && can("risk", "write") && (
        <section className="space-y-3 rounded-lg border p-4">
          <h2 className="font-semibold">New risk</h2>
          <RiskEditor matrix={matrix} onCancel={() => setCreating(false)} />
        </section>
      )}
      <form className="flex flex-wrap items-end gap-2" action={href} key={JSON.stringify(query)}>
        <Field label="Search">
          <input name="q" className={control} defaultValue={query.q} maxLength={200} />
        </Field>
        <Field label="Category">
          <select name="category" className={control} defaultValue={query.category ?? ""}>
            <option value="">All categories</option>
            {data.categories.map((category) => (
              <option key={category}>{category}</option>
            ))}
          </select>
        </Field>
        <Field label="Owner">
          <OwnerSelect current={query.ownerId} required={false} />
        </Field>
        <Field label="Status">
          <select name="status" className={control} defaultValue={query.status ?? ""}>
            <option value="">
              {query.likelihood || query.impact ? "All active statuses" : "All statuses"}
            </option>
            {riskStatuses.map((status) => (
              <option key={status} value={status}>
                {labelFor(status)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Review">
          <select name="review" className={control} defaultValue={query.review ?? ""}>
            <option value="">Any date</option>
            <option value="due">Due today</option>
            <option value="overdue">Overdue</option>
          </select>
        </Field>
        {query.likelihood && <input type="hidden" name="likelihood" value={query.likelihood} />}
        {query.impact && <input type="hidden" name="impact" value={query.impact} />}
        <Button variant="secondary">Apply filters</Button>
        <Button variant="ghost" asChild>
          <Link href={href}>Clear filters</Link>
        </Button>
      </form>
      {(query.likelihood || query.impact) && (
        <p className="text-sm text-muted-foreground">
          {query.likelihood ? `Residual likelihood ${query.likelihood} ` : ""}
          {query.impact ? `· Residual impact ${query.impact}` : ""}
        </p>
      )}
      {data.rows.length ? (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full min-w-[50rem] text-left text-sm">
            <thead className="bg-muted/50">
              <tr>
                {["Risk", "Owner", "Status", "Inherent", "Residual", "Next review"].map((column) => (
                  <th className="px-3 py-2" scope="col" key={column}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((risk) => (
                <tr key={risk.id} className="border-t">
                  <td className="px-3 py-2">
                    <Link href={`${href}/${risk.id}`} className="font-medium hover:underline">
                      {risk.title}
                    </Link>
                    <div className="text-xs text-muted-foreground">{risk.category}</div>
                  </td>
                  <td className="px-3 py-2">
                    {risk.ownerId ? (idx.users.get(risk.ownerId)?.name ?? "Former member") : "Unassigned"}
                  </td>
                  <td className="px-3 py-2">{labelFor(risk.status)}</td>
                  <td className="px-3 py-2">
                    <RiskScore assessment={risk.scores.inherent} />
                  </td>
                  <td className="px-3 py-2">
                    <RiskScore assessment={risk.scores.residual} />
                  </td>
                  <td className="px-3 py-2 whitespace-nowrap">
                    {risk.status === "closed" ? "—" : risk.nextReviewOn}
                    {risk.status !== "closed" && risk.nextReviewOn <= data.today && (
                      <div className="text-xs font-medium text-destructive">
                        {risk.nextReviewOn < data.today ? "Overdue" : "Due today"}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No risks match these filters.</p>
      )}
      {(offset > 0 || data.nextOffset !== null) && (
        <nav className="flex gap-3" aria-label="Register pages">
          {offset > 0 && (
            <Button variant="outline" size="sm" asChild>
              <Link href={url(Math.max(0, offset - Number(query.limit ?? 30)))}>Previous</Link>
            </Button>
          )}
          {data.nextOffset !== null && (
            <Button variant="outline" size="sm" asChild>
              <Link href={url(data.nextOffset)}>Next</Link>
            </Button>
          )}
        </nav>
      )}
    </div>
  );
}
