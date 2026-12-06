"use client";

import {
  priorities,
  priorityLabels,
  taskFilterSchema,
  taskCustomFilterTypes,
  workflowStateTypes,
  type TaskFilter,
  type TaskFilterExpression,
  type TaskCustomFieldFilter,
} from "@knotworking/core";
import { Button } from "@knotworking/ui/components/button";
import { Input } from "@knotworking/ui/components/input";
import { Plus, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { getTaskCustomFields } from "@/lib/api";
import { browserApi, unwrap } from "@/lib/auth-client";
import { useWorkspace } from "@/lib/workspace-store";
import { useSearchParam } from "./view-switcher";

const fieldNames = {
  stateType: "Status",
  assigneeId: "Assignee",
  priority: "Priority",
  labelId: "Label",
  milestoneId: "Milestone",
  sectionId: "Section",
  cycleId: "Cycle",
  dueDate: "Due on or before",
} as const;
type CustomFieldDefinition = Awaited<ReturnType<typeof getTaskCustomFields>>["fields"][number];
const checkboxOptions = [
  { id: "true", name: "Checked" },
  { id: "false", name: "Unchecked" },
];

function useTaskFilterFields(enabled: boolean) {
  const { slug, sync } = useWorkspace();
  const [directory, setDirectory] = useState<{
    slug: string;
    fields: CustomFieldDefinition[];
    failed?: boolean;
  }>();
  useEffect(() => {
    if (!enabled) return;
    let request = 0;
    const load = async () => {
      const current = ++request;
      try {
        const { fields } = await unwrap(
          browserApi().v1.workspaces[":slug"].tasks["custom-fields"].$get({
            param: { slug },
          }),
        );
        if (current === request)
          setDirectory({
            slug,
            fields: fields.filter(
              (field) => field.target === "task" && taskCustomFilterTypes.some((type) => type === field.type),
            ),
          });
      } catch {
        if (current === request)
          setDirectory((previous) => ({
            slug,
            fields: previous?.slug === slug ? previous.fields : [],
            failed: true,
          }));
      }
    };
    void load();
    const unsubscribe = sync.onChanges((changes) => {
      if (changes.some(({ entity }) => entity === "custom_field_definition")) void load();
    });
    return () => {
      ++request;
      unsubscribe();
    };
  }, [enabled, slug, sync]);
  return enabled && directory?.slug === slug ? directory : undefined;
}

function customFieldDraft(field: CustomFieldDefinition, value: string): TaskCustomFieldFilter | undefined {
  const base = { field: "customField" as const, fieldId: field.id };
  switch (field.type) {
    case "text":
      return { ...base, type: "text", op: "contains", value };
    case "single_select":
      return { ...base, type: "single_select", op: "eq", value };
    case "checkbox":
      return { ...base, type: "checkbox", op: "eq", value: value === "true" };
  }
}

const stateNames = {
  triage: "Triage",
  backlog: "Backlog",
  unstarted: "To do",
  started: "In progress",
  completed: "Completed",
  canceled: "Canceled",
} as const;

const selectClass = "h-8 max-w-48 rounded-md border bg-background px-2 text-sm";

export function TaskFilterBar({
  filter,
  clearParam = null,
  actions,
}: {
  filter?: TaskFilter;
  clearParam?: string | null;
  actions?: ReactNode;
}) {
  const setParam = useSearchParam();
  return (
    <TaskFilterControls
      filter={filter}
      actions={actions}
      onChange={(value) => setParam("filter", value ? JSON.stringify(value) : clearParam)}
    />
  );
}

export function TaskFilterControls({
  filter,
  onChange,
  actions,
  embedded = false,
}: {
  filter?: TaskFilter;
  onChange: (value?: TaskFilter) => void;
  actions?: ReactNode;
  embedded?: boolean;
}) {
  const { idx, can } = useWorkspace();
  const cycleOptions = (idx.boot.cycles ?? []).map((cycle) => ({
    id: cycle.id,
    name: `${idx.teams.get(cycle.teamId)?.name ?? "Team"} · ${cycle.name}`,
  }));
  const directory = useTaskFilterFields(!embedded);
  const customFields = directory?.fields ?? [];
  const [selected, setField] = useState("stateType");
  const customField = customFields.find(({ id }) => id === selected);
  const field = Object.hasOwn(fieldNames, selected) || customField ? selected : "";
  const [value, setValue] = useState("");
  const [error, setError] = useState<string>();
  const conditions = filter ? ("and" in filter.expression ? filter.expression.and : [filter.expression]) : [];
  const options =
    customField?.type === "checkbox"
      ? checkboxOptions
      : customField?.type === "single_select"
        ? customField.options.map(({ id, label }) => ({ id, name: label }))
        : field === "cycleId"
          ? [{ id: "unassigned", name: "No cycle" }, ...cycleOptions]
          : field === "stateType"
            ? workflowStateTypes.map((type) => ({ id: type, name: stateNames[type] }))
            : field === "assigneeId"
              ? [{ id: "unassigned", name: "Unassigned" }, ...idx.boot.users]
              : field === "priority"
                ? priorities.map((priority) => ({ id: String(priority), name: priorityLabels[priority] }))
                : field === "milestoneId"
                  ? [{ id: "unassigned", name: "No milestone" }, ...idx.milestones.values()]
                  : field === "sectionId"
                    ? [{ id: "unassigned", name: "No section" }, ...idx.sections.values()]
                    : idx.boot.labels;

  const hasValue =
    Boolean(field && value.trim()) &&
    (field === "dueDate" || customField?.type === "text" || options.some((option) => option.id === value));

  function write(next: TaskFilterExpression[]) {
    if (next.length === 0) {
      onChange();
      setError(undefined);
      return;
    }
    const checked = taskFilterSchema.safeParse({
      version: 1,
      expression: next.length === 1 ? next[0] : { and: next },
    });
    const encoded = checked.success ? JSON.stringify(checked.data) : "";
    if (!checked.success || encoded.length > 8192) {
      setError("This view has reached its filter limit.");
      return;
    }
    onChange(checked.data);
    setError(undefined);
  }

  function add() {
    if (!hasValue) return;
    const draft = customField
      ? customFieldDraft(customField, value)
      : {
          field,
          op: field === "dueDate" ? "lte" : "eq",
          value: field === "priority" ? Number(value) : value === "unassigned" ? null : value,
        };
    const checked = taskFilterSchema.safeParse({ version: 1, expression: draft });
    if (checked.success) {
      write([...conditions, checked.data.expression]);
      setValue("");
    }
  }

  function describe(condition: TaskFilterExpression) {
    if ("and" in condition || "or" in condition) return "Nested conditions";
    const { field, op, value } = condition;
    const label = field in fieldNames ? fieldNames[field as keyof typeof fieldNames] : field;
    switch (condition.field) {
      case "customField": {
        const definition = customFields.find(({ id }) => id === condition.fieldId);
        if (directory?.failed) return "Custom field unavailable";
        if (!directory) return "Custom field";
        if (!definition) return "Removed custom field";
        if (condition.type === "single_select")
          return `${definition.name} is ${definition.options.find(({ id }) => id === condition.value)?.label ?? "a removed option"}`;
        if (condition.type === "checkbox")
          return `${definition.name} is ${condition.value ? "checked" : "unchecked"}`;
        return `${definition.name} contains ${condition.value}`;
      }
      case "stateType":
        return `${label} ${op === "ne" ? "≠" : ""} ${stateNames[condition.value]}`;
      case "assigneeId":
        return `${label} ${op === "ne" ? "≠" : ""} ${condition.value ? (idx.users.get(condition.value)?.name ?? condition.value) : "Unassigned"}`;
      case "priority":
        return `${label} ${op === "ne" ? "≠" : ""} ${priorityLabels[condition.value]}`;
      case "labelId":
        return `${label} ${op === "ne" ? "≠" : ""} ${idx.labels.get(condition.value)?.name ?? condition.value}`;
      case "milestoneId":
        return `${label} ${op === "ne" ? "≠" : ""} ${condition.value ? (idx.milestones.get(condition.value)?.name ?? condition.value) : "No milestone"}`;
      case "sectionId":
        return `${label} ${op === "ne" ? "≠" : ""} ${condition.value ? (idx.sections.get(condition.value)?.name ?? condition.value) : "No section"}`;
      case "cycleId":
        return `Cycle ${op === "ne" ? "≠ " : ""}${value ? (cycleOptions.find((cycle) => cycle.id === value)?.name ?? "Unavailable") : "No cycle"}`;
      case "dueDate":
        return `Due date ${op} ${value ?? "unset"}`;
      default:
        return `${label} ${op} ${value ?? "unset"}`;
    }
  }

  const controls = (
    <>
      <select
        className={selectClass}
        aria-label="Filter field"
        value={field}
        onChange={(event) => {
          setField(event.target.value);
          setValue("");
        }}
      >
        {!field && (
          <option value="" disabled>
            Choose field
          </option>
        )}
        {Object.entries(fieldNames)
          .filter(([id]) => id !== "cycleId" || (can("cycles") && cycleOptions.length > 0 && !embedded))
          .map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        {customFields.length > 0 && (
          <optgroup label="Custom fields">
            {customFields.map(({ id, name, teamId, projectId }) => {
              const scope = teamId
                ? idx.teams.get(teamId)?.name
                : projectId
                  ? idx.projects.get(projectId)?.name
                  : null;
              return (
                <option key={id} value={id}>
                  {scope ? `${name} · ${scope}` : name}
                </option>
              );
            })}
          </optgroup>
        )}
      </select>
      {field === "dueDate" || customField?.type === "text" ? (
        <Input
          className="h-8 w-auto"
          aria-label={field === "dueDate" ? "Filter date" : "Filter text"}
          type={field === "dueDate" ? "date" : "text"}
          maxLength={customField?.type === "text" ? 512 : undefined}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      ) : (
        <select
          className={selectClass}
          aria-label="Filter value"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        >
          <option value="">Choose value</option>
          {options.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      )}
      <Button
        type={embedded ? "button" : "submit"}
        onClick={embedded ? add : undefined}
        variant="ghost"
        size="sm"
        disabled={!hasValue}
      >
        <Plus /> Add filter
      </Button>
    </>
  );

  return (
    <section
      aria-label="Task filters"
      className={`flex flex-wrap items-center gap-2 ${embedded ? "" : "border-b px-6 py-2"}`}
    >
      {conditions.map((condition, index) => (
        <Button
          type="button"
          key={index}
          variant="secondary"
          size="sm"
          onClick={() => write(conditions.filter((_, i) => i !== index))}
        >
          {describe(condition)} <X aria-label="Remove" />
        </Button>
      ))}
      {embedded ? (
        <div className="flex flex-wrap items-center gap-2">{controls}</div>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
          className="flex flex-wrap items-center gap-2"
        >
          {controls}
        </form>
      )}
      {conditions.length > 0 && (
        <Button type="button" variant="ghost" size="sm" onClick={() => write([])}>
          Clear filters
        </Button>
      )}
      {directory?.failed && (
        <p role="status" className="text-sm text-muted-foreground">
          Could not load custom fields.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {actions}
    </section>
  );
}
