import { describe, expect, it } from "vitest";
import {
  addDaysToIsoDate,
  contractCreateSchema,
  contractExpiringFrom,
  contractNoticeDeadline,
  contractStatus,
  describeNotification,
  notificationPath,
} from "./index";

const today = "2026-12-08";
const day = (n: number) => addDaysToIsoDate(today, n);

describe("contract dates", () => {
  it("puts the notice deadline the notice period before the end", () => {
    expect(contractNoticeDeadline({ endDate: "2027-03-31", noticePeriodDays: 90 })).toBe("2026-12-31");
    expect(contractNoticeDeadline({ endDate: "2027-03-31", noticePeriodDays: null })).toBeNull();
    expect(contractNoticeDeadline({ endDate: null, noticePeriodDays: 30 })).toBeNull();
  });

  it("reads expiring from the notice deadline or 30 days before the end, and expired after it", () => {
    const active = { status: "active" as const, noticePeriodDays: null };
    expect(contractStatus({ ...active, endDate: null }, today)).toBe("active");
    expect(contractStatus({ ...active, endDate: day(31) }, today)).toBe("active");
    expect(contractStatus({ ...active, endDate: day(30) }, today)).toBe("expiring");
    expect(contractStatus({ ...active, endDate: today }, today)).toBe("expiring");
    expect(contractStatus({ ...active, endDate: day(-1) }, today)).toBe("expired");
    expect(contractStatus({ ...active, endDate: day(80), noticePeriodDays: 90 }, today)).toBe("expiring");
    expect(contractStatus({ ...active, endDate: day(100), noticePeriodDays: 90 }, today)).toBe("active");
    // A short notice period never makes the warning later than 30 days before the end.
    expect(contractExpiringFrom({ endDate: day(60), noticePeriodDays: 7 })).toBe(day(30));
    for (const status of ["draft", "terminated", "renewed"] as const)
      expect(contractStatus({ status, endDate: day(-1), noticePeriodDays: null }, today)).toBe(status);
  });
});

describe("contract input", () => {
  const base = {
    commandId: "0196a5a0-0000-7000-8000-000000000001",
    title: "Lease",
    startDate: today,
    currency: "gbp",
  };
  it("needs a party and dates in order", () => {
    expect(contractCreateSchema.safeParse(base).success).toBe(false);
    expect(contractCreateSchema.safeParse({ ...base, partyName: "  " }).success).toBe(false);
    const parsed = contractCreateSchema.parse({ ...base, partyName: "Harbour Estates" });
    expect(parsed).toMatchObject({ status: "active", type: "other", currency: "GBP", endDate: null });
    expect(
      contractCreateSchema.safeParse({ ...base, partyName: "X", endDate: addDaysToIsoDate(today, -1) })
        .success,
    ).toBe(false);
  });
});

describe("contract notifications", () => {
  it("link to the contract and say what is due", () => {
    const data = { title: "CT-1 Lease", subjectId: "abc", dueOn: "2027-01-31" };
    expect(notificationPath({ type: "contract_expiring", data })).toBe("/contracts/abc");
    expect(notificationPath({ type: "contract_notice_due", data: {} })).toBe("/contracts");
    expect(describeNotification("contract_notice_due", "", data)).toBe(
      "Notice on CT-1 Lease must be given by 2027-01-31",
    );
    expect(describeNotification("contract_expired", "", data)).toBe(
      "CT-1 Lease ended on 2027-01-31 and was not renewed",
    );
  });
});
