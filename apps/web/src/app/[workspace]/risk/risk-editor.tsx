"use client";

import { riskStatuses, riskWriteSchema, type RiskMatrix } from "@knotworking/core";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { getRisk } from "@/lib/api";
import { unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import {
  control,
  Field,
  labelFor,
  OwnerSelect,
  RatingFields,
  ratingOf,
  riskApi,
  textarea,
  valueOf,
  WriteForm,
} from "./forms";

export function RiskEditor({
  matrix,
  risk,
  onCancel,
}: {
  matrix: RiskMatrix;
  risk?: Awaited<ReturnType<typeof getRisk>>["risk"];
  onCancel: () => void;
}) {
  const { slug, viewer } = useWorkspace();
  const [draft] = useState(risk);
  const router = useRouter();
  return (
    <WriteForm
      submit={draft ? "Save risk" : "Create risk"}
      onCancel={onCancel}
      onSave={async (data) => {
        const input = riskWriteSchema.parse({
          title: valueOf(data, "title"),
          category: valueOf(data, "category"),
          ownerId: valueOf(data, "ownerId"),
          description: valueOf(data, "description"),
          cause: valueOf(data, "cause"),
          consequence: valueOf(data, "consequence"),
          status: valueOf(data, "status"),
          reviewEveryDays: Number(valueOf(data, "reviewEveryDays")),
          nextReviewOn: valueOf(data, "nextReviewOn") || undefined,
          inherent: ratingOf(data, "inherent"),
          residual: ratingOf(data, "residual"),
        });
        const api = riskApi().risks;
        if (draft) {
          await unwrap(
            api[":id"].$patch({
              param: { slug, id: draft.id },
              json: { ...input, revision: draft.revision },
            }),
          );
          onCancel();
        } else {
          const risk = await unwrap(api.$post({ param: { slug }, json: input }));
          router.push(`/${slug}/risk/${risk.id}`);
        }
      }}
    >
      <Field label="Title">
        <input name="title" className={control} defaultValue={draft?.title} required maxLength={300} />
      </Field>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Category">
          <input name="category" className={control} defaultValue={draft?.category} required maxLength={80} />
        </Field>
        <Field label="Risk owner">
          <OwnerSelect current={draft ? draft.ownerId : viewer.id} />
        </Field>
        <Field label="Status">
          <select name="status" className={control} defaultValue={draft?.status ?? "open"}>
            {riskStatuses.map((status) => (
              <option key={status} value={status}>
                {labelFor(status)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Description">
        <textarea
          name="description"
          className={textarea}
          defaultValue={draft?.description}
          maxLength={10000}
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Cause">
          <textarea name="cause" className={textarea} defaultValue={draft?.cause} maxLength={10000} />
        </Field>
        <Field label="Consequence">
          <textarea
            name="consequence"
            className={textarea}
            defaultValue={draft?.consequence}
            maxLength={10000}
          />
        </Field>
        <RatingFields
          name="inherent"
          label="Inherent risk"
          matrix={matrix}
          initial={draft?.inherent ?? { likelihood: 1, impact: 1 }}
        />
        <RatingFields
          name="residual"
          label="Residual risk"
          matrix={matrix}
          initial={draft?.residual ?? { likelihood: 1, impact: 1 }}
        />
        <Field label="Review every (days)">
          <input
            name="reviewEveryDays"
            type="number"
            className={control}
            min={1}
            max={3650}
            defaultValue={draft?.reviewEveryDays ?? 90}
            required
          />
        </Field>
        <Field label="Next review date">
          <input name="nextReviewOn" type="date" className={control} defaultValue={draft?.nextReviewOn} />
        </Field>
      </div>
    </WriteForm>
  );
}
