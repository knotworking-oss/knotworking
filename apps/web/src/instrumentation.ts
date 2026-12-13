import { trustedProxies } from "./lib/trusted-proxies";

/**
 * Runs once when the Next.js server starts. Route handlers load lazily on their first request, so
 * settings they read are validated here to fail at startup rather than on the first `/api/*` call.
 */
export function register() {
  trustedProxies();
}
