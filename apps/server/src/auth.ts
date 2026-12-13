import { AsyncLocalStorage } from "node:async_hooks";
import { CLIENT_IP_HEADER, newId } from "@knotworking/core";
import {
  accounts,
  hasActiveMembership,
  sessions,
  twoFactors,
  users,
  verifications,
  type Database,
} from "@knotworking/db";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { bearer, twoFactor } from "better-auth/plugins";
import { detachAccount, ensureConnections } from "./calendar/connections";
import { reportMailFailure, type Mailer } from "./mailer";
import { revokeAllApiTokens } from "./services/api-tokens";
import { acceptPendingInvitations, hasPendingInvitation } from "./services/invitations";
import { forgetTrustedDevices } from "./services/two-factor";

export interface AuthConfig {
  db: Database;
  /** Public URL people use to reach Knotworking, e.g. https://knotworking.example.com */
  appUrl: string;
  /** BETTER_AUTH_SECRET — signs sessions and tokens. */
  secret: string;
  mailer: Mailer;
  /** Additional origins allowed to use the API from a browser. */
  trustedOrigins?: string[];
  google?: { clientId: string; clientSecret: string };
  github?: { clientId: string; clientSecret: string };
  microsoft?: { clientId: string; clientSecret: string; tenantId: string };
  /** Test-only override for password hashing/verification (production always uses Better Auth's scrypt). */
  password?: {
    hash: (password: string) => Promise<string>;
    verify: (data: { hash: string; password: string }) => Promise<boolean>;
  };
}

/** The product name Better Auth uses, e.g. as the issuer authenticator apps show for the account. */
export const APP_NAME = "Knotworking";

interface ResetDelivery {
  url?: string;
  emailed: boolean;
}
const resetLinkCapture = new AsyncLocalStorage<ResetDelivery>();

/** Only the authorised admin flow captures the URL and actual delivery outcome. */
export async function captureResetLink(fn: () => Promise<unknown>) {
  const store: ResetDelivery = { emailed: false };
  await resetLinkCapture.run(store, fn);
  return store;
}

/**
 * Authentication for every client. Access is *managed*:
 *  - There is no public sign-up. Accounts are created by the first-run setup or
 *    by accepting an admin's invitation (see services/invitations.ts).
 *  - Google/GitHub sign-in (optional) only creates an account for an email
 *    address with a pending invitation.
 *  - Deactivated members (no active workspace membership) cannot sign in.
 *
 * Web uses an http-only session cookie; desktop/mobile can use the same session
 * as a bearer token (`Authorization: Bearer <token>`).
 */
