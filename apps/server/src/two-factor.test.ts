import { createHmac } from "node:crypto";
import { newId } from "@knotworking/core";
import { sessions, twoFactors, users, workspaceMembers } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

const PASSWORD = "knotworking-demo";

/** RFC 6238 code for the secret in an `otpauth://` URI, `step` periods from now. */
function totp(uri: string, step = 0) {
  const encoded = new URL(uri).searchParams.get("secret")!;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of encoded.toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + step));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** A code that is valid in none of the accepted periods. */
function wrongCode(uri: string) {
  const valid = new Set([-1, 0, 1].map((s) => totp(uri, s)));
  for (let n = 0; ; n++) {
    const code = String(n).padStart(6, "0");
    if (!valid.has(code)) return code;
  }
}

const cookiesOf = (res: Res) =>
  res.headers
    .getSetCookie()
    .filter((c) => !/max-age=0/i.test(c))
    .map((c) => c.split(";")[0])
    .join("; ");

/** Merges Set-Cookie updates into a cookie header (later values win, expired ones are dropped). */
function mergeCookies(cookie: string, res: Res) {
  const jar = new Map(
    cookie
      .split("; ")
      .filter(Boolean)
      .map((c) => [c.slice(0, c.indexOf("=")), c] as const),
  );
  for (const raw of res.headers.getSetCookie()) {
    const pair = raw.split(";")[0]!;
    const name = pair.slice(0, pair.indexOf("="));
    if (/max-age=0/i.test(raw) || pair.endsWith("=")) jar.delete(name);
    else jar.set(name, pair);
  }
  return [...jar.values()].join("; ");
}

