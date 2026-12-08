"use client";

import { riskMatrixSchema } from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { useState } from "react";
import type { getRiskMatrix } from "@/lib/api";
import { unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { control, Field, labelFor, riskApi, valueOf, WriteForm } from "../forms";

export function RiskMatrixEditor({ data }: { data: Awaited<ReturnType<typeof getRiskMatrix>> }) {
  const { slug } = useWorkspace();
  const [bands, setBands] = useState(data.matrix.bands.map((band, id) => ({ ...band, id })));
  const [nextId, setNextId] = useState(bands.length);
  return (
    <WriteForm
      submit="Save matrix"
      onSave={async (form) => {
        const matrix = riskMatrixSchema.parse({
          likelihood: data.matrix.likelihood.map((_, i) => valueOf(form, `likelihood${i}`)),
          impact: data.matrix.impact.map((_, i) => valueOf(form, `impact${i}`)),
          bands: bands.map(({ id }) => ({
            label: valueOf(form, `label${id}`),
            maxScore: Number(valueOf(form, `score${id}`)),
            colour: valueOf(form, `colour${id}`),
          })),
        });
        await unwrap(riskApi().matrix.$put({ param: { slug }, json: { matrix, revision: data.revision } }));
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {(["likelihood", "impact"] as const).map((axis) => (
          <fieldset key={axis} className="space-y-2 rounded-lg border p-3">
            <legend className="px-1 font-medium">{labelFor(axis)} scale</legend>
            {data.matrix[axis].map((label, i) => (
              <Field key={i} label={`${labelFor(axis)} ${i + 1}`}>
                <input
                  className={control}
                  name={`${axis}${i}`}
                  defaultValue={label}
                  required
                  maxLength={80}
                />
              </Field>
            ))}
          </fieldset>
        ))}
      </div>
      <fieldset className="space-y-3 rounded-lg border p-3">
        <legend className="px-1 font-medium">Bands</legend>
        {bands.map((band, i) => (
          <div
            className="grid gap-2 rounded border p-2 sm:grid-cols-[2fr_1fr_1fr_auto] sm:items-end"
            key={band.id}
          >
            <Field label={`Band ${i + 1} name`}>
              <input
                className={control}
                name={`label${band.id}`}
                defaultValue={band.label}
                required
                maxLength={80}
              />
            </Field>
            <Field label="Maximum score">
              <input
                className={control}
                name={`score${band.id}`}
                type="number"
                min={1}
                max={25}
                defaultValue={band.maxScore}
                required
              />
            </Field>
            <Field label="Colour">
              <input
                className="h-9 w-full rounded border"
                name={`colour${band.id}`}
                type="color"
                defaultValue={band.colour}
              />
            </Field>
            <Button
              variant="outline"
              size="sm"
              type="button"
              disabled={bands.length <= 1}
              onClick={() => setBands(bands.filter((b) => b.id !== band.id))}
            >
              Remove
            </Button>
          </div>
        ))}
        <Button
          variant="outline"
          type="button"
          size="sm"
          disabled={bands.length >= 10}
          onClick={() => {
            setBands([...bands, { id: nextId, label: "", maxScore: 25, colour: "#e5e7eb" }]);
            setNextId(nextId + 1);
          }}
        >
          Add band
        </Button>
      </fieldset>
    </WriteForm>
  );
}
