"use client";

import { Alert, AlertDescription } from "@knotworking/ui/components/alert";
import { Button } from "@knotworking/ui/components/button";
import { Checkbox } from "@knotworking/ui/components/checkbox";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@knotworking/ui/components/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@knotworking/ui/components/field";
import { Input } from "@knotworking/ui/components/input";
import { Spinner } from "@knotworking/ui/components/spinner";
import { Check, CircleAlert, Copy, Download } from "lucide-react";
import QRCode from "qrcode";
import { useEffect, useId, useState, type FormEvent } from "react";

/**
 * Two-factor sign-in pieces (Better Auth's `twoFactor` plugin). They are presentational: callers
 * pass the actions, which resolve to an error message to show, or null on success. The account
 * security page and the sign-in challenge wire them to `authClient.twoFactor`; `/design` shows them
 * with sample data.
 */

type Outcome = Promise<string | null>;

/** The secret inside an `otpauth://` URI, in groups of four for typing into an app by hand. */
export function manualEntryKey(totpUri: string) {
  let secret = "";
  try {
    secret = new URL(totpUri).searchParams.get("secret") ?? "";
  } catch {
    return "";
  }
  return (secret.match(/.{1,4}/g) ?? []).join(" ");
}

/** Six digits from an authenticator app, ignoring spaces people type or paste. */
export const normalizeTotp = (value: string) => value.replace(/\s+/g, "");

function ErrorAlert({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <Alert variant="destructive">
      <CircleAlert />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

function useCopy() {
  const [copied, setCopied] = useState(false);
  async function copy(text: string) {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return { copied, copy };
}

/**
 * The second sign-in step: a code from the authenticator app, or one of the backup codes, and
 * whether to trust this browser for 30 days.
 */
export function TwoFactorChallengeForm({
  onSubmit,
  onCancel,
}: {
  onSubmit: (input: { method: "totp" | "backup"; code: string; trustDevice: boolean }) => Outcome;
  onCancel?: () => void;
}) {
  const [method, setMethod] = useState<"totp" | "backup">("totp");
  const [code, setCode] = useState("");
  const [trustDevice, setTrustDevice] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trustId = useId();
  const codeId = useId();

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const value = method === "totp" ? normalizeTotp(code) : code.trim();
    const message = await onSubmit({ method, code: value, trustDevice });
    setPending(false);
    if (message) setError(message);
  }

  function switchMethod() {
    setMethod(method === "totp" ? "backup" : "totp");
    setCode("");
    setError(null);
  }

  return (
    <form onSubmit={submit} aria-label="Two-factor verification">
      <FieldGroup>
        <ErrorAlert message={error} />
        {method === "totp" ? (
          <Field>
            <FieldLabel htmlFor={codeId}>Authentication code</FieldLabel>
            <Input
              id={codeId}
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]{6,7}"
              maxLength={7}
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoFocus
              required
            />
            <FieldDescription>Enter the 6-digit code from your authenticator app.</FieldDescription>
          </Field>
        ) : (
          <Field>
            <FieldLabel htmlFor={codeId}>Backup code</FieldLabel>
            <Input
              id={codeId}
              name="backup-code"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="abcde-12345"
              className="font-mono"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoFocus
              required
            />
            <FieldDescription>Each backup code works once.</FieldDescription>
          </Field>
        )}
        <label htmlFor={trustId} className="flex items-center gap-2 text-sm">
          <Checkbox id={trustId} checked={trustDevice} onCheckedChange={(v) => setTrustDevice(v === true)} />
          Trust this device for 30 days
        </label>
        <Button type="submit" disabled={pending || code.trim() === ""}>
          {pending && <Spinner />} Verify
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <Button type="button" variant="link" className="h-auto px-0" onClick={switchMethod}>
            {method === "totp" ? "Use a backup code instead" : "Use your authenticator app instead"}
          </Button>
          {onCancel && (
            <Button
              type="button"
              variant="link"
              className="h-auto px-0 text-muted-foreground"
              onClick={onCancel}
            >
              Back to sign in
            </Button>
          )}
        </div>
      </FieldGroup>
    </form>
  );
}

/**
 * Setting up an authenticator app: the QR code, the same secret for typing in by hand, and the
 * first code from the app, which turns two-factor sign-in on.
 */
export function TotpEnrollment({
  totpUri,
  onVerify,
  onCancel,
}: {
  totpUri: string;
  onVerify: (code: string) => Outcome;
  onCancel?: () => void;
}) {
  const [svg, setSvg] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { copied, copy } = useCopy();
  const codeId = useId();
  const key = manualEntryKey(totpUri);

  useEffect(() => {
    let cancelled = false;
    QRCode.toString(totpUri, {
      type: "svg",
      margin: 1,
      errorCorrectionLevel: "M",
      color: { dark: "#0a0a0a", light: "#ffffff" },
    })
      .then((s) => !cancelled && setSvg(s))
      .catch(() => !cancelled && setSvg(null));
    return () => {
      cancelled = true;
    };
  }, [totpUri]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const message = await onVerify(normalizeTotp(code));
    setPending(false);
    if (message) setError(message);
  }

  return (
    <div className="flex flex-col gap-6">
      <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm text-muted-foreground">
        <li>Open an authenticator app (1Password, Google Authenticator, Microsoft Authenticator, …).</li>
        <li>Scan the QR code, or type in the setup key.</li>
        <li>Enter the 6-digit code the app shows.</li>
      </ol>
      <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
        <div
          role="img"
          aria-label="QR code to add Knotworking to an authenticator app"
          className="size-44 shrink-0 rounded-xl bg-white p-2 ring-1 ring-foreground/10 [&_svg]:size-full"
          // Generated locally by the qrcode library from the URI the API returned.
          dangerouslySetInnerHTML={svg ? { __html: svg } : undefined}
        />
        <div className="flex min-w-0 flex-col gap-2">
          <span className="text-sm font-medium">Setup key</span>
          <code
            className="rounded-md bg-muted px-2 py-1.5 font-mono text-sm break-all"
            aria-label="Setup key"
          >
            {key}
          </code>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => copy(key.replace(/ /g, ""))}
          >
            {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy key"}
          </Button>
        </div>
      </div>
      <form onSubmit={submit} aria-label="Confirm authenticator app">
        <FieldGroup>
          <ErrorAlert message={error} />
          <Field>
            <FieldLabel htmlFor={codeId}>Code from the app</FieldLabel>
            <Input
              id={codeId}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]{6,7}"
              maxLength={7}
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
            />
          </Field>
          <div className="flex gap-2">
            <Button type="submit" disabled={pending || code.trim() === ""}>
              {pending && <Spinner />} Turn on
            </Button>
            {onCancel && (
              <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
              </Button>
            )}
          </div>
        </FieldGroup>
      </form>
    </div>
  );
}

