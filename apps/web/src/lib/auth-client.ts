"use client";

import { createApiClient, unwrap, ApiError } from "@knotworking/api-client";
import { twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

/**
 * Better Auth in the browser — talks to /api/auth on this origin. With the two-factor plugin, a
 * password sign-in that needs a second step answers `{ twoFactorRedirect: true }` and sets no
 * session; the sign-in form then sends the person to `/login/two-factor`.
 */
export const authClient = createAuthClient({ plugins: [twoFactorClient()] });

/** Messages for Better Auth's two-factor error codes, in Knotworking's words. */
export function twoFactorErrorMessage(error: { code?: string; message?: string; status?: number }) {
  switch (error.code) {
    case "INVALID_CODE":
      return "That code didn't work. Check the time on your phone and try the newest code.";
    case "INVALID_BACKUP_CODE":
      return "That backup code didn't work. Each code can be used once.";
    case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
    case "INVALID_TWO_FACTOR_COOKIE":
      return "This sign-in has expired or had too many tries. Sign in again.";
    case "ACCOUNT_TEMPORARILY_LOCKED":
      return "Too many wrong codes. Wait 15 minutes, then sign in again.";
    case "INVALID_PASSWORD":
      return "Incorrect password.";
  }
  if (error.status === 429) return "Too many attempts. Wait a minute and try again.";
  return error.message ?? "Something went wrong. Please try again.";
}

/**
 * Typed API client for browser-side mutations (same-origin /api/v1 → API). Client components may
 * build it while rendering (only calling it from handlers), which also runs during the server
 * render, where there is no `window`: that client gets a placeholder origin and is never called.
 */
export const browserApi = () =>
  createApiClient(`${typeof window === "undefined" ? "http://localhost" : window.location.origin}/api`);

export { unwrap, ApiError };

/** Like `unwrap` for endpoints that answer 204 No Content: resolves on success, throws `ApiError` otherwise. */
export async function unwrapEmpty(responsePromise: Promise<Response>) {
  const res = await responsePromise;
  if (res.ok) return;
  const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  throw new ApiError(
    res.status,
    body?.error?.code ?? "unknown",
    body?.error?.message ?? `Request failed (${res.status})`,
  );
}

export function errorMessage(err: unknown) {
  if (err instanceof ApiError) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string")
    return err.message;
  return "Something went wrong. Please try again.";
}
