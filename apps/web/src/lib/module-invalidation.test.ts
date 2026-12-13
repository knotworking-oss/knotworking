import type { SyncChange } from "@knotworking/core";
import { describe, expect, it } from "vitest";
import { shouldRefreshModulePage } from "./module-invalidation";

const change = (entity: SyncChange["entity"]): SyncChange[] => [
  {
    id: "1",
    entity,
    entityId: "x",
    action: "upsert",
    data: { id: "x" },
    actorId: null,
    createdAt: "2026-01-01T00:00:00Z",
  },
];
describe("module read-model invalidation", () => {
  it("refreshes server-rendered currency and date context when workspace settings change", () => {
    expect(shouldRefreshModulePage("/acme/costing", change("workspace"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/purchasing/orders/one", change("workspace"))).toBe(true);
  });
  it("refreshes downstream derived views when ingredients, ledger entries or prices change", () => {
    expect(shouldRefreshModulePage("/acme/costing", change("purchase_invoice"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/labels/one", change("item"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/stock", change("production_reservation"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/purchasing/suggestions", change("demand_line"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/production/batches/one", change("haccp_corrective_action"))).toBe(
      true,
    );
  });
  it("refreshes customer/despatch views and protected stock recipient panels", () => {
    expect(shouldRefreshModulePage("/acme/despatch", change("customer"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/stock/lots/one", change("despatch"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/despatch/new", change("production_reservation"))).toBe(true);
  });
  it("refreshes the service desk when tickets, queues or their tasks change", () => {
    expect(shouldRefreshModulePage("/acme/service-desk", change("service_desk_ticket"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/service-desk", change("service_desk_queue"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/service-desk", change("task"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/service-desk", change("stock_lot"))).toBe(false);
  });
  it("refreshes the contract register when a contract changes", () => {
    expect(shouldRefreshModulePage("/acme/contracts", change("contract"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/contracts/one", change("contract"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/contracts", change("stock_lot"))).toBe(false);
  });
  it("refreshes Expenses lists, reports and settings from their invalidations", () => {
    expect(shouldRefreshModulePage("/acme/expenses", change("expense_claim"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/expenses/reports", change("expense_claim"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/expenses/settings", change("expense_settings"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/expenses/approval", change("crm_lead"))).toBe(false);
  });

  it("refreshes recruitment pages when its records or People change", () => {
    expect(shouldRefreshModulePage("/acme/recruitment", change("recruitment_opening"))).toBe(true);
    expect(
      shouldRefreshModulePage("/acme/recruitment/applications/one", change("recruitment_application")),
    ).toBe(true);
    expect(shouldRefreshModulePage("/acme/recruitment/candidates/one", change("recruitment_candidate"))).toBe(
      true,
    );
    expect(shouldRefreshModulePage("/acme/recruitment", change("staff"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/recruitment", change("booking"))).toBe(false);
  });

  it("refreshes bookings when bookings, resources or linked assets change", () => {
    expect(shouldRefreshModulePage("/acme/bookings", change("booking"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/bookings/resources/one", change("booking_resource"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/bookings/mine", change("asset"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/bookings", change("stock_lot"))).toBe(false);
  });

  it("refreshes field service pages when a job changes", () => {
    expect(shouldRefreshModulePage("/acme/field-service", change("field_job"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/field-service/dispatch", change("field_job"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/field-service/schedules", change("field_job_schedule"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/field-service", change("booking"))).toBe(false);
  });
  it("refreshes a module's views when a soft dependency (`enhancedBy`) changes", () => {
    expect(shouldRefreshModulePage("/acme/haccp/deviations", change("production_batch"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/quality/complaints", change("stock_lot"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/production/daily-demand", change("demand_line"))).toBe(true);
  });
  it("refreshes Routings views and the batch and cost pages that show job cards", () => {
    expect(shouldRefreshModulePage("/acme/routings/job-cards/one", change("job_card"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/routings/job-cards", change("production_batch"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/production/batches/one", change("job_card"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/costing/batches/one", change("job_card"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/people", change("job_card"))).toBe(false);
  });
  it("leaves unrelated screens and task views alone", () => {
    expect(shouldRefreshModulePage("/acme/tasks", change("task"))).toBe(false);
    expect(shouldRefreshModulePage("/acme/people", change("stock_movement"))).toBe(false);
    expect(shouldRefreshModulePage("/acme/stock", change("user"))).toBe(false);
  });
});

describe("sales read models", () => {
  it("refreshes commercial views for order revisions and despatch/return changes", () => {
    expect(shouldRefreshModulePage("/acme/sales/orders/one", change("sales_order"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/sales/commitments", change("despatch"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/sales/prices", change("sales_price"))).toBe(true);
  });
});

describe("task comment invalidations (summary sync)", () => {
  const comment = (action: "upsert" | "delete", data: Record<string, unknown> | null): SyncChange[] => [
    {
      id: "1",
      entity: "comment",
      entityId: "c1",
      action,
      data,
      actorId: null,
      createdAt: "2026-01-01T00:00:00Z",
    },
  ];
  it("reloads the open task's thread from a body-less summary row", () => {
    const summary = comment("upsert", { id: "c1", taskId: "t1", parentId: null, authorId: "u1" });
    expect(shouldRefreshModulePage("/acme/task/t1", summary)).toBe(true);
    expect(shouldRefreshModulePage("/acme/task/t2", summary)).toBe(false);
  });
  it("reloads an open task page on a comment tombstone, which names no task", () => {
    expect(shouldRefreshModulePage("/acme/task/t1", comment("delete", null))).toBe(true);
    expect(shouldRefreshModulePage("/acme/docs/d1", comment("delete", null))).toBe(false);
  });
});

describe("open document deletion", () => {
  const doc = (action: "upsert" | "delete", entityId: string): SyncChange[] => [
    {
      id: "1",
      entity: "document",
      entityId,
      action,
      data: null,
      actorId: null,
      createdAt: "2026-01-01T00:00:00Z",
    },
  ];
  it("reloads only the deleted document's page, never on edits", () => {
    expect(shouldRefreshModulePage("/acme/docs/d1", doc("delete", "d1"))).toBe(true);
    expect(shouldRefreshModulePage("/acme/docs/d1", doc("delete", "d2"))).toBe(false);
    expect(shouldRefreshModulePage("/acme/docs/d1", doc("upsert", "d1"))).toBe(false);
  });
});