/** Backup codes, shown once after they are made: copy or download them before leaving. */
export function BackupCodesList({ codes }: { codes: string[] }) {
  const { copied, copy } = useCopy();
  const text = codes.join("\n");

  function download() {
    const url = URL.createObjectURL(
      new Blob([`Knotworking backup codes\n\n${text}\n`], { type: "text/plain" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "knotworking-backup-codes.txt";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col gap-3">
      <Alert>
        <CircleAlert />
        <AlertDescription>
          Save these codes somewhere safe, such as a password manager. Each one signs you in once if you lose
          your authenticator. They won&apos;t be shown again.
        </AlertDescription>
      </Alert>
      <ul
        aria-label="Backup codes"
        className="grid grid-cols-2 gap-x-6 gap-y-1 rounded-lg border bg-muted/40 p-4 font-mono text-sm"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => copy(text)}>
          {copied ? <Check /> : <Copy />} {copied ? "Copied" : "Copy"}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={download}>
          <Download /> Download
        </Button>
      </div>
    </div>
  );
}

/** Asks for the account password before a sensitive two-factor change. */
export function PasswordConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  destructive,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: (password: string) => Outcome;
}) {
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const passwordId = useId();

  useEffect(() => {
    if (!open) {
      setPassword("");
      setError(null);
    }
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    const message = await onConfirm(password);
    setPending(false);
    if (message) setError(message);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <ErrorAlert message={error} />
          <Field>
            <FieldLabel htmlFor={passwordId}>Password</FieldLabel>
            <Input
              id={passwordId}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoFocus
              required
            />
          </Field>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              variant={destructive ? "destructive" : "default"}
              disabled={pending || !password}
            >
              {pending && <Spinner />} {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
