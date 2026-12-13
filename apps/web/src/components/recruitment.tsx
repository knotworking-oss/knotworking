"use client";

import {
  dateInZone,
  recruitmentApplicationStatusLabels,
  recruitmentEmploymentTypeLabels,
  recruitmentEmploymentTypes,
  recruitmentOfferStatusLabels,
  recruitmentOfferTransitions,
  recruitmentOpeningStatusLabels,
  recruitmentOpeningStatuses,
  recruitmentRecommendationLabels,
  recruitmentRecommendations,
  recruitmentRejectionReasonLabels,
  recruitmentRejectionReasons,
  recruitmentSalaryPeriodLabels,
  recruitmentSalaryPeriods,
  zonedInstant,
  type RecruitmentApplicationStatus,
  type RecruitmentOfferStatus,
  type RecruitmentOpeningStatus,
  type RecruitmentStageKind,
} from "@knotworking/core";
import { Badge } from "@knotworking/ui/components/badge";
import { Button } from "@knotworking/ui/components/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import { Textarea } from "@knotworking/ui/components/textarea";
import { cn } from "@knotworking/ui/lib/utils";
import { CalendarPlus, GripVertical, PencilLine, Plus, ShieldOff, UserCheck } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, type DragEvent } from "react";
import { toast } from "sonner";
import { HaccpDialog as FormDialog } from "@/components/haccp-forms";
import { browserApi, errorMessage, unwrap } from "@/lib/auth-client";
import { useFormatDateTime, useWorkspaceTimeZone } from "@/lib/workspace-time";
import { useWorkspace } from "@/lib/workspace-store";

const recruitmentApi = () => browserApi().v1.workspaces[":slug"].recruitment;
const selectClass = "h-9 w-full rounded-md border bg-background px-3 text-sm";

/** The values of the dialog form that holds the element with this id. */
function formData(id: string): FormData {
  const form = document.getElementById(id)?.closest("form");
  if (!form) throw new Error("The form has gone; close the dialog and try again");
  return new FormData(form);
}

// ─── Badges ──────────────────────────────────────────────────────────────────

const openingTone: Record<RecruitmentOpeningStatus, "default" | "secondary" | "outline"> = {
  draft: "outline",
  open: "default",
  on_hold: "secondary",
  filled: "secondary",
  closed: "outline",
};
export function OpeningStatusBadge({ status }: { status: RecruitmentOpeningStatus }) {
  return <Badge variant={openingTone[status]}>{recruitmentOpeningStatusLabels[status]}</Badge>;
}

export function ApplicationStatusBadge({ status }: { status: RecruitmentApplicationStatus }) {
  return (
    <Badge variant={status === "active" ? "secondary" : status === "hired" ? "default" : "outline"}>
      {recruitmentApplicationStatusLabels[status]}
    </Badge>
  );
}

export function OfferStatusBadge({ status }: { status: RecruitmentOfferStatus }) {
  return (
    <Badge variant={status === "accepted" ? "default" : status === "made" ? "secondary" : "outline"}>
      {recruitmentOfferStatusLabels[status]}
    </Badge>
  );
}

/** The workspace's members, for hiring teams and interviewers. */
function useMembers() {
  const { idx } = useWorkspace();
  const users = idx.boot.users;
  return useMemo(() => users.map((u) => ({ id: u.id, name: u.name })), [users]);
}

// ─── Openings ────────────────────────────────────────────────────────────────

export interface EditableOpening {
  id: string;
  title: string;
  department: string | null;
  location: string | null;
  employmentType: string;
  hiringManagerId: string | null;
  hiringTeamIds: string[];
  headcount: number;
  status: RecruitmentOpeningStatus;
  description: string | null;
  revision: number;
}

