import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TwoFactorRequirementForm } from "./general-settings-form";

vi.mock("next/navigation", () => {
  const router = { push: vi.fn(), refresh: vi.fn() };
  return { useRouter: () => router };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const base = { slug: "acme", required: false, canManage: true };

describe("TwoFactorRequirementForm", () => {
  it("can't be switched on by a viewer with a password and no two-factor", () => {
    render(<TwoFactorRequirementForm {...base} viewerHasTwoFactor={false} viewerHasPassword />);
    const toggle = screen.getByRole("switch", { name: /Require two-factor/ }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(screen.getByRole("link", { name: "your security settings" }).getAttribute("href")).toBe(
      "/settings/security?from=acme",
    );
  });

  it("can be switched on by a viewer who signs in with an OAuth provider only", () => {
    render(<TwoFactorRequirementForm {...base} viewerHasTwoFactor={false} viewerHasPassword={false} />);
    const toggle = screen.getByRole("switch", { name: /Require two-factor/ }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(screen.queryByRole("link", { name: "your security settings" })).toBeNull();
  });
});
