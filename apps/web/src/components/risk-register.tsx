import { assessRisk, type RiskAssessment, type RiskMatrix } from "@knotworking/core";
import Link from "next/link";

export function RiskScore({ assessment }: { assessment: RiskAssessment }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-sm whitespace-nowrap">
      <span
        className="size-2.5 shrink-0 rounded-full border border-black/25"
        style={{ backgroundColor: assessment.band.colour }}
      />
      {assessment.band.label} · {assessment.score}
    </span>
  );
}

export function RiskHeatMap({
  matrix,
  cells,
  registerHref,
}: {
  matrix: RiskMatrix;
  cells: Array<RiskAssessment & { count: number }>;
  registerHref?: string;
}) {
  const byCoordinates = new Map(cells.map((cell) => [`${cell.likelihood}:${cell.impact}`, cell]));
  return (
    <div className="space-y-4">
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full min-w-[38rem] table-fixed border-collapse text-center text-sm">
          <caption className="sr-only">
            Open, treating and accepted risks by residual likelihood and impact
          </caption>
          <thead className="bg-muted/60">
            <tr>
              <th className="p-3 text-left" scope="col">
                Likelihood ↓ / Impact →
              </th>
              {matrix.impact.map((label, i) => (
                <th className="p-3" key={i} scope="col">
                  {i + 1} · {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[5, 4, 3, 2, 1].map((likelihood) => (
              <tr key={likelihood}>
                <th className="border-t bg-muted/60 p-3 text-left" scope="row">
                  {likelihood} · {matrix.likelihood[likelihood - 1]}
                </th>
                {matrix.impact.map((_, i) => {
                  const impact = i + 1;
                  const assessment = assessRisk(matrix, { likelihood, impact });
                  const count = byCoordinates.get(`${likelihood}:${impact}`)?.count ?? 0;
                  const details = (
                    <>
                      <span className="block text-xl font-semibold tabular-nums">{count}</span>
                      <span className="text-xs">
                        {assessment.band.label} · {assessment.score}
                      </span>
                    </>
                  );
                  return (
                    <td
                      key={impact}
                      className="border-t border-l align-middle"
                      style={{
                        backgroundColor: `color-mix(in srgb, ${assessment.band.colour} 30%, var(--background))`,
                      }}
                    >
                      {registerHref && count > 0 ? (
                        <Link
                          aria-label={`${count} risks, likelihood ${likelihood}, impact ${impact}`}
                          className="block p-3 outline-offset-[-3px] hover:underline"
                          href={`${registerHref}?likelihood=${likelihood}&impact=${impact}`}
                        >
                          {details}
                        </Link>
                      ) : (
                        <div className="p-3">{details}</div>
                      )}
                      <div
                        aria-hidden
                        className="h-1.5"
                        style={{ backgroundColor: assessment.band.colour }}
                      />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul aria-label="Risk bands" className="flex flex-wrap gap-x-4 gap-y-2 text-sm text-muted-foreground">
        {matrix.bands.map((band, i) => (
          <li key={band.maxScore} className="flex items-center gap-2">
            <span
              aria-hidden
              className="size-3 rounded-full border border-black/25"
              style={{ backgroundColor: band.colour }}
            />
            {band.label} ({(matrix.bands[i - 1]?.maxScore ?? 0) + 1}–{band.maxScore})
          </li>
        ))}
      </ul>
    </div>
  );
}
