"use client";

import {
  facilityNounLabel,
  type FacilityCap,
  type FacilityNoun,
  type FacilityScope,
  type MemberFacilityAccessUpdateInput,
} from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import { Button } from "@knotworking/ui/components/button";
import { Card } from "@knotworking/ui/components/card";
import { Checkbox } from "@knotworking/ui/components/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@knotworking/ui/components/dialog";
import { Label } from "@knotworking/ui/components/label";
import { RadioGroup, RadioGroupItem } from "@knotworking/ui/components/radio-group";
import { Spinner } from "@knotworking/ui/components/spinner";
import { Pencil } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import type { FacilityOption } from "@/components/facilities";
import type { getMemberFacilityAccess } from "@/lib/api";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { groupByRegion } from "@/lib/facilities";

type MemberAccess = Awaited<ReturnType<typeof getMemberFacilityAccess>>["members"][number];

const selectClass =
  "h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

/** What the editor holds while a member's access is being changed. */
export interface FacilityAccessDraft {
  scope: FacilityScope;
  caps: Record<string, FacilityCap>;
  defaultFacilityId: string | null;
}

export const draftOf = (member: MemberAccess): FacilityAccessDraft => ({
  scope: member.scope,
  caps: Object.fromEntries(member.facilities.map((f) => [f.facilityId, f.cap])),
  defaultFacilityId: member.defaultFacilityId,
});

/**
 * The request body for a draft: `all` sends no list; `selected` sends each ticked facility with its
 * cap. A default facility that is no longer among the member's facilities is cleared.
 */
export function accessPayload(draft: FacilityAccessDraft): MemberFacilityAccessUpdateInput {
  const facilities =
    draft.scope === "selected"
      ? Object.entries(draft.caps).map(([facilityId, cap]) => ({ facilityId, cap }))
      : [];
  const keepsDefault =
    draft.defaultFacilityId !== null &&
    (draft.scope === "all" || facilities.some((f) => f.facilityId === draft.defaultFacilityId));
  return { scope: draft.scope, facilities, defaultFacilityId: keepsDefault ? draft.defaultFacilityId : null };
}

/**
 * Settings → Members → Facility access (owners and admins), next to module access. Each member sees
 * every facility, or selected ones with `full` or `read` at each. Owners and admins always see every
 * facility, so their rows can't be edited. A change reaches the member's open clients through the
 * sync log (`facility_access`), which fetch a new snapshot.
 */
