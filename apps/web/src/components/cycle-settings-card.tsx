"use client";

import { cycleEstimateScales, hasTeamFeature, type CycleEstimateScale } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@knotworking/ui/components/card";
import { Input } from "@knotworking/ui/components/input";
import { useState } from "react";
import { toast } from "sonner";
import type { Team } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";

const labels: Record<CycleEstimateScale, string> = {
  minutes: "Minutes",
  fibonacci: "Fibonacci points",
  linear: "Linear points",
  tshirt: "T-shirt sizes",
};

export function CycleSettingsCard({ team, canManage }: { team: Team; canManage: boolean }) {
  const { can, idx, slug, sync } = useWorkspace();
  if (!can("cycles") || !hasTeamFeature(team, "cycles")) return null;
  const saved = idx.boot.cycleSettings?.find((row) => row.id === team.id);
  return (
    <SettingsForm
      key={`${team.id}:${saved?.cadenceDays}:${saved?.estimateScale}`}
      teamId={team.id}
      cadenceDays={saved?.cadenceDays ?? 14}
      estimateScale={saved?.estimateScale ?? "minutes"}
      canManage={canManage && can("cycles", "manage") && can("tasks")}
      estimatesEnabled={hasTeamFeature(team, "estimates")}
      save={async (json) => {
        await unwrap(
          browserApi().v1.workspaces[":slug"].cycles[":teamId"].settings.$put({
            param: { slug, teamId: team.id },
            json,
          }),
        );
        await sync.store.pull();
      }}
    />
  );
}

function SettingsForm({
  teamId,
  cadenceDays,
  estimateScale,
  canManage,
  estimatesEnabled,
  save,
}: {
  teamId: string;
  cadenceDays: number;
  estimateScale: CycleEstimateScale;
  canManage: boolean;
  estimatesEnabled: boolean;
  save: (value: { cadenceDays: number; estimateScale: CycleEstimateScale }) => Promise<void>;
}) {
  const [days, setDays] = useState(cadenceDays);
  const [scale, setScale] = useState(estimateScale);
  const [pending, setPending] = useState(false);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Cycle cadence</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={async (event) => {
            event.preventDefault();
            setPending(true);
            try {
              await save({ cadenceDays: days, estimateScale: scale });
              toast.success("Cycle settings saved");
            } catch (err) {
              toast.error(errorMessage(err));
            } finally {
              setPending(false);
            }
          }}
        >
          <label className="space-y-1 text-sm" htmlFor={`cadence-${teamId}`}>
            <span>Cycle length (days)</span>
            <Input
              id={`cadence-${teamId}`}
              type="number"
              min={7}
              max={42}
              step={1}
              required
              disabled={!canManage || pending}
              value={Number.isNaN(days) ? "" : days}
              onChange={(event) => setDays(event.target.valueAsNumber)}
            />
          </label>
          {estimatesEnabled && (
            <label className="flex flex-col gap-1 text-sm">
              Estimate scale
              <select
                className="h-9 rounded-md border bg-background px-2"
                value={scale}
                disabled={!canManage || pending}
                onChange={(event) => setScale(event.target.value as CycleEstimateScale)}
              >
                {cycleEstimateScales.map((value) => (
                  <option key={value} value={value}>
                    {labels[value]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {canManage && (
            <Button type="submit" disabled={pending}>
              Save cadence
            </Button>
          )}
        </form>
        <p className="mt-3 text-sm text-muted-foreground">Changes apply to cycles created after this save.</p>
      </CardContent>
    </Card>
  );
}
