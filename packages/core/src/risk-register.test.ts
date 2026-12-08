import { describe, expect, it } from "vitest";
import { assessRisk, defaultRiskMatrix, riskMatrixSchema, riskRatingSchema } from "./risk-register";

describe("enterprise risk scoring", () => {
  it("scores all 25 cells and assigns inclusive bands", () => {
    expect(riskMatrixSchema.parse(defaultRiskMatrix)).toEqual(defaultRiskMatrix);
    const cells = Array.from({ length: 5 }, (_, l) =>
      Array.from({ length: 5 }, (_, i) =>
        assessRisk(defaultRiskMatrix, { likelihood: l + 1, impact: i + 1 }),
      ),
    ).flat();
    expect(cells).toHaveLength(25);
    expect(cells.map(({ score }) => score)).toContain(25);
    expect(assessRisk(defaultRiskMatrix, { likelihood: 2, impact: 2 }).band.label).toBe("Low");
    expect(assessRisk(defaultRiskMatrix, { likelihood: 3, impact: 3 }).band.label).toBe("Moderate");
    expect(assessRisk(defaultRiskMatrix, { likelihood: 5, impact: 3 }).band.label).toBe("High");
    expect(assessRisk(defaultRiskMatrix, { likelihood: 4, impact: 4 }).band.label).toBe("Critical");
  });

  it("requires five labels on each axis, complete nonoverlapping bands and a safe colour", () => {
    expect(riskMatrixSchema.safeParse({ ...defaultRiskMatrix, likelihood: ["Rare"] }).success).toBe(false);
    expect(
      riskMatrixSchema.safeParse({ ...defaultRiskMatrix, bands: defaultRiskMatrix.bands.slice(0, 3) })
        .success,
    ).toBe(false);
    expect(
      riskMatrixSchema.safeParse({ ...defaultRiskMatrix, bands: [...defaultRiskMatrix.bands].reverse() })
        .success,
    ).toBe(false);
    expect(
      riskMatrixSchema.safeParse({
        ...defaultRiskMatrix,
        bands: [{ label: "All", maxScore: 25, colour: "url(test)" }],
      }).success,
    ).toBe(false);
    expect(riskRatingSchema.safeParse({ likelihood: 5, impact: 0 }).success).toBe(false);
    expect(riskRatingSchema.safeParse({ likelihood: 1.5, impact: 2 }).success).toBe(false);
  });
});
