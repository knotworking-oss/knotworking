import { readIntSetting, WEB_INT_SETTINGS } from "@knotworking/core";

/**
 * How many reverse proxies sit in front of this server and append to X-Forwarded-For
 * (compose.yaml runs Caddy, so 1). A whole number from 0 to 10; anything else (`one`, `-1`, `1.5`)
 * is refused rather than silently trusting nothing. Defaults to 0 in production and 1 in
 * development, where Next.js fills the header in itself. Read at server start by
 * `instrumentation.ts`, so a bad value stops the server instead of failing the first API request.
 */
export function trustedProxies(env: Record<string, string | undefined> = process.env): number {
  return readIntSetting(env, {
    ...WEB_INT_SETTINGS.trustedProxies,
    default: env.NODE_ENV === "production" ? 0 : 1,
  });
}
