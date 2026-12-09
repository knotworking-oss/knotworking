import { Alert, AlertDescription, AlertTitle } from "@knotworking/ui/components/alert";
import { ArrowLeft, ShieldAlert } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { getMe } from "@/lib/api";
import { TwoFactorSettings } from "./two-factor-settings";

export const metadata: Metadata = { title: "Security" };

/**
 * The signed-in person's own sign-in security. It lives outside any workspace (`/settings` is a
 * reserved slug) so a workspace that requires two-factor sign-in can send people here to set it up.
 */
export default async function SecurityPage({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  const [me, { from }] = await Promise.all([getMe(), searchParams]);
  const requiring = me.workspaces.filter((w) => w.requireTwoFactor);
  const mustSetUp = !me.security.twoFactorEnabled && me.security.hasPassword && requiring.length > 0;
  const back = me.workspaces.find((w) => w.slug === from) ?? me.workspaces[0];

  return (
    <div className="min-h-dvh bg-muted/40">
      <main className="mx-auto flex max-w-2xl flex-col gap-6 px-6 py-10">
        {back && (
          <Link
            href={`/${back.slug}`}
            className="flex items-center gap-1 text-sm text-muted-foreground underline-offset-4 hover:underline"
          >
            <ArrowLeft className="size-4" /> Back to {back.name}
          </Link>
        )}
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold tracking-tight">Security</h1>
          <p className="text-sm text-muted-foreground">How you sign in as {me.user.email}.</p>
        </div>
        {mustSetUp && (
          <Alert>
            <ShieldAlert />
            <AlertTitle>Two-factor authentication is required</AlertTitle>
            <AlertDescription>
              {requiring.map((w) => w.name).join(", ")} {requiring.length === 1 ? "requires" : "require"}{" "}
              two-factor authentication. Turn it on below to continue.
            </AlertDescription>
          </Alert>
        )}
        <TwoFactorSettings
          enabled={me.security.twoFactorEnabled}
          hasPassword={me.security.hasPassword}
          requiredBy={requiring.map((w) => w.name)}
          continueTo={mustSetUp && back ? { href: `/${back.slug}`, name: back.name } : undefined}
        />
      </main>
    </div>
  );
}
