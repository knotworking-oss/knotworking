import { stockAmount } from "@knotworking/core";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { demoDistributionImpact } from "@/app/design/demo-records";
import { DistributionImpact } from "./distribution-impact";

describe("distribution impact coverage", () => {
  it("does not imply customers are unaffected when a limited trace found no deliveries", () => {
    render(<DistributionImpact slug="acme" report={demoDistributionImpact} timeZone="Europe/London" />);
    expect(screen.getByRole("alert").textContent).toContain("Partial recorded trace");
    expect(screen.getByRole("alert").textContent).toContain(
      "further production or customer-return links remain",
    );
    expect(screen.getByText(/Untraced lots may have deliveries/)).toBeTruthy();
    expect(screen.queryByText("Recorded trace fully followed")).toBeNull();
  });
  it("distinguishes a fully followed recorded trace from the absence of any delivery records", () => {
    render(
      <DistributionImpact
        slug="acme"
        report={{
          ...demoDistributionImpact,
          coverage: { ...demoDistributionImpact.coverage, status: "complete", reasons: [] },
        }}
        timeZone="Europe/London"
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Recorded trace fully followed");
    expect(screen.getByText(/No confirmed customer deliveries recorded/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
  it("shows actionable location balances and keeps delivery paging in Quality", () => {
    render(
      <DistributionImpact
        slug="acme"
        pathname="/acme/quality/recall-impact"
        report={{
          ...demoDistributionImpact,
          lots: demoDistributionImpact.lots.map((lot) => ({
            ...lot,
            locations: [
              {
                locationId: "site",
                locationName: "Quarantine shelf",
                locationCode: "QS",
                amount: stockAmount(254, { unit: "kg" }),
              },
            ],
          })),
          deliveries: { lines: [], total: 1, limit: 50, offset: 50 },
        }}
        timeZone="Europe/London"
      />,
    );
    expect(screen.getByRole("columnheader", { name: "Stock by location" })).toBeTruthy();
    expect(screen.getAllByText(/QS · Quarantine shelf ·/)).toHaveLength(2);
    expect(screen.getByRole("link", { name: "First page" }).getAttribute("href")).toBe(
      "/acme/quality/recall-impact?lot=impact-flour&depth=1&offset=0#customer-deliveries",
    );
  });
});
