import {
  biDataset,
  type BiDataset,
  type BiDateRange,
  type BiDimension,
  type BiJoin,
  type BiMeasure,
} from "@knotworking/core";
import { customFieldDefinitions, taskEvents, tasks, workflowStates, type Executor } from "@knotworking/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

const PREFIX = "custom_field_";

/** Saved queries identify a custom field by its definition id, independent of its name. */
export const isTaskCustomBiField = (id: string) =>
  /^custom_field_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

export async function taskReportingDataset(db: Executor, workspaceId: string, ids?: readonly string[]) {
  const dataset = biDataset("tasks")!;
  const definitions = await db
    .select()
    .from(customFieldDefinitions)
    .where(
      and(
        eq(customFieldDefinitions.workspaceId, workspaceId),
        eq(customFieldDefinitions.target, "task"),
        isNull(customFieldDefinitions.deletedAt),
        inArray(customFieldDefinitions.type, ["single_select", "person", "number"]),
        ids
          ? inArray(
              customFieldDefinitions.id,
              ids.filter(isTaskCustomBiField).map((id) => id.slice(PREFIX.length)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(customFieldDefinitions.sortOrder), asc(customFieldDefinitions.id));

  const joins: Record<string, BiJoin> = { ...dataset.joins };
  const dimensions: BiDimension[] = [...dataset.dimensions];
  const measures: BiMeasure[] = [...dataset.measures];
  for (const field of definitions) {
    const id = PREFIX + field.id;
    joins[id] = {
      table: "custom_field_values",
      from: "id",
      to: "task_id",
      kind: "lookup",
      module: "tasks",
      taskField: { id: field.id, teamId: field.teamId, projectId: field.projectId },
    };
    if (field.type === "number") {
      measures.push({
        id,
        label: field.name,
        description: `Sum of the ${field.name} task field.`,
        agg: "sum",
        of: { join: id, column: "number_value" },
        unit: "number",
      });
    } else if (field.type === "person") {
      const person = `person_${field.id}`;
      joins[person] = { table: "users", fromJoin: id, from: "person_id", kind: "lookup" };
      dimensions.push({
        id,
        label: field.name,
        type: "reference",
        join: person,
        column: "id",
        labelColumn: "name",
      });
    } else {
      dimensions.push({
        id,
        label: field.name,
        type: "reference",
        join: id,
        column: "option_ids",
        optionLabels: Object.fromEntries(field.options.map((option) => [option.id, option.label])),
      });
    }
  }
  return { ...dataset, joins, dimensions, measures } satisfies BiDataset;
}

/** One first-start row per task, scanned once and only for queries that need cycle time. */
export function taskFirstStarts(workspaceId: string, timeZone: string, period?: BiDateRange) {
  // Constrain recent completion reports before grouping their history. For all-time reports
  // the workspace event scan avoids a task-by-task lookup.
  const completionDate = sql`(candidate.completed_at at time zone ${timeZone})::date`;
  const candidates = period
    ? sql`inner join ${tasks} as candidate on candidate.id = e.task_id
        and candidate.workspace_id = e.workspace_id and candidate.deleted_at is null
        and ${completionDate} >= ${period.from}::date and ${completionDate} < ${period.to}::date`
    : sql``;
  const details = sql`e.details`;
  const transition = sql`${details} #>> '{changes,stateId,to}'`;
  const initialStart = sql`min(e.created_at) filter (where e.details->>'kind' = 'created')`;
  return sql`(
    select e.task_id, least(
      min(e.created_at) filter (where destination.type = 'started'),
      case when (array_agg(prior.type order by e.id) filter (where ${transition} is not null))[1] = 'started'
        then ${initialStart} end
    ) as first_started_at
    from ${taskEvents} as e
    ${candidates}
    left join ${workflowStates} as prior on prior.workspace_id = e.workspace_id
      and prior.id = (${details} #>> '{changes,stateId,from}')::uuid
    left join ${workflowStates} as destination on destination.workspace_id = e.workspace_id
      and destination.id = (${transition})::uuid
    where e.workspace_id = ${workspaceId}
      and (${transition} is not null or e.details->>'kind' = 'created')
    group by e.task_id
  )`;
}
