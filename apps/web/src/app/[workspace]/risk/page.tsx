import { riskListSchema } from "@knotworking/core";
import { getRiskMatrix, getRisks } from "@/lib/api";
import { RiskRegisterView } from "./register-view";

export const metadata = { title: "Risk register" };

export default async function RiskRegisterPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ workspace }, search] = await Promise.all([params, searchParams]);
  const filters = Object.fromEntries(
    Object.entries(search).filter((entry) => typeof entry[1] === "string" && entry[1] !== ""),
  );
  const parsed = riskListSchema.safeParse(filters);
  const query = parsed.success
    ? Object.fromEntries(Object.entries(parsed.data).map(([key, value]) => [key, String(value)]))
    : {};
  const [data, { matrix }] = await Promise.all([getRisks(workspace, query), getRiskMatrix(workspace)]);
  return (
    <main className="workspace-content flex-1 space-y-5 overflow-y-auto py-6">
      <h1 className="text-xl font-semibold">Risk register</h1>
      <RiskRegisterView data={data} matrix={matrix} query={query} />
    </main>
  );
}
