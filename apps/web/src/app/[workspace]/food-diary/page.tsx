import { kitchenDateSchema, type KitchenSnapshot } from "@knotworking/core";
import Link from "next/link";
import { SyncFacilityUrl } from "@/components/facilities";
import { getBootstrap, getKitchenChecks, getKitchenDay, getKitchenReview } from "@/lib/api";
import { selectedFacilityIds } from "@/lib/selected-facilities";
import { DiaryForms } from "./diary-forms";

function Evidence({ snapshot }: { snapshot: KitchenSnapshot }) {
  const checks = [
    ["Opening", snapshot.opening],
    ["Closing", snapshot.closing],
  ] as const;
  return (
    <div className="space-y-4">
      {checks.map(([label, check]) => (
        <section key={label} className="rounded-md border p-4">
          <h2 className="font-semibold">{label} check</h2>
          {check ? (
            <>
              <p>
                {check.templateName} · {check.outcome} · {check.performedByName ?? "Former staff member"}
              </p>
              {check.correctedByCheckId && (
                <p>This result was corrected. Select the replacement check before signing off.</p>
              )}
              {check.note && <p>{check.note}</p>}
              <ul className="list-disc pl-5">
                {check.results.map((result, i) => (
                  <li key={i}>
                    {result.prompt} — {result.result}
                    {result.note && ` · ${result.note}`}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>No completed check selected.</p>
          )}
        </section>
      ))}
      <section className="rounded-md border p-4">
        <h2 className="font-semibold">Probe readings</h2>
        {snapshot.probes.length ? (
          <ul className="list-disc pl-5">
            {snapshot.probes.map((probe) => (
              <li key={probe.id}>
                {probe.subject} · {probe.celsius} °C · {probe.measuredAt} · {probe.recordedByName}
                {probe.note && ` · ${probe.note}`}
              </li>
            ))}
          </ul>
        ) : (
          <p>No readings recorded.</p>
        )}
      </section>
    </div>
  );
}

export default async function KitchenDiaryPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{
    day?: string;
    review?: string;
    checks?: string;
    outlet?: string;
    facility?: string;
  }>;
}) {
  const [{ workspace: slug }, query] = await Promise.all([params, searchParams]);
  // One diary per outlet per day: the outlet picked here, else the switcher's when it shows one,
  // else the caller's own (the server decides).
  const [selected, { facilities }] = await Promise.all([
    selectedFacilityIds(slug, query.facility),
    getBootstrap(slug),
  ]);
  const outlets = facilities.filter((f) => f.status === "active");
  const picked =
    outlets.find((f) => f.id === query.outlet)?.id ??
    (selected && !selected.includes(",") ? selected : undefined);
  const data = await getKitchenDay(slug, kitchenDateSchema.safeParse(query.day).data, picked);
  const offset = /^\d{1,6}$/.test(query.checks ?? "") ? Number(query.checks) : 0;
  const [checks, review] = await Promise.all([
    getKitchenChecks(slug, data.day, offset, data.facilityId),
    query.review ? getKitchenReview(slug, data.day, query.review) : null,
  ]);
  const outlet = outlets.find((f) => f.id === data.facilityId);
  const page = `/${slug}/food-diary?day=${data.day}&outlet=${data.facilityId}${query.facility ? `&facility=${encodeURIComponent(query.facility)}` : ""}`;
  return (
    <main className="workspace-content space-y-6 py-8">
      <SyncFacilityUrl facility={query.facility} />
      <h1 className="text-xl font-semibold">
        Kitchen diary{outlet && outlets.length > 1 ? ` · ${outlet.name}` : ""}
      </h1>
      <form className="flex flex-wrap items-center gap-3">
        {query.facility && <input type="hidden" name="facility" value={query.facility} />}
        {outlets.length > 1 && (
          <label className="space-x-2">
            Outlet{" "}
            <select className="rounded border bg-background p-1" name="outlet" defaultValue={data.facilityId}>
              {outlets.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.code} · {f.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="space-x-2">
          Kitchen day <input type="date" name="day" defaultValue={data.day} required />
        </label>
        <button className="rounded-md border px-3 py-1" type="submit">
          Open day
        </button>
      </form>
      <p>{data.reviewed ? "Current evidence reviewed" : "Current evidence awaiting review"}</p>
      <Evidence snapshot={data.snapshot} />
      <DiaryForms
        key={`${data.facilityId}:${data.day}:${data.evidence}:${offset}`}
        slug={slug}
        data={data}
        checks={checks.checks}
      />
      {offset > 0 && (
        <Link className="mr-4 underline" href={`${page}&checks=${Math.max(0, offset - checks.limit)}`}>
          Previous check options
        </Link>
      )}
      {offset + checks.limit < checks.total && (
        <Link className="underline" href={`${page}&checks=${offset + checks.limit}`}>
          More check options
        </Link>
      )}
      <section className="space-y-2">
        <h2 className="font-semibold">Review history</h2>
        {data.reviews.length === 0 && <p>No reviews for this day.</p>}
        <ul className="space-y-2">
          {data.reviews.map((entry) => (
            <li key={entry.id}>
              <Link className="underline" href={`${page}&review=${entry.id}#signed-review`}>
                {entry.reviewedAt} · {entry.reviewedByName}
              </Link>
              <p>{entry.note}</p>
            </li>
          ))}
        </ul>
        {review && (
          <section id="signed-review" className="space-y-2">
            <h3 className="font-semibold">Signed evidence</h3>
            <p>
              {review.reviewedAt} · {review.reviewedByName} · {review.note}
            </p>
            <Evidence snapshot={review.snapshot} />
          </section>
        )}
      </section>
    </main>
  );
}
