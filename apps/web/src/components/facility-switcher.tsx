"use client";

import { facilityNounLabel, type FacilitySelection } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@knotworking/ui/components/dropdown-menu";
import { Label } from "@knotworking/ui/components/label";
import { SidebarMenuButton, SidebarMenuItem } from "@knotworking/ui/components/sidebar";
import { ChevronsUpDown, MapPin } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, useState } from "react";
import { groupByRegion, useFacilitySelection, withFacilityParam } from "@/lib/facilities";
import { useWorkspace } from "@/lib/workspace-store";

const ALL = "all";
const SEVERAL = "several";

/**
 * The facility switcher, under the workspace name in the sidebar (docs/plans/multi-site.md,
 * section 6). It filters what the member's own snapshot shows (scoped lists, team lists, due
 * views) and never asks the server for anything: the server has already left out what they can't
 * see. "All", one facility (grouped by region), or "Several…" (a checklist). Remembered on this
 * device; a page's `?facility=` wins over that, and choosing updates the link too. Hidden with one
 * facility. It renders its own sidebar menu item, so a hidden switcher leaves no empty `<li>`.
 */
export function FacilitySwitcher() {
  const { facilityNoun } = useWorkspace();
  const { selection, setSelection, offered, visible } = useFacilitySelection();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [several, setSeveral] = useState(false);
  if (!visible) return null;

  const plural = facilityNounLabel(facilityNoun, { plural: true });
  const lowerPlural = facilityNounLabel(facilityNoun, { plural: true, lower: true });
  const label =
    selection === ALL
      ? `All ${lowerPlural}`
      : selection.length === 1
        ? (offered.find((f) => f.id === selection[0])?.name ?? `All ${lowerPlural}`)
        : `${selection.length} ${lowerPlural}`;
  const radioValue = selection === ALL ? ALL : selection.length === 1 ? selection[0]! : SEVERAL;

  const choose = (next: FacilitySelection) => {
    setSelection(next);
    // A page opened with ?facility= keeps the link in step (it wins over the stored choice), so
    // it can be shared and the switcher never disagrees with it.
    const search = searchParams?.toString() ?? "";
    if (searchParams?.has("facility"))
      router.replace(`${pathname}?${withFacilityParam(search, next, offered)}`);
  };

  return (
    <SidebarMenuItem>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton
            tooltip={`${facilityNounLabel(facilityNoun)}: ${label}`}
            aria-label={`${facilityNounLabel(facilityNoun)}: ${label}`}
          >
            <MapPin />
            <span className="truncate">{label}</span>
            <ChevronsUpDown className="ml-auto" />
          </SidebarMenuButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          <DropdownMenuLabel>Show {lowerPlural}</DropdownMenuLabel>
          {/* Each item chooses on select, so picking the one already checked still applies it. */}
          <DropdownMenuRadioGroup value={radioValue}>
            <DropdownMenuRadioItem value={ALL} onSelect={() => choose(ALL)}>
              All {lowerPlural}
            </DropdownMenuRadioItem>
            {groupByRegion(offered).map(({ region, facilities }) => (
              <Fragment key={region ?? ""}>
                {region && (
                  <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                    {region}
                  </DropdownMenuLabel>
                )}
                <DropdownMenuGroup>
                  {facilities.map((f) => (
                    <DropdownMenuRadioItem key={f.id} value={f.id} onSelect={() => choose([f.id])}>
                      <span className="truncate">{f.name}</span>
                      <span className="ml-auto pl-3 text-xs text-muted-foreground">{f.code}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuGroup>
              </Fragment>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setSeveral(true)}>Several {lowerPlural}…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <SeveralDialog
        open={several}
        onOpenChange={setSeveral}
        title={`Show several ${lowerPlural}`}
        plural={plural}
        offered={offered}
        initial={selection === ALL ? offered.map((f) => f.id) : [...selection]}
        onApply={(ids) => {
          choose(ids.length === 0 || ids.length === offered.length ? ALL : ids);
          setSeveral(false);
        }}
      />
    </SidebarMenuItem>
  );
}

function SeveralDialog({
  open,
  onOpenChange,
  title,
  plural,
  offered,
  initial,
  onApply,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  plural: string;
  offered: readonly { id: string; code: string; name: string; region?: string | null }[];
  initial: string[];
  onApply: (ids: string[]) => void;
}) {
  const [chosen, setChosen] = useState<string[]>(initial);
  const [wasOpen, setWasOpen] = useState(open);
  // Each opening starts from the current selection.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setChosen(initial);
  }
  const toggle = (id: string, on: boolean) =>
    setChosen((current) => (on ? [...new Set([...current, id])] : current.filter((c) => c !== id)));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Lists and due views show records at the {plural.toLowerCase()} you tick.
          </DialogDescription>
        </DialogHeader>
        <div role="group" aria-label={plural} className="flex max-h-80 flex-col gap-3 overflow-y-auto">
          {groupByRegion(offered).map(({ region, facilities }) => (
            <div key={region ?? ""} className="flex flex-col gap-2">
              {region && <p className="text-xs text-muted-foreground">{region}</p>}
              {facilities.map((f) => (
                <div key={f.id} className="flex items-center gap-2">
                  <Checkbox
                    id={`facility-several-${f.id}`}
                    checked={chosen.includes(f.id)}
                    onCheckedChange={(on) => toggle(f.id, on === true)}
                  />
                  <Label htmlFor={`facility-several-${f.id}`}>
                    {f.name} <span className="text-muted-foreground">({f.code})</span>
                  </Label>
                </div>
              ))}
            </div>
          ))}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <Button onClick={() => onApply(chosen)} disabled={chosen.length === 0}>
            Show
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
