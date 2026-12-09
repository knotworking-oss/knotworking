import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  BackupCodesList,
  PasswordConfirmDialog,
  TotpEnrollment,
  TwoFactorChallengeForm,
  manualEntryKey,
  normalizeTotp,
} from "./two-factor";

// Radix's checkbox measures itself.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

vi.mock("qrcode", () => ({ default: { toString: vi.fn(async () => "<svg data-testid='qr'></svg>") } }));

const URI = "otpauth://totp/Knotworking:ada%40example.invalid?secret=KNOTWORKINGDEMOKEY&issuer=Knotworking";

describe("helpers", () => {
  it("groups the setup key in fours and tolerates a bad URI", () => {
    expect(manualEntryKey(URI)).toBe("KNOT WORK INGD EMOK EY");
    expect(manualEntryKey("not a uri")).toBe("");
  });
  it("drops spaces from typed codes", () => {
    expect(normalizeTotp(" 123 456 ")).toBe("123456");
  });
});

describe("TwoFactorChallengeForm", () => {
  it("submits an authenticator code, with trust device, and shows the error it gets back", async () => {
    const onSubmit = vi.fn(async () => "That code didn't work.");
    render(<TwoFactorChallengeForm onSubmit={onSubmit} />);
    const input = screen.getByLabelText("Authentication code");
    expect(input.getAttribute("autocomplete")).toBe("one-time-code");
    fireEvent.change(input, { target: { value: "123 456" } });
    fireEvent.click(screen.getByLabelText("Trust this device for 30 days"));
    fireEvent.submit(screen.getByRole("form", { name: "Two-factor verification" }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ method: "totp", code: "123456", trustDevice: true }),
    );
    expect(await screen.findByText("That code didn't work.")).toBeTruthy();
  });

  it("switches to a backup code and back, clearing what was typed", async () => {
    const onSubmit = vi.fn(async () => null);
    const onCancel = vi.fn();
    render(<TwoFactorChallengeForm onSubmit={onSubmit} onCancel={onCancel} />);
    fireEvent.change(screen.getByLabelText("Authentication code"), { target: { value: "111111" } });
    fireEvent.click(screen.getByRole("button", { name: "Use a backup code instead" }));
    const backup = screen.getByLabelText("Backup code") as HTMLInputElement;
    expect(backup.value).toBe("");
    fireEvent.change(backup, { target: { value: " abcde-12345 " } });
    fireEvent.submit(screen.getByRole("form", { name: "Two-factor verification" }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ method: "backup", code: "abcde-12345", trustDevice: false }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Use your authenticator app instead" }));
    expect(screen.getByLabelText("Authentication code")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to sign in" }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe("TotpEnrollment", () => {
  it("shows the QR code and setup key, and verifies the first code", async () => {
    const onVerify = vi.fn(async () => null);
    render(<TotpEnrollment totpUri={URI} onVerify={onVerify} />);
    expect(screen.getByLabelText("Setup key").textContent).toBe("KNOT WORK INGD EMOK EY");
    await waitFor(() => expect(screen.getByRole("img", { name: /QR code/ }).innerHTML).toContain("svg"));
    fireEvent.change(screen.getByLabelText("Code from the app"), { target: { value: "654321" } });
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(onVerify).toHaveBeenCalledWith("654321"));
  });

  it("copies the setup key without spaces", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<TotpEnrollment totpUri={URI} onVerify={async () => null} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy key" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("KNOTWORKINGDEMOKEY"));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
  });
});

describe("BackupCodesList", () => {
  it("lists every code once", () => {
    render(<BackupCodesList codes={["aaaaa-11111", "bbbbb-22222"]} />);
    const items = screen.getByRole("list", { name: "Backup codes" }).querySelectorAll("li");
    expect([...items].map((li) => li.textContent)).toEqual(["aaaaa-11111", "bbbbb-22222"]);
    expect(screen.getByText(/won.t be shown again/)).toBeTruthy();
  });
});

describe("PasswordConfirmDialog", () => {
  it("asks for the password and shows a refusal", async () => {
    const onConfirm = vi.fn(async () => "Incorrect password.");
    render(
      <PasswordConfirmDialog
        open
        onOpenChange={() => {}}
        title="Turn off two-factor authentication"
        description="Your password alone will sign you in."
        confirmLabel="Turn off"
        destructive
        onConfirm={onConfirm}
      />,
    );
    const confirm = screen.getByRole("button", { name: "Turn off" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "hunter2-hunter2" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith("hunter2-hunter2"));
    expect(await screen.findByText("Incorrect password.")).toBeTruthy();
  });
});
