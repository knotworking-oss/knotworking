"use client";

import { riskReviewSchema, type RiskAssessment } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { RecordAttachments } from "@/components/record-attachments";
import { RiskScore } from "@/components/risk-register";
import type { getRisk, getRiskActivity, getRiskReviews } from "@/lib/api";
import { unwrap } from "@/lib/auth-client";
import { relativeTime } from "@/lib/relative-time";
import { useWorkspace } from "@/lib/workspace-store";
import { Field, labelFor, RatingFields, ratingOf, riskApi, textarea, valueOf, WriteForm } from "../forms";
import { RiskEditor } from "../risk-editor";
import { RiskActions, RiskControls, RiskReferences } from "./risk-treatment";

type Detail = Awaited<ReturnType<typeof getRisk>>;
type Reviews = Awaited<ReturnType<typeof getRiskReviews>>;
type Activity = Awaited<ReturnType<typeof getRiskActivity>>;

const activityLabels: Record<Activity["rows"][number]["kind"], string> = {
  created: "Created the risk",
  updated: "Updated the risk",
  control_added: "Added a control",
  control_updated: "Updated a control",
  control_removed: "Removed a control",
  action_added: "Added a treatment action",
  action_updated: "Updated a treatment action",
  action_removed: "Removed a treatment action",
  task_created: "Created a treatment task",
  reference_added: "Linked a record",
  reference_removed: "Removed a record link",
  review_recorded: "Recorded a review",
};

const fieldLabels: Record<string, string> = {
  ownerId: "Owner",
  reviewEveryDays: "Review cadence",
  nextReviewOn: "Next review",
  inherent: "Inherent score",
  residual: "Residual score",
};

