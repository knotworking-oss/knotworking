import { randomUUID } from "node:crypto";
import { fieldInstant } from "@knotworking/core";
import { addDays, type Ctx } from "./api";

/** The demo dairy's chilled milk dispensers at customer sites: service visits and a breakdown. */
export async function fieldService({ api, ids, today }: Ctx) {
  const modules = (await api.get<{ modules: { id: string }[] }>("/modules")).modules;
  if (!modules.some((module) => module.id === "field_service")) return "Field service is inactive";
  const customer = ids.customer ?? {};
  const rhys = ids.user?.["rhys@knotmilk.example"];
  const hannah = ids.user?.["hannah@knotmilk.example"];
  if (!customer["CUS-HOTEL"] || !customer["CUS-SCHOOLS"] || !customer["CUS-DELI"] || !rhys || !hannah)
    throw new Error("Demo customers or technicians missing");
  // The demo business is in the UK; the workspace's zone is the same.
  const zone = "Europe/London";
  const at = (date: string, time: string) => fieldInstant(date, time, zone).toISOString();

  type Types = { types: { id: string; name: string }[] };
  let { types } = await api.get<Types>("/field-service/types");
  // Creating a type answers with the whole list.
  const typeId = async (name: string, description: string, defaultDurationMinutes: number) => {
    if (!types.some((t) => t.name === name))
      ({ types } = await api.post<Types>("/field-service/types", {
        name,
        description,
        defaultDurationMinutes,
      }));
    return types.find((t) => t.name === name)!.id;
  };
  const service = await typeId(
    "Dispenser service",
    "Clean, sanitise and temperature-check a milk dispenser.",
    60,
  );
  const repair = await typeId(
    "Dispenser breakdown",
    "Diagnose and repair a dispenser that isn't keeping cold.",
    90,
  );

  const samples = [
    {
      title: "Quarterly dispenser service",
      customerId: customer["CUS-HOTEL"],
      typeId: service,
      description: "Breakfast-room dispensers: clean the lines, replace the seals, log the temperatures.",
      schedule: { start: at(today, "09:00"), end: at(today, "10:00"), technicianIds: [rhys] },
    },
    {
      title: "Dispenser not holding temperature",
      customerId: customer["CUS-SCHOOLS"],
      typeId: repair,
      priority: "high",
      dueOn: addDays(today, 2),
      description: "The kitchen reports the dispenser reading 9 °C at lunchtime.",
    },
    {
      title: "Counter dispenser service",
      customerId: customer["CUS-DELI"],
      typeId: service,
      description: "Annual service of the counter dispenser.",
      schedule: {
        start: at(addDays(today, 1), "13:00"),
        end: at(addDays(today, 1), "14:00"),
        technicianIds: [hannah],
      },
    },
  ];
  let made = 0;
  for (const { schedule, ...sample } of samples) {
    const { jobs } = await api.get<{ jobs: { id: string; title: string }[] }>(
      `/field-service/jobs?status=all&q=${encodeURIComponent(sample.title)}`,
    );
    if (jobs.some((j) => j.title === sample.title)) continue;
    const job = await api.post<{ id: string; revision: number }>("/field-service/jobs", {
      ...sample,
      commandId: randomUUID(),
    });
    made++;
    if (schedule)
      await api.post(`/field-service/jobs/${job.id}/schedule`, {
        expectedRevision: job.revision,
        scheduledStart: schedule.start,
        scheduledEnd: schedule.end,
        technicianIds: schedule.technicianIds,
      });
  }

  const { schedules } = await api.get<{ schedules: { title: string }[] }>(
    "/field-service/schedules?status=all",
  );
  const recurring = "Hotel dispenser service";
  if (!schedules.some((s) => s.title === recurring)) {
    await api.post("/field-service/schedules", {
      commandId: randomUUID(),
      title: recurring,
      customerId: customer["CUS-HOTEL"],
      typeId: service,
      description: "Quarterly clean and seal change.",
      every: 3,
      unit: "month",
      startsOn: addDays(today, 90),
      leadDays: 14,
    });
    made++;
  }
  return `Job types, ${made} jobs and schedules`;
}
