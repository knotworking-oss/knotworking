"use client";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@knotworking/ui/components/card";
import { useRouter } from "next/navigation";
import { TwoFactorChallengeForm } from "@/components/two-factor";
import { authClient, twoFactorErrorMessage } from "@/lib/auth-client";

export function TwoFactorChallenge() {
  const router = useRouter();
  return (
    <Card>
      <CardHeader className="text-center">
        <CardTitle className="text-xl">Two-factor verification</CardTitle>
        <CardDescription>Confirm it&apos;s you with your authenticator app</CardDescription>
      </CardHeader>
      <CardContent>
        <TwoFactorChallengeForm
          onSubmit={async ({ method, code, trustDevice }) => {
            const { error } =
              method === "totp"
                ? await authClient.twoFactor.verifyTotp({ code, trustDevice })
                : await authClient.twoFactor.verifyBackupCode({ code, trustDevice });
            if (error) return twoFactorErrorMessage(error);
            router.replace("/");
            router.refresh();
            return null;
          }}
          onCancel={() => router.replace("/login")}
        />
      </CardContent>
    </Card>
  );
}
