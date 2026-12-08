import type { Ctx } from "./api";

export async function riskRegister({ api, ids }: Ctx) {
  const modules = (await api.get<{ modules: { id: string }[] }>("/modules")).modules;
  if (!modules.some((module) => module.id === "risk")) return "Risk register is inactive";
  const ownerId = ids.user?.["rhys@knotmilk.example"] ?? ids.user?.owner;
  if (!ownerId) throw new Error("Demo risk owner missing");

  const samples = [
    {
      title: "Loss of temperature monitoring",
      category: "Operations",
      description: "The team could miss a rise in cold-room temperature during a communications outage.",
      cause: "A single network connection carries monitoring data.",
      consequence: "Stock may need to be held while the team verifies its condition.",
      inherent: { likelihood: 4, impact: 5 },
      residual: { likelihood: 2, impact: 4 },
      status: "treating",
      control: "Operators take manual readings during an outage.",
      action: "Test the backup alert route on a planned maintenance shift.",
    },
    {
      title: "Short-notice packing cover",
      category: "People",
      description: "A shift may fall below the planned staffing level.",
      cause: "Several experienced operators may be absent on the same day.",
      consequence: "The packing schedule may slip by a shift.",
      inherent: { likelihood: 3, impact: 3 },
      residual: { likelihood: 1, impact: 3 },
      status: "accepted",
      control: "Maintain a cross-trained relief list for each shift.",
      action: "Check relief cover during the next rota review.",
    },
  ];

  for (const { control, action, ...sample } of samples) {
    const base = "/risk/risks";
    const { rows } = await api.get<{ rows: { id: string; revision: string; title: string }[] }>(
      `${base}?q=${encodeURIComponent(sample.title)}`,
    );
    const risk =
      rows.find((row) => row.title === sample.title) ??
      (await api.post<{ id: string; revision: string }>(base, { ...sample, ownerId, reviewEveryDays: 30 }));
    const path = `${base}/${risk.id}`;
    const detail = await api.get<{
      matrixRevision: string | null;
      controls: { description: string }[];
      actions: { description: string }[];
    }>(path);
    if (!detail.controls.some((row) => row.description === control)) {
      await api.post(`${path}/controls`, {
        description: control,
        ownerId,
        type: "preventive",
        effectiveness: "partly_effective",
      });
    }
    if (!detail.actions.some((row) => row.description === action)) {
      await api.post(`${path}/actions`, { description: action, completed: false });
    }
    const history = await api.get<{ rows: unknown[] }>(`${path}/reviews?limit=1`);
    if (!history.rows.length && sample.status === "accepted") {
      await api.post(`${path}/reviews`, {
        revision: risk.revision,
        matrixRevision: detail.matrixRevision,
        inherent: sample.inherent,
        residual: sample.residual,
        notes: "Reviewed shift cover with the operations manager. Confirmed the relief list is current.",
      });
    }
  }
  return "Enterprise risks, controls, treatment and review history";
}