function OpeningDialog({
  slug,
  opening,
  onClose,
}: {
  slug: string;
  opening?: EditableOpening;
  onClose: () => void;
}) {
  const router = useRouter();
  const members = useMembers();
  const [team, setTeam] = useState<string[]>(opening?.hiringTeamIds ?? []);
  return (
    <FormDialog
      title={opening ? "Edit opening" : "New opening"}
      description="Openings are visible to everyone with Recruitment access. Only managers and the hiring team (with write access) see candidates."
      submitLabel={opening ? "Save" : "Create opening"}
      wide
      onClose={onClose}
      onSubmit={async () => {
        const data = formData("recruitment-opening-form");
        const text = (k: string) => String(data.get(k) ?? "").trim();
        const fields = {
          title: text("title"),
          department: text("department") || null,
          location: text("location") || null,
          employmentType: text("employmentType") as never,
          hiringManagerId: text("hiringManagerId") || null,
          hiringTeamIds: team,
          headcount: Number(text("headcount") || 1),
          description: text("description") || null,
        };
        if (opening) {
          await unwrap(
            recruitmentApi().openings[":id"].$patch({
              param: { slug, id: opening.id },
              json: { ...fields, status: text("status") as never, expectedRevision: opening.revision },
            }),
          );
          return "Opening saved";
        }
        const created = await unwrap(
          recruitmentApi().openings.$post({
            param: { slug },
            json: { ...fields, status: text("status") === "open" ? "open" : "draft" },
          }),
        );
        router.push(`/${slug}/recruitment/openings/${created.id}`);
        return "Opening created";
      }}
    >
      <div id="recruitment-opening-form" role="group">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="opening-title">Title</FieldLabel>
            <Input id="opening-title" name="title" required maxLength={200} defaultValue={opening?.title} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="opening-department">Team or department</FieldLabel>
              <Input id="opening-department" name="department" defaultValue={opening?.department ?? ""} />
            </Field>
            <Field>
              <FieldLabel htmlFor="opening-location">Location</FieldLabel>
              <Input id="opening-location" name="location" defaultValue={opening?.location ?? ""} />
            </Field>
            <Field>
              <FieldLabel htmlFor="opening-type">Employment type</FieldLabel>
              <select
                id="opening-type"
                name="employmentType"
                className={selectClass}
                defaultValue={opening?.employmentType ?? "full_time"}
              >
                {recruitmentEmploymentTypes.map((t) => (
                  <option key={t} value={t}>
                    {recruitmentEmploymentTypeLabels[t]}
                  </option>
                ))}
              </select>
            </Field>
            <Field>
              <FieldLabel htmlFor="opening-headcount">Headcount</FieldLabel>
              <Input
                id="opening-headcount"
                name="headcount"
                type="number"
                min={1}
                max={1000}
                defaultValue={opening?.headcount ?? 1}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="opening-manager">Hiring manager</FieldLabel>
              <select
                id="opening-manager"
                name="hiringManagerId"
                className={selectClass}
                defaultValue={opening?.hiringManagerId ?? ""}
              >
                <option value="">None</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field>
              <FieldLabel htmlFor="opening-status">Status</FieldLabel>
              <select
                id="opening-status"
                name="status"
                className={selectClass}
                defaultValue={opening?.status ?? "draft"}
              >
                {(opening ? recruitmentOpeningStatuses : (["draft", "open"] as const)).map((s) => (
                  <option key={s} value={s}>
                    {recruitmentOpeningStatusLabels[s]}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field>
            <FieldLabel>Hiring team</FieldLabel>
            <FieldDescription>
              They see this opening&apos;s candidates when they have Recruitment write access.
            </FieldDescription>
            <div className="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2 sm:grid-cols-2">
              {members.map((m) => (
                <label key={m.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={team.includes(m.id)}
                    onChange={(e) =>
                      setTeam((t) => (e.target.checked ? [...t, m.id] : t.filter((id) => id !== m.id)))
                    }
                  />
                  {m.name}
                </label>
              ))}
            </div>
          </Field>
          <Field>
            <FieldLabel htmlFor="opening-description">Description</FieldLabel>
            <Textarea
              id="opening-description"
              name="description"
              rows={5}
              defaultValue={opening?.description ?? ""}
            />
          </Field>
        </FieldGroup>
      </div>
    </FormDialog>
  );
}

export function NewOpeningButton({ slug }: { slug: string }) {
  const { can } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (!can("recruitment", "manage")) return null;
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus /> New opening
      </Button>
      {open && <OpeningDialog slug={slug} onClose={() => setOpen(false)} />}
    </>
  );
}

export function EditOpeningButton({ slug, opening }: { slug: string; opening: EditableOpening }) {
  const { can } = useWorkspace();
  const [open, setOpen] = useState(false);
  if (!can("recruitment", "manage")) return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <PencilLine /> Edit
      </Button>
      {open && <OpeningDialog slug={slug} opening={opening} onClose={() => setOpen(false)} />}
    </>
  );
}

// ─── Pipeline board ──────────────────────────────────────────────────────────

export interface BoardStage {
  id: string;
  name: string;
  kind: RecruitmentStageKind;
}
export interface BoardCard {
  id: string;
  candidateName: string;
  stageId: string;
  status: RecruitmentApplicationStatus;
  revision: number;
  source: string | null;
  nextInterviewAt: string | Date | null;
}

/**
 * The opening's pipeline: one column per stage. Cards drag between active stages (the move needs
 * the revision the board was loaded with); the hired column is reached only by hiring. Rejected
 * and withdrawn cards stay in their stage, dimmed, when "Show closed" is on.
 */
export function PipelineBoard({
  slug,
  stages,
  cards,
}: {
  slug: string;
  stages: readonly BoardStage[];
  cards: readonly BoardCard[];
}) {
  const router = useRouter();
  const formatDateTime = useFormatDateTime();
  const [showClosed, setShowClosed] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [local, setLocal] = useState<Record<string, string>>({});
  const visible = cards.filter((c) => showClosed || c.status === "active" || c.status === "hired");

  async function move(card: BoardCard, stage: BoardStage) {
    if (stage.kind === "hired") {
      toast.error("Open the application and hire the candidate to move them to Hired");
      return;
    }
    if (card.status !== "active" || card.stageId === stage.id) return;
    setLocal((l) => ({ ...l, [card.id]: stage.id }));
    try {
      await unwrap(
        recruitmentApi().applications[":id"].move.$post({
          param: { slug, id: card.id },
          json: { stageId: stage.id, expectedRevision: card.revision },
        }),
      );
      toast.success(`${card.candidateName} moved to ${stage.name}`);
      router.refresh();
    } catch (err) {
      setLocal(({ [card.id]: _gone, ...rest }) => rest);
      toast.error(errorMessage(err));
    }
  }

  const drop = (stage: BoardStage) => (e: DragEvent) => {
    e.preventDefault();
    setOver(null);
    const card = cards.find((c) => c.id === e.dataTransfer.getData("text/plain"));
    if (card) void move(card, stage);
  };

  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm text-muted-foreground">
        <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} />
        Show rejected and withdrawn
      </label>
      <div className="flex gap-3 overflow-x-auto pb-2" role="list" aria-label="Pipeline">
        {stages.map((stage) => {
          const column = visible.filter((c) => (local[c.id] ?? c.stageId) === stage.id);
          return (
            <section
              key={stage.id}
              role="listitem"
              aria-label={stage.name}
              onDragOver={(e) => {
                if (stage.kind === "hired") return;
                e.preventDefault();
                setOver(stage.id);
              }}
              onDragLeave={() => setOver((o) => (o === stage.id ? null : o))}
              onDrop={drop(stage)}
              className={cn(
                "flex w-64 shrink-0 flex-col gap-2 rounded-lg bg-muted/50 p-2",
                over === stage.id && "ring-2 ring-ring/40",
              )}
            >
              <h3 className="flex items-center justify-between px-1 text-sm font-medium">
                {stage.name}
                <span className="text-xs text-muted-foreground tabular-nums">
                  {column.filter((c) => c.status === "active" || c.status === "hired").length}
                </span>
              </h3>
              {column.map((card) => (
                <article
                  key={card.id}
                  draggable={card.status === "active"}
                  onDragStart={(e) => {
                    e.dataTransfer.setData("text/plain", card.id);
                    setDragging(card.id);
                  }}
                  onDragEnd={() => setDragging(null)}
                  className={cn(
                    "rounded-md border bg-background p-2 text-sm shadow-xs",
                    card.status !== "active" && card.status !== "hired" && "opacity-60",
                    dragging === card.id && "opacity-40",
                  )}
                >
                  <div className="flex items-start gap-1">
                    {card.status === "active" && (
                      <GripVertical className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <Link
                      href={`/${slug}/recruitment/applications/${card.id}`}
                      className="min-w-0 flex-1 truncate font-medium hover:underline"
                    >
                      {card.candidateName}
                    </Link>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                    {card.status !== "active" && <ApplicationStatusBadge status={card.status} />}
                    {card.source && <span>{card.source}</span>}
                    {card.nextInterviewAt && <span>Interview {formatDateTime(card.nextInterviewAt)}</span>}
                  </div>
                  {card.status === "active" && (
                    <label className="mt-2 block text-xs text-muted-foreground">
                      <span className="sr-only">Move {card.candidateName} to</span>
                      <select
                        className="h-7 w-full rounded border bg-background px-1 text-xs"
                        value={local[card.id] ?? card.stageId}
                        onChange={(e) => {
                          const to = stages.find((s) => s.id === e.target.value);
                          if (to) void move(card, to);
                        }}
                      >
                        {stages.map((s) => (
                          <option key={s.id} value={s.id} disabled={s.kind === "hired"}>
                            {s.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </article>
              ))}
            </section>
          );
        })}
      </div>
    </div>
  );
}

/** "Add candidate" on an opening the viewer hires for. */
export function AddApplicationButton({ slug, openingId }: { slug: string; openingId: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus /> Add candidate
      </Button>
      {open && (
        <FormDialog
          title="Add a candidate"
          description="Personal data: only recruitment managers and this opening's hiring team see it. Attach a CV on the candidate's page."
          submitLabel="Add"
          onClose={() => setOpen(false)}
          onSubmit={async () => {
            const data = formData("recruitment-candidate-form");
            const text = (k: string) => String(data.get(k) ?? "").trim();
            const created = await unwrap(
              recruitmentApi().applications.$post({
                param: { slug },
                json: {
                  openingId,
                  candidate: {
                    firstName: text("firstName"),
                    lastName: text("lastName"),
                    email: text("email") || null,
                    phone: text("phone") || null,
                    source: text("source") || null,
                  },
                },
              }),
            );
            router.push(`/${slug}/recruitment/applications/${created.id}`);
            return "Candidate added";
          }}
        >
          <CandidateFields id="recruitment-candidate-form" />
        </FormDialog>
      )}
    </>
  );
}

function CandidateFields({
  id,
  candidate,
}: {
  id: string;
  candidate?: {
    firstName: string;
    lastName: string;
    email: string | null;
    phone: string | null;
    source: string | null;
    notes?: string | null;
  };
}) {
  return (
    <div id={id} role="group">
      <FieldGroup>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor={`${id}-first`}>First name</FieldLabel>
            <Input
              id={`${id}-first`}
              name="firstName"
              required
              maxLength={100}
              defaultValue={candidate?.firstName}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-last`}>Last name</FieldLabel>
            <Input
              id={`${id}-last`}
              name="lastName"
              required
              maxLength={100}
              defaultValue={candidate?.lastName}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-email`}>Email</FieldLabel>
            <Input id={`${id}-email`} name="email" type="email" defaultValue={candidate?.email ?? ""} />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${id}-phone`}>Phone</FieldLabel>
            <Input id={`${id}-phone`} name="phone" defaultValue={candidate?.phone ?? ""} />
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor={`${id}-source`}>Source</FieldLabel>
          <Input
            id={`${id}-source`}
            name="source"
            placeholder="Job board, referral, agency…"
            defaultValue={candidate?.source ?? ""}
          />
        </Field>
        {candidate && (
          <Field>
            <FieldLabel htmlFor={`${id}-notes`}>Notes</FieldLabel>
            <Textarea id={`${id}-notes`} name="notes" rows={3} defaultValue={candidate.notes ?? ""} />
          </Field>
        )}
      </FieldGroup>
    </div>
  );
}

// ─── Candidates ──────────────────────────────────────────────────────────────

export function CandidateActions({
  slug,
  candidate,
}: {
  slug: string;
  candidate: {
    id: string;
    firstName: string;
    lastName: string;
    email: string | null;
    phone: string | null;
    source: string | null;
    notes: string | null;
    revision: number;
    anonymisedAt: string | Date | null;
  };
}) {
  const { can } = useWorkspace();
  const [editing, setEditing] = useState(false);
  const [erasing, setErasing] = useState(false);
  if (candidate.anonymisedAt || !can("recruitment", "write")) return null;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
        <PencilLine /> Edit
      </Button>
      {can("recruitment", "manage") && (
        <Button size="sm" variant="outline" onClick={() => setErasing(true)}>
          <ShieldOff /> Anonymise
        </Button>
      )}
      {editing && (
        <FormDialog
          title="Edit candidate"
          description="Personal data: only recruitment managers and the hiring teams of their openings see it."
          submitLabel="Save"
          onClose={() => setEditing(false)}
          onSubmit={async () => {
            const data = formData("recruitment-candidate-edit");
            const text = (k: string) => String(data.get(k) ?? "").trim();
            await unwrap(
              recruitmentApi().candidates[":id"].$patch({
                param: { slug, id: candidate.id },
                json: {
                  firstName: text("firstName"),
                  lastName: text("lastName"),
                  email: text("email") || null,
                  phone: text("phone") || null,
                  source: text("source") || null,
                  notes: text("notes") || null,
                  expectedRevision: candidate.revision,
                },
              }),
            );
            return "Candidate saved";
          }}
        >
          <CandidateFields id="recruitment-candidate-edit" candidate={candidate} />
        </FormDialog>
      )}
      {erasing && (
        <FormDialog
          title="Anonymise this candidate?"
          description="This clears their name, contact details, source, notes and free text from their history, feedback and offers. Files become inaccessible immediately. Storage cleanup can take longer. Ratings, stages and dates stay."
          submitLabel="Anonymise"
          onClose={() => setErasing(false)}
          onSubmit={async () => {
            const result = await unwrap(
              recruitmentApi().candidates[":id"].anonymise.$post({ param: { slug, id: candidate.id } }),
            );
            return result.fileCleanup === "pending"
              ? "Candidate anonymised. File deletion is pending."
              : "Candidate anonymised";
          }}
        >
          <p className="text-sm text-muted-foreground">This can&apos;t be undone.</p>
        </FormDialog>
      )}
    </>
  );
}

// ─── Applications ────────────────────────────────────────────────────────────

type ApplicationDialog = "reject" | "withdraw" | "reopen" | "hire" | "interview" | "offer" | null;

export function ApplicationActions({
  slug,
  application,
  stages,
  canSchedule,
  acceptedOfferStart,
  liveOffer,
}: {
  slug: string;
  application: { id: string; status: RecruitmentApplicationStatus; stageId: string; revision: number };
  stages: readonly BoardStage[];
  canSchedule: boolean;
  acceptedOfferStart: string | null;
  liveOffer: boolean;
}) {
  const { can } = useWorkspace();
  const router = useRouter();
  const [dialog, setDialog] = useState<ApplicationDialog>(null);
  const close = () => setDialog(null);
  const app = () => recruitmentApi().applications[":id"];
  const param = { slug, id: application.id };
  const expectedRevision = application.revision;
  if (!can("recruitment", "write")) return null;
  const active = application.status === "active";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {active && (
        <label className="flex items-center gap-2 text-sm">
          Stage
          <select
            className="h-8 rounded-md border bg-background px-2 text-sm"
            value={application.stageId}
            onChange={async (e) => {
              try {
                await unwrap(
                  app().move.$post({ param, json: { stageId: e.target.value, expectedRevision } }),
                );
                toast.success("Moved");
                router.refresh();
              } catch (err) {
                toast.error(errorMessage(err));
              }
            }}
          >
            {stages.map((s) => (
              <option key={s.id} value={s.id} disabled={s.kind === "hired"}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {active && canSchedule && (
        <Button size="sm" variant="outline" onClick={() => setDialog("interview")}>
          <CalendarPlus /> Schedule interview
        </Button>
      )}
      {active && can("recruitment", "manage") && !liveOffer && (
        <Button size="sm" variant="outline" onClick={() => setDialog("offer")}>
          Make offer
        </Button>
      )}
      {active && can("recruitment", "manage") && can("people", "write") && (
        <Button size="sm" onClick={() => setDialog("hire")}>
          <UserCheck /> Hire
        </Button>
      )}
      {active && (
        <>
          <Button size="sm" variant="outline" onClick={() => setDialog("reject")}>
            Reject
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setDialog("withdraw")}>
            Withdrawn
          </Button>
        </>
      )}
      {(application.status === "rejected" || application.status === "withdrawn") && (
        <Button size="sm" variant="outline" onClick={() => setDialog("reopen")}>
          Reopen
        </Button>
      )}
      {dialog === "reject" && (
        <FormDialog
          title="Reject application"
          description="The card stays in its stage, marked rejected. A live offer is withdrawn."
          submitLabel="Reject"
          onClose={close}
          onSubmit={async () => {
            const data = formData("recruitment-reject");
            await unwrap(
              app().reject.$post({
                param,
                json: {
                  reason: String(data.get("reason")) as never,
                  note: String(data.get("note") ?? "").trim() || null,
                  expectedRevision,
                },
              }),
            );
            return "Application rejected";
          }}
        >
          <div id="recruitment-reject" role="group">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="reject-reason">Reason</FieldLabel>
                <select id="reject-reason" name="reason" className={selectClass}>
                  {recruitmentRejectionReasons.map((r) => (
                    <option key={r} value={r}>
                      {recruitmentRejectionReasonLabels[r]}
                    </option>
                  ))}
                </select>
              </Field>
              <Field>
                <FieldLabel htmlFor="reject-note">Note</FieldLabel>
                <Textarea id="reject-note" name="note" rows={3} />
              </Field>
            </FieldGroup>
          </div>
        </FormDialog>
      )}
      {(dialog === "withdraw" || dialog === "reopen") && (
        <FormDialog
          title={dialog === "withdraw" ? "Mark as withdrawn" : "Reopen application"}
          description={
            dialog === "withdraw"
              ? "The candidate stepped back. A live offer is withdrawn."
              : "The application goes back into the pipeline in the stage it stopped at."
          }
          submitLabel={dialog === "withdraw" ? "Mark withdrawn" : "Reopen"}
          onClose={close}
          onSubmit={async () => {
            const data = formData("recruitment-state");
            const json = { note: String(data.get("note") ?? "").trim() || null, expectedRevision };
            await unwrap((dialog === "withdraw" ? app().withdraw : app().reopen).$post({ param, json }));
            return dialog === "withdraw" ? "Marked withdrawn" : "Application reopened";
          }}
        >
          <div id="recruitment-state" role="group">
            <Field>
              <FieldLabel htmlFor="state-note">Note</FieldLabel>
              <Textarea id="state-note" name="note" rows={3} />
            </Field>
          </div>
        </FormDialog>
      )}
      {dialog === "hire" && (
        <FormDialog
          title="Hire this candidate"
          description="Creates their People record with their name, the opening's title and department and the start date. No contact details or salary are copied."
          submitLabel="Hire"
          onClose={close}
          onSubmit={async () => {
            const data = formData("recruitment-hire");
            const startDate = String(data.get("startDate") ?? "");
            await unwrap(
              app().hire.$post({ param, json: { expectedRevision, ...(startDate ? { startDate } : {}) } }),
            );
            return "Hired: added to People";
          }}
        >
          <div id="recruitment-hire" role="group">
            <Field>
              <FieldLabel htmlFor="hire-start">Start date</FieldLabel>
              <Input id="hire-start" name="startDate" type="date" defaultValue={acceptedOfferStart ?? ""} />
            </Field>
          </div>
        </FormDialog>
      )}
      {dialog === "interview" && (
        <InterviewDialog slug={slug} applicationId={application.id} onClose={close} />
      )}
      {dialog === "offer" && <OfferDialog slug={slug} applicationId={application.id} onClose={close} />}
    </div>
  );
}

// ─── Interviews ──────────────────────────────────────────────────────────────

export function InterviewDialog({
  slug,
  applicationId,
  onClose,
}: {
  slug: string;
  applicationId: string;
  onClose: () => void;
}) {
  const timeZone = useWorkspaceTimeZone();
  const members = useMembers();
  const { idx, can } = useWorkspace();
  const meetings = can("calendar")
    ? idx.boot.meetings.filter((m) => m.status !== "cancelled" && Date.parse(String(m.endsAt)) > Date.now())
    : [];
  const [interviewers, setInterviewers] = useState<string[]>([]);
  const today = dateInZone(new Date(), timeZone);
  return (
    <FormDialog
      title="Schedule an interview"
      description={`Interviewers must be on the opening's hiring team with write access. Times are in ${timeZone}.`}
      submitLabel="Schedule"
      onClose={onClose}
      onSubmit={async () => {
        const data = formData("recruitment-interview");
        const text = (k: string) => String(data.get(k) ?? "").trim();
        const date = text("date");
        const meetingId = text("meetingId");
        await unwrap(
          recruitmentApi().applications[":id"].interviews.$post({
            param: { slug, id: applicationId },
            json: {
              ...(text("title") ? { title: text("title") } : {}),
              startsAt: zonedInstant(date, text("start"), timeZone).toISOString(),
              endsAt: zonedInstant(date, text("end"), timeZone).toISOString(),
              location: text("location") || null,
              interviewerIds: interviewers,
              ...(meetingId ? { meetingId } : {}),
            },
          }),
        );
        return "Interview scheduled";
      }}
    >
      <div id="recruitment-interview" role="group">
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="interview-title">Title</FieldLabel>
            <Input id="interview-title" name="title" placeholder="Defaults to the stage's name" />
            <FieldDescription>
              Interviewers see this in their notifications: don&apos;t use the candidate&apos;s name.
            </FieldDescription>
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field>
              <FieldLabel htmlFor="interview-date">Date</FieldLabel>
              <Input id="interview-date" name="date" type="date" required defaultValue={today} />
            </Field>
            <Field>
              <FieldLabel htmlFor="interview-start">Start</FieldLabel>
              <Input id="interview-start" name="start" type="time" required defaultValue="10:00" />
            </Field>
            <Field>
              <FieldLabel htmlFor="interview-end">End</FieldLabel>
              <Input id="interview-end" name="end" type="time" required defaultValue="11:00" />
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor="interview-location">Location</FieldLabel>
            <Input id="interview-location" name="location" placeholder="Room, address or video link" />
          </Field>
          {meetings.length > 0 && (
            <Field>
              <FieldLabel htmlFor="interview-meeting">Calendar meeting</FieldLabel>
              <select id="interview-meeting" name="meetingId" className={selectClass} defaultValue="">
                <option value="">None</option>
                {meetings.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.title}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field>
            <FieldLabel>Interviewers</FieldLabel>
            <div className="grid max-h-40 gap-1 overflow-y-auto rounded-md border p-2 sm:grid-cols-2">
              {members.map((m) => (
                <label key={m.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={interviewers.includes(m.id)}
                    onChange={(e) =>
                      setInterviewers((t) =>
                        e.target.checked ? [...t, m.id] : t.filter((id) => id !== m.id),
                      )
                    }
                  />
                  {m.name}
                </label>
              ))}
            </div>
          </Field>
        </FieldGroup>
      </div>
    </FormDialog>
  );
}

/** Cancel or complete an interview (hiring team). */
export function InterviewStatusButtons({
  slug,
  interview,
}: {
  slug: string;
  interview: { id: string; status: string; revision: number };
}) {
  const router = useRouter();
  const { can } = useWorkspace();
  if (interview.status !== "scheduled" || !can("recruitment", "write")) return null;
  const set = async (status: "completed" | "cancelled") => {
    try {
      await unwrap(
        recruitmentApi().interviews[":id"].$patch({
          param: { slug, id: interview.id },
          json: { status, expectedRevision: interview.revision },
        }),
      );
      toast.success(status === "completed" ? "Marked complete" : "Interview cancelled");
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => void set("completed")}>
        Mark complete
      </Button>
      <Button size="sm" variant="ghost" onClick={() => void set("cancelled")}>
        Cancel
      </Button>
    </>
  );
}

/** The viewer's own feedback for an interview: once, and final. */
export function FeedbackForm({ slug, interviewId }: { slug: string; interviewId: string }) {
  const router = useRouter();
  const [rating, setRating] = useState(3);
  const [recommendation, setRecommendation] = useState<(typeof recruitmentRecommendations)[number]>("yes");
  const [notes, setNotes] = useState("");
  const [pending, setPending] = useState(false);
  return (
    <form
      className="space-y-2 rounded-md border p-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        try {
          await unwrap(
            recruitmentApi().interviews[":id"].feedback.$post({
              param: { slug, id: interviewId },
              json: { rating, recommendation, notes: notes.trim() || null },
            }),
          );
          toast.success("Feedback submitted");
          router.refresh();
        } catch (err) {
          toast.error(errorMessage(err));
        } finally {
          setPending(false);
        }
      }}
    >
      <p className="text-sm font-medium">Your feedback</p>
      <p className="text-xs text-muted-foreground">
        You&apos;ll see the other interviewers&apos; feedback once yours is in. It can&apos;t be changed
        afterwards.
      </p>
      <div className="flex flex-wrap gap-3">
        <label className="flex items-center gap-2 text-sm">
          Rating
          <select
            className="h-8 rounded-md border bg-background px-2"
            value={rating}
            onChange={(e) => setRating(Number(e.target.value))}
          >
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n} / 5
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">
          Recommendation
          <select
            className="h-8 rounded-md border bg-background px-2"
            value={recommendation}
            onChange={(e) => setRecommendation(e.target.value as typeof recommendation)}
          >
            {recruitmentRecommendations.map((r) => (
              <option key={r} value={r}>
                {recruitmentRecommendationLabels[r]}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Textarea aria-label="Notes" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
      <Button size="sm" type="submit" disabled={pending}>
        Submit feedback
      </Button>
    </form>
  );
}

// ─── Offers ──────────────────────────────────────────────────────────────────

function OfferDialog({
  slug,
  applicationId,
  onClose,
}: {
  slug: string;
  applicationId: string;
  onClose: () => void;
}) {
  return (
    <FormDialog
      title="Make an offer"
      description="Visible to recruitment managers and the opening's hiring team."
      submitLabel="Save offer"
      onClose={onClose}
      onSubmit={async () => {
        const data = formData("recruitment-offer");
        const text = (k: string) => String(data.get(k) ?? "").trim();
        await unwrap(
          recruitmentApi().applications[":id"].offers.$post({
            param: { slug, id: applicationId },
            json: {
              salary: text("salary"),
              salaryPeriod: text("salaryPeriod") as never,
              startDate: text("startDate") || null,
              notes: text("notes") || null,
              status: text("status") === "made" ? "made" : "draft",
            },
          }),
        );
        return "Offer saved";
      }}
    >
      <div id="recruitment-offer" role="group">
        <FieldGroup>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="offer-salary">Salary</FieldLabel>
              <Input id="offer-salary" name="salary" inputMode="decimal" required />
            </Field>
            <Field>
              <FieldLabel htmlFor="offer-period">Per</FieldLabel>
              <select id="offer-period" name="salaryPeriod" className={selectClass} defaultValue="year">
                {recruitmentSalaryPeriods.map((p) => (
                  <option key={p} value={p}>
                    {recruitmentSalaryPeriodLabels[p]}
                  </option>
                ))}
              </select>
            </Field>
            <Field>
              <FieldLabel htmlFor="offer-start">Start date</FieldLabel>
              <Input id="offer-start" name="startDate" type="date" />
            </Field>
            <Field>
              <FieldLabel htmlFor="offer-status">Status</FieldLabel>
              <select id="offer-status" name="status" className={selectClass} defaultValue="draft">
                <option value="draft">Draft</option>
                <option value="made">Made to the candidate</option>
              </select>
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor="offer-notes">Notes</FieldLabel>
            <Textarea id="offer-notes" name="notes" rows={3} />
          </Field>
        </FieldGroup>
      </div>
    </FormDialog>
  );
}

/** Move an offer along: made, accepted, declined, withdrawn (manage). */
export function OfferStatusButtons({
  slug,
  offer,
}: {
  slug: string;
  offer: { id: string; status: RecruitmentOfferStatus; revision: number };
}) {
  const router = useRouter();
  const { can } = useWorkspace();
  if (!can("recruitment", "manage")) return null;
  const next = recruitmentOfferTransitions[offer.status];
  return (
    <>
      {next.map((status) => (
        <Button
          key={status}
          size="sm"
          variant="ghost"
          onClick={async () => {
            try {
              await unwrap(
                recruitmentApi().offers[":id"].$patch({
                  param: { slug, id: offer.id },
                  json: { status, expectedRevision: offer.revision },
                }),
              );
              toast.success(`Offer ${recruitmentOfferStatusLabels[status].toLowerCase()}`);
              router.refresh();
            } catch (err) {
              toast.error(errorMessage(err));
            }
          }}
        >
          {status === "made" ? "Mark made" : recruitmentOfferStatusLabels[status]}
        </Button>
      ))}
    </>
  );
}

// ─── Settings ────────────────────────────────────────────────────────────────

export function RecruitmentSettingsForm({
  slug,
  settings,
}: {
  slug: string;
  settings: {
    stageTemplate: { name: string; kind: RecruitmentStageKind }[];
    rejectedRetentionMonths: number | null;
    revision: number;
  };
}) {
  const router = useRouter();
  const { can } = useWorkspace();
  const [stages, setStages] = useState(
    settings.stageTemplate.filter((s) => s.kind === "active").map((s) => s.name),
  );
  const [hired, setHired] = useState(settings.stageTemplate.find((s) => s.kind === "hired")?.name ?? "Hired");
  const [months, setMonths] = useState(settings.rejectedRetentionMonths?.toString() ?? "");
  const [pending, setPending] = useState(false);
  const manager = can("recruitment", "manage");
  return (
    <form
      className="max-w-xl space-y-6"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        try {
          await unwrap(
            recruitmentApi().settings.$put({
              param: { slug },
              json: {
                stageTemplate: [
                  ...stages.map((name) => ({ name: name.trim(), kind: "active" as const })),
                  { name: hired.trim(), kind: "hired" as const },
                ],
                rejectedRetentionMonths: months ? Number(months) : null,
                expectedRevision: settings.revision,
              },
            }),
          );
          toast.success("Recruitment settings saved");
          router.refresh();
        } catch (err) {
          toast.error(errorMessage(err));
        } finally {
          setPending(false);
        }
      }}
    >
      <fieldset disabled={!manager} className="space-y-2">
        <legend className="text-sm font-medium">Default pipeline</legend>
        <p className="text-xs text-muted-foreground">
          New openings copy these stages. Existing openings keep their own; edit them on the opening.
        </p>
        {stages.map((name, i) => (
          <div key={i} className="flex gap-2">
            <Input
              aria-label={`Stage ${i + 1}`}
              value={name}
              required
              maxLength={60}
              onChange={(e) => setStages((s) => s.map((v, j) => (j === i ? e.target.value : v)))}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={stages.length <= 1}
              onClick={() => setStages((s) => s.filter((_, j) => j !== i))}
            >
              Remove
            </Button>
          </div>
        ))}
        <Button type="button" size="sm" variant="outline" onClick={() => setStages((s) => [...s, ""])}>
          <Plus /> Add stage
        </Button>
        <Field>
          <FieldLabel htmlFor="hired-stage">Final stage (reached by hiring)</FieldLabel>
          <Input
            id="hired-stage"
            value={hired}
            required
            maxLength={60}
            onChange={(e) => setHired(e.target.value)}
          />
        </Field>
      </fieldset>
      <fieldset disabled={!manager} className="space-y-2">
        <legend className="text-sm font-medium">Retention</legend>
        <Field>
          <FieldLabel htmlFor="retention">Anonymise rejected candidates after (months)</FieldLabel>
          <Input
            id="retention"
            type="number"
            min={1}
            max={120}
            placeholder="Keep"
            value={months}
            onChange={(e) => setMonths(e.target.value)}
          />
          <FieldDescription>
            The notification sweep anonymises candidates after this many months without an application or
            since their last rejection or withdrawal. Active and hired candidates are excluded. Leave empty to
            keep them.
          </FieldDescription>
        </Field>
      </fieldset>
      {manager && (
        <Button type="submit" disabled={pending}>
          Save settings
        </Button>
      )}
    </form>
  );
}

// ─── An opening's stages ─────────────────────────────────────────────────────

/** Rename, add, reorder or remove an opening's active stages (manage). A stage in use can't go. */
export function OpeningStagesEditor({
  slug,
  openingId,
  revision,
  stages: initial,
}: {
  slug: string;
  openingId: string;
  revision: number;
  stages: readonly BoardStage[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [stages, setStages] = useState(
    initial.map((s) => ({ id: s.id as string | undefined, name: s.name, kind: s.kind })),
  );
  const [pending, setPending] = useState(false);
  if (!open)
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <PencilLine /> Edit stages
      </Button>
    );
  const active = stages.filter((s) => s.kind === "active");
  const hired = stages.find((s) => s.kind === "hired");
  const swap = (i: number, j: number) =>
    setStages((s) => {
      const list = s.filter((x) => x.kind === "active");
      [list[i], list[j]] = [list[j]!, list[i]!];
      return [...list, ...s.filter((x) => x.kind === "hired")];
    });
  return (
    <form
      className="max-w-xl space-y-2 rounded-lg border p-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        try {
          await unwrap(
            recruitmentApi().openings[":id"].stages.$put({
              param: { slug, id: openingId },
              json: {
                stages: stages.map((s) => ({
                  ...(s.id ? { id: s.id } : {}),
                  name: s.name.trim(),
                  kind: s.kind,
                })),
                expectedRevision: revision,
              },
            }),
          );
          toast.success("Stages saved");
          setOpen(false);
          router.refresh();
        } catch (err) {
          toast.error(errorMessage(err));
        } finally {
          setPending(false);
        }
      }}
    >
      <p className="text-sm font-medium">Stages</p>
      <p className="text-xs text-muted-foreground">A stage with applications in it can&apos;t be removed.</p>
      {active.map((stage, i) => (
        <div key={stage.id ?? `new-${i}`} className="flex gap-1">
          <Input
            aria-label={`Stage ${i + 1}`}
            value={stage.name}
            required
            maxLength={60}
            onChange={(e) =>
              setStages((s) => s.map((x) => (x === stage ? { ...x, name: e.target.value } : x)))
            }
          />
          <Button type="button" size="sm" variant="ghost" disabled={i === 0} onClick={() => swap(i, i - 1)}>
            Up
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={i === active.length - 1}
            onClick={() => swap(i, i + 1)}
          >
            Down
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={active.length <= 1}
            onClick={() => setStages((s) => s.filter((x) => x !== stage))}
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() =>
          setStages((s) => [
            ...s.filter((x) => x.kind === "active"),
            { id: undefined, name: "", kind: "active" },
            ...s.filter((x) => x.kind === "hired"),
          ])
        }
      >
        <Plus /> Add stage
      </Button>
      {hired && (
        <Field>
          <FieldLabel htmlFor="opening-hired-stage">Final stage (reached by hiring)</FieldLabel>
          <Input
            id="opening-hired-stage"
            value={hired.name}
            required
            maxLength={60}
            onChange={(e) =>
              setStages((s) => s.map((x) => (x === hired ? { ...x, name: e.target.value } : x)))
            }
          />
        </Field>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={pending}>
          Save stages
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