export function FacilityAccessManager({
  slug,
  members,
  facilities,
  noun,
}: {
  slug: string;
  members: MemberAccess[];
  facilities: FacilityOption[];
  noun: FacilityNoun | null;
}) {
  const [editing, setEditing] = useState<MemberAccess | null>(null);
  const lowerPlural = facilityNounLabel(noun, { plural: true, lower: true });
  const nameOf = (id: string) => facilities.find((f) => f.id === id)?.code ?? "Unknown";
  return (
    <section
      className="workspace-content flex flex-col gap-3 pb-10"
      aria-labelledby="facility-access-heading"
    >
      <h2 id="facility-access-heading" className="font-medium">
        {facilityNounLabel(noun)} access
      </h2>
      <p className="text-sm text-muted-foreground">
        Members see records at the {lowerPlural} they have. Shared data (tasks, documents, items, recipes)
        isn&apos;t limited. Owners and admins always see every {facilityNounLabel(noun, { lower: true })}.
      </p>
      <Card className="py-0">
        <ul>
          {members.map((m) => (
            <li
              key={m.userId}
              className="flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm last:border-b-0"
            >
              <span className="min-w-40 flex-1 font-medium">{m.name}</span>
              <span className="flex flex-wrap gap-1">
                {m.scope === "all" ? (
                  <Badge variant="secondary">All {lowerPlural}</Badge>
                ) : m.facilities.length === 0 ? (
                  <Badge variant="outline">No {lowerPlural}</Badge>
                ) : (
                  m.facilities.map((f) => (
                    <Badge key={f.facilityId} variant="outline">
                      {nameOf(f.facilityId)}
                      {f.cap === "read" ? " · read only" : ""}
                    </Badge>
                  ))
                )}
              </span>
              {m.locked ? (
                <span className="text-xs text-muted-foreground">Always all ({m.role})</span>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Edit ${facilityNounLabel(noun, { lower: true })} access of ${m.name}`}
                  onClick={() => setEditing(m)}
                >
                  <Pencil /> Edit
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Card>
      <FacilityAccessDialog
        slug={slug}
        member={editing}
        facilities={facilities}
        noun={noun}
        onOpenChange={(open) => !open && setEditing(null)}
      />
    </section>
  );
}

export function FacilityAccessDialog({
  slug,
  member,
  facilities,
  noun,
  onOpenChange,
}: {
  slug: string;
  member: MemberAccess | null;
  facilities: FacilityOption[];
  noun: FacilityNoun | null;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<FacilityAccessDraft | null>(null);
  const [shown, setShown] = useState<MemberAccess | null>(null);
  const [pending, setPending] = useState(false);
  if (member !== shown) {
    setShown(member);
    setDraft(member ? draftOf(member) : null);
  }
  const plural = facilityNounLabel(noun, { plural: true });
  const lower = facilityNounLabel(noun, { plural: true, lower: true });
  const choosable = facilities.filter((f) => f.status !== "archived" || (draft && f.id in draft.caps));

  const toggle = (ids: string[], on: boolean) =>
    setDraft((d) => {
      if (!d) return d;
      const caps = { ...d.caps };
      for (const id of ids) {
        if (on) caps[id] ??= "full";
        else delete caps[id];
      }
      return { ...d, caps };
    });

  async function save() {
    if (!member || !draft) return;
    setPending(true);
    try {
      await unwrap(
        browserApi().v1.workspaces[":slug"].members[":userId"]["facility-access"].$put({
          param: { slug, userId: member.userId },
          json: accessPayload(draft),
        }),
      );
      toast.success(`${member.name}'s ${lower} updated`);
      onOpenChange(false);
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  const defaultOptions =
    draft?.scope === "all" ? choosable : choosable.filter((f) => draft && f.id in draft.caps);
  return (
    <Dialog open={member !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {plural} for {member?.name}
          </DialogTitle>
          <DialogDescription>
            Their module access still applies. Read only lets them look but not change anything at that{" "}
            {facilityNounLabel(noun, { lower: true })}.
          </DialogDescription>
        </DialogHeader>
        {draft && (
          <div className="flex flex-col gap-4">
            <RadioGroup
              aria-label={`Which ${lower}`}
              value={draft.scope}
              onValueChange={(scope) => setDraft({ ...draft, scope: scope as FacilityScope })}
            >
              <div className="flex items-center gap-2">
                <RadioGroupItem value="all" id="facility-scope-all" />
                <Label htmlFor="facility-scope-all">All {lower}, including new ones</Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem value="selected" id="facility-scope-selected" />
                <Label htmlFor="facility-scope-selected">Selected {lower}</Label>
              </div>
            </RadioGroup>
            {draft.scope === "selected" && (
              <div role="group" aria-label={plural} className="flex max-h-72 flex-col gap-3 overflow-y-auto">
                {choosable.length === 0 && <p className="text-sm text-muted-foreground">No {lower} yet.</p>}
                {groupByRegion(choosable).map(({ region, facilities: inRegion }) => (
                  <div key={region ?? ""} className="flex flex-col gap-2">
                    {region && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">{region}</span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            toggle(
                              inRegion.map((f) => f.id),
                              true,
                            )
                          }
                        >
                          Select all in {region}
                        </Button>
                      </div>
                    )}
                    {inRegion.map((f) => {
                      const cap = draft.caps[f.id];
                      return (
                        <div key={f.id} className="flex flex-wrap items-center gap-2">
                          <Checkbox
                            id={`facility-grant-${f.id}`}
                            checked={cap !== undefined}
                            onCheckedChange={(on) => toggle([f.id], on === true)}
                          />
                          <Label htmlFor={`facility-grant-${f.id}`} className="flex-1">
                            {f.name} <span className="text-muted-foreground">({f.code})</span>
                          </Label>
                          {cap !== undefined && (
                            <select
                              aria-label={`Access at ${f.name}`}
                              className={selectClass}
                              value={cap}
                              onChange={(event) =>
                                setDraft({
                                  ...draft,
                                  caps: { ...draft.caps, [f.id]: event.target.value as FacilityCap },
                                })
                              }
                            >
                              <option value="full">Full</option>
                              <option value="read">Read only</option>
                            </select>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            )}
            {defaultOptions.length > 1 && (
              <label className="grid gap-1 text-sm">
                Starts on
                <select
                  className={selectClass}
                  value={draft.defaultFacilityId ?? ""}
                  onChange={(event) => setDraft({ ...draft, defaultFacilityId: event.target.value || null })}
                >
                  <option value="">All their {lower}</option>
                  {defaultOptions.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.code})
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <Button disabled={pending} onClick={save}>
            {pending && <Spinner />} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
