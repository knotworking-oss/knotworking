import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TwoFactorSettings } from "./two-factor-settings";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  enable: vi.fn(),
  verifyTotp: vi.fn(),
}));

vi.mock("next/navigation", () => {
  const router = { push: vi.fn(), refresh: mocks.refresh };
  return { useRouter: () => router };
});
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("qrcode", () => ({ default: { toString: vi.fn(async () => "<svg></svg>") } }));
vi.mock("@/lib/auth-client", () => ({
  authClient: { twoFactor: { enable: mocks.enable, verifyTotp: mocks.verifyTotp } },
  twoFactorErrorMessage: (error: { message?: string }) => error.message ?? "error",
}));

const URI = "otpauth://totp/Knotworking:ada%40example.invalid?secret=KNOTWORKINGDEMOKEY&issuer=Knotworking";

describe("TwoFactorSettings", () => {
  it("keeps the continue button on the backup codes after the page refreshes", async () => {
    mocks.enable.mockResolvedValue({ data: { totpURI: URI, backupCodes: ["aaaaa-11111"] }, error: null });
    mocks.verifyTotp.mockResolvedValue({ data: { token: "t" }, error: null });
    const props = { hasPassword: true, requiredBy: ["Acme"] };
    const { rerender } = render(
      <TwoFactorSettings {...props} enabled={false} continueTo={{ href: "/acme", name: "Acme" }} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "hunter2-hunter2" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(mocks.enable).toHaveBeenCalledWith({ password: "hunter2-hunter2" }));

    fireEvent.change(await screen.findByLabelText("Code from the app"), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(mocks.verifyTotp).toHaveBeenCalledWith({ code: "123456" }));
    expect(await screen.findByText("aaaaa-11111")).toBeTruthy();
    expect(mocks.refresh).toHaveBeenCalled();

    // The refreshed page has two-factor on, so it no longer passes a continue target.
    rerender(<TwoFactorSettings {...props} enabled continueTo={undefined} />);
    const link = screen.getByRole("link", { name: "Continue to Acme" });
    expect(link.getAttribute("href")).toBe("/acme");
  });
});
