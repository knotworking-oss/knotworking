import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AssistantRetentionForm, TwoFactorRequirementForm } from "./general-settings-form";

vi.mock("next/navigation", () => {
  const router = { push: vi.fn(), refresh: vi.fn() };
  return { useRouter: () => router };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const base = { slug: "acme", required: false, canManage: true };

describe("AssistantRetentionForm", () => {
  const field = () => screen.getByLabelText(/Delete unused chats after/) as HTMLInputElement;
  const save = () => screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;

  it("warns before a shorter period deletes chats, not when it keeps them longer", () => {
    render(<AssistantRetentionForm slug="acme" months={6} canManage />);
    expect(save().disabled).toBe(true);
    fireEvent.change(field(), { target: { value: "3" } });
    expect(screen.getByRole("alert").textContent).toMatch(/deletes every member's chats.*3 months/);
    for (const longer of ["12", ""]) {
      fireEvent.change(field(), { target: { value: longer } });
      expect(screen.queryByRole("alert")).toBeNull();
      expect(save().disabled).toBe(false);
    }
    for (const bad of ["0", "121", "1.5"]) {
      fireEvent.change(field(), { target: { value: bad } });
      expect(save().disabled).toBe(true);
    }
  });

  it("is read-only for members", () => {
    render(<AssistantRetentionForm slug="acme" months={null} canManage={false} />);
    expect(field().readOnly).toBe(true);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});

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