describe("two-factor sign-in", () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
  }, 120_000);
  afterAll(() => ctx.handle.close());

  const post = (path: string, cookie: string, json: unknown = {}) =>
    ctx.req(`/api/auth${path}`, { method: "POST", cookie, json });

  /** Enables TOTP for an account and returns its URI, backup codes and a fresh session cookie. */
  async function enable(email: string) {
    let { cookie } = await signIn(ctx, email);
    const started = await post("/two-factor/enable", cookie, { password: PASSWORD });
    expect(started.status).toBe(200);
    const { totpURI, backupCodes } = (await started.json()) as { totpURI: string; backupCodes: string[] };
    const verified = await post("/two-factor/verify-totp", cookie, { code: totp(totpURI) });
    expect(verified.status).toBe(200);
    // Turning it on replaces the session.
    cookie = mergeCookies(cookie, verified);
    return { totpURI, backupCodes, cookie };
  }

  it("enables TOTP only after a code from the app is verified, and stores the secret encrypted", async () => {
    const { cookie } = await signIn(ctx, "priya@knotworking.dev");
    expect((await post("/two-factor/enable", cookie, { password: "wrong-password" })).status).toBe(400);

    const started = await post("/two-factor/enable", cookie, { password: PASSWORD });
    const { totpURI, backupCodes } = await started.json();
    expect(totpURI).toMatch(/^otpauth:\/\/totp\/Knotworking:priya%40knotworking\.dev\?/);
    expect(new URL(totpURI).searchParams.get("issuer")).toBe("Knotworking");
    expect(backupCodes).toHaveLength(10);

    // Not on yet: a sign-in has no second step.
    let me = await (await ctx.req("/v1/me", { cookie })).json();
    expect(me.security).toEqual({ twoFactorEnabled: false, hasPassword: true });
    expect((await signIn(ctx, "priya@knotworking.dev")).body.twoFactorRedirect).toBeUndefined();

    const [row] = await ctx.handle.db.select().from(twoFactors);
    const secret = new URL(totpURI).searchParams.get("secret")!;
    expect(row!.verified).toBe(false);
    expect(row!.secret).not.toContain(secret);
    for (const code of backupCodes) expect(row!.backupCodes).not.toContain(code);

    expect((await post("/two-factor/verify-totp", cookie, { code: wrongCode(totpURI) })).status).toBe(401);
    const verified = await post("/two-factor/verify-totp", cookie, { code: totp(totpURI) });
    expect(verified.status).toBe(200);
    me = await (await ctx.req("/v1/me", { cookie: mergeCookies(cookie, verified) })).json();
    expect(me.security.twoFactorEnabled).toBe(true);
  });

  it("challenges a password sign-in until a code is entered, and allows 5 tries per challenge", async () => {
    const { totpURI } = await enable("tomas@knotworking.dev");
    const first = await signIn(ctx, "tomas@knotworking.dev");
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
    // No session yet: only the short-lived challenge cookie.
    expect((await ctx.req("/v1/me", { cookie: first.cookie })).status).toBe(401);

    const bad = wrongCode(totpURI);
    for (let i = 0; i < 5; i++) {
      expect((await post("/two-factor/verify-totp", first.cookie, { code: bad })).status).toBe(401);
    }
    const exhausted = await post("/two-factor/verify-totp", first.cookie, { code: totp(totpURI) });
    expect(exhausted.status).toBe(400);
    expect((await exhausted.json()).code).toBe("TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE");

    const second = await signIn(ctx, "tomas@knotworking.dev");
    const ok = await post("/two-factor/verify-totp", second.cookie, { code: totp(totpURI) });
    expect(ok.status).toBe(200);
    const me = await ctx.req("/v1/me", { cookie: mergeCookies(second.cookie, ok) });
    expect(me.status).toBe(200);
    expect((await me.json()).user.email).toBe("tomas@knotworking.dev");
  });

  it("accepts each backup code once, and regenerating replaces them", async () => {
    const { backupCodes, cookie } = await enable("noor@knotworking.dev");
    const code = backupCodes[0]!;

    const first = await signIn(ctx, "noor@knotworking.dev");
    const used = await post("/two-factor/verify-backup-code", first.cookie, { code });
    expect(used.status).toBe(200);
    expect((await ctx.req("/v1/me", { cookie: mergeCookies(first.cookie, used) })).status).toBe(200);

    const again = await signIn(ctx, "noor@knotworking.dev");
    const reused = await post("/two-factor/verify-backup-code", again.cookie, { code });
    expect(reused.status).toBe(401);
    expect((await reused.json()).code).toBe("INVALID_BACKUP_CODE");

    // Regenerating needs the password and invalidates the old codes.
    expect((await post("/two-factor/generate-backup-codes", cookie, { password: "nope" })).status).toBe(400);
    const regenerated = await post("/two-factor/generate-backup-codes", cookie, { password: PASSWORD });
    const { backupCodes: fresh } = await regenerated.json();
    expect(fresh).toHaveLength(10);
    const third = await signIn(ctx, "noor@knotworking.dev");
    expect(
      (await post("/two-factor/verify-backup-code", third.cookie, { code: backupCodes[1] })).status,
    ).toBe(401);
    expect((await post("/two-factor/verify-backup-code", third.cookie, { code: fresh[0] })).status).toBe(200);
  });

  it("skips the challenge on a trusted device, and turning it off needs the password", async () => {
    const { totpURI, cookie } = await enable("marcus@knotworking.dev");
    const challenge = await signIn(ctx, "marcus@knotworking.dev");
    const trusted = await post("/two-factor/verify-totp", challenge.cookie, {
      code: totp(totpURI),
      trustDevice: true,
    });
    expect(trusted.status).toBe(200);
    const trustCookie = cookiesOf(trusted)
      .split("; ")
      .find((c) => c.includes("trust_device"))!;
    expect(trustCookie).toBeTruthy();

    const again = await ctx.req("/api/auth/sign-in/email", {
      method: "POST",
      cookie: trustCookie,
      json: { email: "marcus@knotworking.dev", password: PASSWORD },
    });
    expect((await again.json()).twoFactorRedirect).toBeUndefined();
    // Without the cookie, the challenge is back.
    expect((await signIn(ctx, "marcus@knotworking.dev")).body.twoFactorRedirect).toBe(true);

    expect((await post("/two-factor/disable", cookie, { password: "wrong-password" })).status).toBe(400);
    const off = await post("/two-factor/disable", cookie, { password: PASSWORD });
    expect(off.status).toBe(200);
    expect((await signIn(ctx, "marcus@knotworking.dev")).body.twoFactorRedirect).toBeUndefined();
    const [row] = await ctx.handle.db
      .select({ on: users.twoFactorEnabled })
      .from(users)
      .where(eq(users.email, "marcus@knotworking.dev"));
    expect(row!.on).toBe(false);
  });
});