export function createAuth(config: AuthConfig) {
  const { db, mailer } = config;

  return betterAuth({
    appName: APP_NAME,
    baseURL: config.appUrl,
    basePath: "/api/auth",
    secret: config.secret,
    trustedOrigins: [config.appUrl, ...(config.trustedOrigins ?? [])],
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user: users,
        session: sessions,
        account: accounts,
        verification: verifications,
        twoFactor: twoFactors,
      },
    }),
    user: { fields: { image: "avatarUrl" } },
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // refresh expiry at most once a day
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 10,
      revokeSessionsOnPasswordReset: true,
      ...(config.password ? { password: config.password } : {}),
      // Personal API tokens are credentials too: a completed reset invalidates them, and every
      // browser trusted to skip the second step has to pass it again.
      async onPasswordReset({ user }) {
        await revokeAllApiTokens(db, user.id);
        await forgetTrustedDevices(db, user.id);
      },
      async sendResetPassword({ user, url }) {
        const capture = resetLinkCapture.getStore();
        if (capture) capture.url = url;
        try {
          await mailer.send({
            to: user.email,
            subject: "Reset your Knotworking password",
            text: `Hi ${user.name},\n\nUse this link to choose a new password (valid for 1 hour):\n${url}\n\nIf you didn't ask for this, you can ignore this email.`,
          });
          if (capture) capture.emailed = mailer.configured;
        } catch (err) {
          // The link already exists. Keep it available to the admin and keep
          // self-service responses independent of the existence of the account.
          reportMailFailure("password reset", err);
        }
      },
    },
    socialProviders: {
      // Offline access + consent so connected calendars keep syncing in the background.
      ...(config.google
        ? { google: { ...config.google, accessType: "offline", prompt: "select_account consent" } }
        : {}),
      ...(config.microsoft ? { microsoft: config.microsoft } : {}),
      ...(config.github ? { github: config.github } : {}),
    },
    account: {
      accountLinking: {
        enabled: true,
        // No trusted providers: signing in with Google/Microsoft/GitHub links to an existing
        // account only when the provider says the email is verified (prevents "nOAuth"
        // takeovers). Connecting a calendar while signed in links explicitly instead.
        // A member may connect a calendar under a different address (e.g. a work calendar).
        allowDifferentEmails: true,
      },
      // OAuth tokens (incl. calendar access) are encrypted at rest with BETTER_AUTH_SECRET.
      encryptOAuthTokens: true,
    },
    advanced: {
      database: { generateId: () => newId() },
      // Rate limits key on the client IP that Knotworking's web proxy determined from
      // trusted hops (it strips anything the browser sent). See apps/web/src/app/api.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    // Unused plugin endpoints that would hand out secrets. `/two-factor/get-totp-uri` returns the
    // enrolled authenticator secret to anyone holding a session and the password; enrolment shows
    // it once, from `/two-factor/enable`. Better Auth answers 404, matching paths the way its router does.
    disabledPaths: ["/two-factor/get-totp-uri"],
    // Order matters: after-hooks run in plugin order. `twoFactor` must replace a challenged sign-in's
    // session (expiring its cookie) before `bearer` copies the session cookie into `set-auth-token`.
    plugins: [
      // Two-factor sign-in (docs/architecture.md#two-factor-sign-in): an authenticator app (TOTP)
      // plus ten single-use backup codes. The secret and the codes are encrypted with
      // BETTER_AUTH_SECRET. Only password sign-in is challenged; OAuth providers bring their own MFA.
      // Enabling, regenerating codes and turning it off all need the account password.
      twoFactor({
        issuer: APP_NAME,
        backupCodeOptions: { storeBackupCodes: "encrypted" },
        // "Trust this device" skips the challenge on this browser for 30 days (refreshed on each sign-in).
        trustDeviceMaxAge: 30 * 24 * 60 * 60,
        // Each sign-in challenge allows 5 tries; 10 failures in a row lock the account's second step
        // for 15 minutes, across challenges and methods.
        accountLockout: { enabled: true, maxFailedAttempts: 10, durationSeconds: 15 * 60 },
      }),
      bearer(),
    ],
    databaseHooks: {
      user: {
        create: {
          // Only reached by OAuth sign-ins (password accounts are created by Knotworking itself).
          async before(user) {
            if (!user.emailVerified) {
              throw new APIError("FORBIDDEN", {
                message:
                  "Your sign-in provider didn't confirm this email address, so it can't be used to join.",
              });
            }
            if (!(await hasPendingInvitation(db, user.email))) {
              throw new APIError("FORBIDDEN", {
                message: "Knotworking is invite-only. Ask a workspace admin to invite this email address.",
              });
            }
          },
          async after(user) {
            await acceptPendingInvitations(db, user.id, user.email);
          },
        },
        update: {
          // Turning two-factor off (`/two-factor/disable`) forgets only the current browser's trust.
          // Forget every trusted browser, so none skips the challenge once it is turned on again.
          async after(user) {
            if ((user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === false) {
              await forgetTrustedDevices(db, user.id);
            }
          },
        },
      },
      account: {
        // Linking Google/Microsoft with calendar scopes creates a calendar connection.
        create: { after: async (account) => void (await ensureConnections(db, account.userId)) },
        update: {
          after: async (account) => {
            // `/change-password` updates the credential account through here (a reset goes through
            // `updateMany`, which passes no row, and is covered by `onPasswordReset` above). The
            // credential account holds nothing but the password, so any update to it is a change.
            // After-hooks run once the transaction commits, so using `db` here is safe.
            // Bulk updates pass a row count, so there is no account to reconcile.
            if (typeof account?.userId !== "string") return;
            if (account.providerId === "credential") {
              await revokeAllApiTokens(db, account.userId);
              await forgetTrustedDevices(db, account.userId);
            }
            await ensureConnections(db, account.userId);
          },
        },
        delete: { before: async (account) => void (await detachAccount(db, account.id)) },
      },
      session: {
        create: {
          async before(session) {
            if (!(await hasActiveMembership(db, session.userId))) {
              throw new APIError("FORBIDDEN", {
                message: "Your Knotworking access has been removed. Ask a workspace admin to reactivate you.",
              });
            }
          },
        },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/** Sign-in methods to show on the login page. */
export function enabledProviders(config: Pick<AuthConfig, "google" | "github" | "microsoft">) {
  return [
    ...(config.google ? ["google" as const] : []),
    ...(config.microsoft ? ["microsoft" as const] : []),
    ...(config.github ? ["github" as const] : []),
  ];
}