export function RiskSection({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <section id={id} className="space-y-3 border-t pt-4">
      <h2 className="font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function ScorePair({ scores }: { scores: { inherent: RiskAssessment; residual: RiskAssessment } }) {
  return (
    <dl className="flex flex-wrap gap-x-6 gap-y-3">
      {(["inherent", "residual"] as const).map((kind) => {
        const score = scores[kind];
        return (
          <div key={kind} className="space-y-1">
            <dt className="text-sm font-medium">{labelFor(kind)} risk</dt>
            <dd>
              <RiskScore assessment={score} />
            </dd>
            <dd className="text-xs text-muted-foreground">
              {score.likelihood} {score.likelihoodLabel} × {score.impact} {score.impactLabel}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function RiskDetail({
  detail,
  reviews,
  activity,
  reviewOffset,
  activityOffset,
}: {
  detail: Detail;
  reviews: Reviews;
  activity: Activity;
  reviewOffset: number;
  activityOffset: number;
}) {
  const { can, idx } = useWorkspace();
  const [editing, setEditing] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const { risk, matrix } = detail;
  const write = can("risk", "write");
  const person = (id: string | null) => (id ? (idx.users.get(id)?.name ?? "Former member") : "Unassigned");
  const historyHref = (kind: "reviews" | "activity", offset: number) => {
    const query = { reviews: reviewOffset, activity: activityOffset, [kind]: offset };
    return `?${new URLSearchParams({ reviews: String(query.reviews), activity: String(query.activity) })}#${kind}`;
  };
  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold">{risk.title}</h1>
          <p className="text-sm text-muted-foreground">
            {risk.category} · {labelFor(risk.status)} · {person(risk.ownerId)}
          </p>
        </div>
        {write && !editing && (
          <Button variant="outline" onClick={() => setEditing(true)}>
            Edit risk
          </Button>
        )}
      </header>
      {editing && write ? (
        <RiskEditor matrix={matrix} risk={risk} onCancel={() => setEditing(false)} />
      ) : (
        <>
          <dl className="grid gap-3 sm:grid-cols-2">
            {(["description", "cause", "consequence"] as const)
              .filter((field) => risk[field])
              .map((field) => (
                <div className={field === "description" ? "sm:col-span-2" : undefined} key={field}>
                  <dt className="text-sm font-medium">{labelFor(field)}</dt>
                  <dd className="text-sm whitespace-pre-wrap text-muted-foreground">{risk[field]}</dd>
                </div>
              ))}
          </dl>
          <ScorePair scores={risk.scores} />
        </>
      )}
      <RiskControls riskId={risk.id} controls={detail.controls} />
      <RiskActions riskId={risk.id} actions={detail.actions} />
      <RiskReferences riskId={risk.id} references={detail.references} />
      <RiskSection title="Attachments">
        <RecordAttachments key={risk.status} entityType="risk_register_risk" entityId={risk.id} />
      </RiskSection>
      <RiskSection title="Reviews" id="reviews">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>
            Every {risk.reviewEveryDays} days
            {risk.status !== "closed" && ` · Next review ${risk.nextReviewOn}`}
          </span>
          {write && risk.status !== "closed" && !reviewing && (
            <Button variant="outline" size="sm" onClick={() => setReviewing(true)}>
              Record review
            </Button>
          )}
        </div>
        {write && risk.status !== "closed" && reviewing && (
          <ReviewForm
            risk={risk}
            matrix={matrix}
            matrixRevision={detail.matrixRevision}
            onClose={() => setReviewing(false)}
          />
        )}
        {reviews.rows.length ? (
          <ol className="divide-y rounded-lg border">
            {reviews.rows.map((review) => (
              <li key={review.id} className="space-y-3 p-3">
                <div className="flex flex-wrap items-baseline gap-3 text-sm">
                  <time className="font-medium" dateTime={review.reviewedOn}>
                    {review.reviewedOn}
                  </time>
                  <span className="text-muted-foreground">
                    {review.actorId ? person(review.actorId) : "Former member"} · Next review{" "}
                    {review.nextReviewOn}
                  </span>
                </div>
                <p className="text-sm whitespace-pre-wrap">{review.notes}</p>
                <ScorePair scores={review.scores} />
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm text-muted-foreground">No reviews recorded.</p>
        )}
        <HistoryLinks
          previous={reviewOffset ? historyHref("reviews", Math.max(0, reviewOffset - 30)) : null}
          next={reviews.nextOffset === null ? null : historyHref("reviews", reviews.nextOffset)}
          label="Review history"
        />
      </RiskSection>
      <RiskSection title="Activity" id="activity">
        <ol className="divide-y rounded-lg border">
          {activity.rows.map((event) => (
            <li key={event.id} className="flex flex-wrap justify-between gap-2 p-3 text-sm">
              <span>
                <span className="font-medium">{event.actorId ? person(event.actorId) : "Former member"}</span>{" "}
                · {activityLabels[event.kind]}
                {event.fields.length > 0 &&
                  ` (${event.fields.map((field) => fieldLabels[field] ?? labelFor(field)).join(", ")})`}
                {event.source === "token" && " via API token"}
              </span>
              <time className="text-muted-foreground" dateTime={event.createdAt}>
                {relativeTime(event.createdAt)}
              </time>
            </li>
          ))}
        </ol>
        <HistoryLinks
          previous={activityOffset ? historyHref("activity", Math.max(0, activityOffset - 30)) : null}
          next={activity.nextOffset === null ? null : historyHref("activity", activity.nextOffset)}
          label="Risk activity"
        />
      </RiskSection>
    </>
  );
}

function ReviewForm({
  risk,
  matrix,
  matrixRevision,
  onClose,
}: {
  risk: Detail["risk"];
  matrix: Detail["matrix"];
  matrixRevision: Detail["matrixRevision"];
  onClose: () => void;
}) {
  const { slug } = useWorkspace();
  const [initial] = useState(() => ({ risk, matrix, matrixRevision }));
  return (
    <div className="rounded-lg border p-3">
      <WriteForm
        submit="Save review"
        onCancel={onClose}
        onSave={async (data) => {
          const json = riskReviewSchema.parse({
            revision: initial.risk.revision,
            matrixRevision: initial.matrixRevision,
            notes: valueOf(data, "notes"),
            inherent: ratingOf(data, "inherent"),
            residual: ratingOf(data, "residual"),
          });
          await unwrap(riskApi().risks[":id"].reviews.$post({ param: { slug, id: risk.id }, json }));
          onClose();
        }}
      >
        <Field label="Review notes">
          <textarea name="notes" className={textarea} required maxLength={10000} />
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <RatingFields
            name="inherent"
            label="Inherent risk"
            matrix={initial.matrix}
            initial={initial.risk.inherent}
          />
          <RatingFields
            name="residual"
            label="Residual risk"
            matrix={initial.matrix}
            initial={initial.risk.residual}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Saving updates the current scores and next review date and adds a permanent review record.
        </p>
      </WriteForm>
    </div>
  );
}

function HistoryLinks({
  previous,
  next,
  label,
}: {
  previous: string | null;
  next: string | null;
  label: string;
}) {
  if (!previous && !next) return null;
  return (
    <nav className="flex gap-3 text-sm" aria-label={label}>
      {previous && (
        <Link className="underline" href={previous}>
          Newer
        </Link>
      )}
      {next && (
        <Link className="underline" href={next}>
          Older
        </Link>
      )}
    </nav>
  );
}
