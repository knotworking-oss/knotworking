"use client";

import { Badge } from "@knotworking/ui/components/badge";
import { Button } from "@knotworking/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@knotworking/ui/components/card";
import { Smartphone } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";
import { BackupCodesList, PasswordConfirmDialog, TotpEnrollment } from "@/components/two-factor";
import { authClient, twoFactorErrorMessage } from "@/lib/auth-client";

type Step =
  | { kind: "idle" }
  | { kind: "enroll"; totpUri: string; backupCodes: string[] }
  | { kind: "codes"; codes: string[] };

/**
 * Turning two-factor sign-in on and off, and making new backup codes. Every change asks for the
 * password first (Better Auth refuses it otherwise). Backup codes are shown once, right after they
 * are made; the server keeps them encrypted and never returns them again.
 */
export function TwoFactorSettings({
  enabled,
  hasPassword,
  requiredBy,
  continueTo,
}: {
  enabled: boolean;
  hasPassword: boolean;
  /** Names of the person's workspaces that require it. */
  requiredBy: string[];
  /** Where to go once it is on, when a workspace sent the person here. */
  continueTo?: { href: string; name: string };
}) {
  const router = useRouter();
  const [step, setStep] = useState<Step>({ kind: "idle" });
  const [dialog, setDialog] = useState<"enable" | "regenerate" | "disable" | null>(null);
  // Where "Continue" goes once the first code is verified. Kept here because the refresh that follows
  // turns `continueTo` off (two-factor is on now, so nothing requires setting it up), and the
  // backup codes are still on screen.
  const [continueTarget, setContinueTarget] = useState<{ href: string; name: string }>();

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <CardTitle className="flex items-center gap-2">
            <Smartphone className="size-4" /> Two-factor authentication
          </CardTitle>
          <Badge variant={enabled ? "default" : "outline"}>{enabled ? "On" : "Off"}</Badge>
        </div>
        <CardDescription>
          After your password, Knotworking asks for a code from an authenticator app on your phone. Signing in
          with Google, Microsoft or GitHub uses that provider&apos;s own two-step verification instead.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {!hasPassword ? (
          <p className="text-sm text-muted-foreground">
            You sign in with an external provider, so turn on two-step verification there. To also sign in
            with a password (and protect it with an authenticator app), use “Forgot password?” on the sign-in
            page.
          </p>
        ) : step.kind === "enroll" ? (
          <TotpEnrollment
            totpUri={step.totpUri}
            onCancel={() => setStep({ kind: "idle" })}
            onVerify={async (code) => {
              const { error } = await authClient.twoFactor.verifyTotp({ code });
              if (error) return twoFactorErrorMessage(error);
              setStep({ kind: "codes", codes: step.backupCodes });
              setContinueTarget(continueTo);
              toast.success("Two-factor authentication is on");
              router.refresh();
              return null;
            }}
          />
        ) : step.kind === "codes" ? (
          <div className="flex flex-col gap-4">
            <BackupCodesList codes={step.codes} />
            <div className="flex gap-2">
              {continueTarget ? (
                <Button asChild>
                  <Link href={continueTarget.href}>Continue to {continueTarget.name}</Link>
                </Button>
              ) : (
                <Button onClick={() => setStep({ kind: "idle" })}>I&apos;ve saved them</Button>
              )}
            </div>
          </div>
        ) : enabled ? (
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => setDialog("regenerate")}>
              New backup codes
            </Button>
            <Button variant="outline" className="text-destructive" onClick={() => setDialog("disable")}>
              Turn off
            </Button>
          </div>
        ) : (
          <div>
            <Button onClick={() => setDialog("enable")}>Turn on</Button>
          </div>
        )}
      </CardContent>

      <PasswordConfirmDialog
        open={dialog === "enable"}
        onOpenChange={(open) => !open && setDialog(null)}
        title="Turn on two-factor authentication"
        description="Enter your password to set up an authenticator app."
        confirmLabel="Continue"
        onConfirm={async (password) => {
          const { data, error } = await authClient.twoFactor.enable({ password });
          if (error) return twoFactorErrorMessage(error);
          if (!data || !("totpURI" in data) || !data.totpURI) return "Couldn't start the setup. Try again.";
          setStep({ kind: "enroll", totpUri: data.totpURI, backupCodes: data.backupCodes ?? [] });
          setDialog(null);
          return null;
        }}
      />
      <PasswordConfirmDialog
        open={dialog === "regenerate"}
        onOpenChange={(open) => !open && setDialog(null)}
        title="Make new backup codes"
        description="Your current backup codes stop working."
        confirmLabel="Make new codes"
        onConfirm={async (password) => {
          const { data, error } = await authClient.twoFactor.generateBackupCodes({ password });
          if (error) return twoFactorErrorMessage(error);
          setStep({ kind: "codes", codes: data?.backupCodes ?? [] });
          setContinueTarget(undefined);
          setDialog(null);
          return null;
        }}
      />
      <PasswordConfirmDialog
        open={dialog === "disable"}
        onOpenChange={(open) => !open && setDialog(null)}
        title="Turn off two-factor authentication"
        description={
          requiredBy.length > 0
            ? `${requiredBy.join(", ")} ${requiredBy.length === 1 ? "requires" : "require"} it: you won't be able to use ${requiredBy.length === 1 ? "that workspace" : "those workspaces"} until you turn it back on.`
            : "Your password alone will sign you in. Your authenticator app and backup codes stop working."
        }
        confirmLabel="Turn off"
        destructive
        onConfirm={async (password) => {
          const { error } = await authClient.twoFactor.disable({ password });
          if (error) return twoFactorErrorMessage(error);
          setDialog(null);
          setStep({ kind: "idle" });
          toast.success("Two-factor authentication is off");
          router.refresh();
          return null;
        }}
      />
    </Card>
  );
}