describe("two-factor rate limit", () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await makeApp({ seed: true, twoFactorRateLimit: { max: 3, windowMs: 60_000 } });
  }, 120_000);
  afterAll(() => ctx.handle.close());

  it("limits two-factor requests per client", async () => {
    const { cookie } = await signIn(ctx, "ada@knotworking.dev");
    for (let i = 0; i < 3; i++) {
      const res = await ctx.req("/api/auth/two-factor/verify-totp", {
        method: "POST",
        cookie,
        json: { code: "000000" },
      });
      expect(res.status).not.toBe(429);
    }
    const limited = await ctx.req("/api/auth/two-factor/verify-totp", {
      method: "POST",
      cookie,
      json: { code: "000000" },
    });
    expect(limited.status).toBe(429);
    expect((await limited.json()).error.code).toBe("rate_limited");
  });
});

describe("workspace two-factor requirement", () => {
  let ctx: TestCtx;
  let ada: string;
  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
  }, 120_000);
  afterAll(() => ctx.handle.close());

  const settings = (cookie: string, requireTwoFactor: boolean) =>
    ctx.req("/v1/workspaces/acme/settings", { method: "PATCH", cookie, json: { requireTwoFactor } });

  it("can only be turned on by an owner or admin who has two-factor on", async () => {
    const marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    expect((await settings(marcus, true)).status).toBe(403);

    const refused = await settings(ada, true);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("two_factor_not_enabled");

    const started = await ctx.req("/api/auth/two-factor/enable", {
      method: "POST",
      cookie: ada,
      json: { password: PASSWORD },
    });
    const { totpURI } = await started.json();
    const verified = await ctx.req("/api/auth/two-factor/verify-totp", {
      method: "POST",
      cookie: ada,
      json: { code: totp(totpURI) },
    });
    ada = mergeCookies(ada, verified);

    const on = await settings(ada, true);
    expect(on.status).toBe(200);
    expect((await on.json()).requireTwoFactor).toBe(true);
    expect(
      (await (await ctx.req("/v1/workspaces/acme/settings", { cookie: ada })).json()).requireTwoFactor,
    ).toBe(true);
    // The owner who turned it on keeps working.
    expect((await ctx.req("/v1/workspaces/acme/bootstrap", { cookie: ada })).status).toBe(200);
  });

  it("refuses password members without two-factor, but not their API tokens or /v1/me", async () => {
    // A token made before the requirement existed (requirement is off for this step).
    const priya = (await signIn(ctx, "priya@knotworking.dev")).cookie;
    expect((await settings(ada, false)).status).toBe(200);
    const minted = await ctx.req("/v1/me/api-tokens", {
      method: "POST",
      cookie: priya,
      json: { name: "agent", scope: "read" },
    });
    expect(minted.status).toBe(201);
    const { token } = await minted.json();
    expect((await settings(ada, true)).status).toBe(200);

    const refused = await ctx.req("/v1/workspaces/acme/bootstrap", { cookie: priya });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe("two_factor_required");

    const me = await (await ctx.req("/v1/me", { cookie: priya })).json();
    expect(me.security).toEqual({ twoFactorEnabled: false, hasPassword: true });
    expect(me.workspaces.find((w: { slug: string }) => w.slug === "acme").requireTwoFactor).toBe(true);

    // The existing token still works; a new one can't be minted until two-factor is on.
    const viaToken = await ctx.req("/v1/workspaces/acme/settings", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(viaToken.status).toBe(200);
    const mint = await ctx.req("/v1/me/api-tokens", {
      method: "POST",
      cookie: priya,
      json: { name: "another", scope: "read" },
    });
    expect(mint.status).toBe(403);
    expect((await mint.json()).error.code).toBe("two_factor_required");

    // Setting it up lets them in.
    const started = await ctx.req("/api/auth/two-factor/enable", {
      method: "POST",
      cookie: priya,
      json: { password: PASSWORD },
    });
    const { totpURI } = await started.json();
    const verified = await ctx.req("/api/auth/two-factor/verify-totp", {
      method: "POST",
      cookie: priya,
      json: { code: totp(totpURI) },
    });
    const after = mergeCookies(priya, verified);
    expect((await ctx.req("/v1/workspaces/acme/bootstrap", { cookie: after })).status).toBe(200);
  });

  it("exempts accounts that only sign in with an OAuth provider", async () => {
    const [user] = await ctx.handle.db
      .insert(users)
      .values({ email: "oauth-only@example.invalid", name: "OAuth Only", emailVerified: true })
      .returning();
    const [ws] = await ctx.handle.db
      .select({ workspaceId: workspaceMembers.workspaceId })
      .from(workspaceMembers)
      .limit(1);
    await ctx.handle.db
      .insert(workspaceMembers)
      .values({ workspaceId: ws!.workspaceId, userId: user!.id, role: "member" });
    const token = `oauth-${newId()}`;
    await ctx.handle.db
      .insert(sessions)
      .values({ userId: user!.id, token, expiresAt: new Date(Date.now() + 3_600_000) });
    const res = await ctx.req("/v1/workspaces/acme/settings", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });

  it("lets an admin reset a member's two-factor, and emails the member", async () => {
    const priyaId = (
      await ctx.handle.db.select({ id: users.id }).from(users).where(eq(users.email, "priya@knotworking.dev"))
    )[0]!.id;
    const adaId = (
      await ctx.handle.db.select({ id: users.id }).from(users).where(eq(users.email, "ada@knotworking.dev"))
    )[0]!.id;
    const reset = (cookie: string, userId: string) =>
      ctx.req(`/v1/workspaces/acme/members/${userId}/two-factor/reset`, { method: "POST", cookie });

    // Members can't; owners can't reset themselves here. (Requirement off so Marcus gets that far.)
    expect((await settings(ada, false)).status).toBe(200);
    const marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    expect((await reset(marcus, priyaId)).status).toBe(403);
    expect((await reset(ada, adaId)).status).toBe(409);

    // Only admins see who has it on.
    const asAdmin = await (await ctx.req("/v1/workspaces/acme/members", { cookie: ada })).json();
    expect(asAdmin.members.find((m: { userId: string }) => m.userId === priyaId).twoFactorEnabled).toBe(true);
    const asMember = await (await ctx.req("/v1/workspaces/acme/members", { cookie: marcus })).json();
    expect(
      asMember.members.find((m: { userId: string }) => m.userId === priyaId).twoFactorEnabled,
    ).toBeNull();

    ctx.mailer.sent.length = 0;
    const done = await reset(ada, priyaId);
    expect(done.status).toBe(200);
    const [mail] = ctx.mailer.sent;
    expect(mail!.to).toBe("priya@knotworking.dev");
    expect(mail!.subject).toMatch(/two-factor authentication was turned off/i);
    expect(mail!.text).toContain("Ada Park");
    expect(await ctx.handle.db.select().from(twoFactors).where(eq(twoFactors.userId, priyaId))).toEqual([]);

    // Nothing left to reset; the workspace now sends Priya back to set it up.
    expect((await reset(ada, priyaId)).status).toBe(409);
    expect((await settings(ada, true)).status).toBe(200);
    expect((await signIn(ctx, "priya@knotworking.dev")).body.twoFactorRedirect).toBeUndefined();
    const priya = (await signIn(ctx, "priya@knotworking.dev")).cookie;
    expect((await ctx.req("/v1/workspaces/acme/bootstrap", { cookie: priya })).status).toBe(403);
  });
});
