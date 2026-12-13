import { readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { format } from "node:util";
import { createTestDb } from "@knotworking/db/testing";
import { expect, it, vi } from "vitest";
import { createMailer, type MailMessage } from "./mailer";
import { prepareSetup } from "./services/setup";
import { makeApp, signIn } from "./test-utils";

function captureLogs() {
  const lines: string[] = [];
  const spies = (["info", "error", "warn", "log", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(format(...args));
    }),
  );
  return {
    output: () => lines.join("\n"),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

it.each(["no SMTP", "failed SMTP"])(
  "keeps admin sharing usable and credentials private with %s",
  async (mode) => {
    const mailer =
      mode === "no SMTP"
        ? createMailer({ NODE_ENV: "production", DEV_LOG_EMAILS: "1" })
        : {
            configured: true,
            async send(message: MailMessage) {
              throw Object.assign(new Error("synthetic-private-response " + message.text), {
                code: "synthetic-private-code",
                response: message,
              });
            },
          };
    const logs = captureLogs();
    try {
      const ctx = await makeApp({ seed: true, log: true, mailer });
      try {
        const { cookie } = await signIn(ctx, "ada@knotworking.dev");
        const base = "/v1/workspaces/acme";
        const invite = await ctx.req(base + "/invitations", {
          cookie,
          method: "POST",
          json: { email: "synthetic-mail@example.test", role: "member" },
        });
        expect(invite.status).toBe(201);
        const invitation = await invite.json();
        expect(invitation.emailed).toBe(false);
        expect(invitation.url).toContain("/invite/");
        const token = invitation.url.split("/invite/")[1];
        expect((await ctx.req("/v1/public/invitations/" + token)).status).toBe(200);
        const { members } = await (await ctx.req(base + "/members?value=synthetic-query", { cookie })).json();
        const target = members.find((m: { email: string }) => m.email === "priya@knotworking.dev");
        const reset = await ctx.req(base + "/members/" + target.userId + "/password-reset", {
          method: "POST",
          cookie,
        });
        expect(reset.status).toBe(200);
        const link = await reset.json();
        expect(link.emailed).toBe(false);
        expect(link.url).toContain("/reset-password/");
        const code = new URL(link.url).pathname.split("/").at(-1)!;
        const response = await ctx.req("/api/auth/request-password-reset", {
          method: "POST",
          json: { email: target.email },
        });
        expect(response.status).toBe(200);
        expect(await response.text()).not.toContain("synthetic-private");
        expect(JSON.stringify([invitation, link])).not.toContain("synthetic-private");
        const output = logs.output();
        expect(output).toContain("GET /v1/workspaces/:slug/members 200");
        for (const value of [
          token,
          code,
          cookie,
          target.email,
          "synthetic-mail@example.test",
          "synthetic-private",
          "synthetic-query",
          "Accept the invitation",
          "Use this link to choose a new password",
        ])
          expect(output).not.toContain(value);
        if (mode === "failed SMTP") expect(output).toContain("[mail]");
      } finally {
        await ctx.handle.close();
      }
    } finally {
      logs.restore();
    }
  },
  60_000,
);

it("hands off a private setup file, keeps it on failure and removes it after setup", async () => {
  const logs = captureLogs();
  const handle = await createTestDb({ seed: false });
  const fixed = "synthetic-fixed-setup-secret";
  const setup = await prepareSetup(handle.db, "");
  try {
    const configured = await prepareSetup(handle.db, fixed);
    expect(configured?.token).toBe(fixed);
    expect(configured?.dispose).toBeUndefined();
    expect(configured?.hint).not.toContain(fixed);
    const path = setup!.hint.split(": ").at(-1)!;
    expect(setup!.hint).not.toContain(setup!.token);
    expect(setup!.hint).not.toContain("?token=");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(path))).mode & 0o777).toBe(0o700);
    const token = (await readFile(path, "utf8")).trim();
    const ctx = await makeApp({ seed: false, log: true, handle, setup });
    const create = (code: string) =>
      ctx.req("/v1/public/setup", {
        method: "POST",
        json: {
          token: code,
          name: "Test Owner",
          email: "owner@synthetic.test",
          password: "synthetic-owner-password",
          workspaceName: "Test Workspace",
        },
      });
    expect((await create("wrong-code")).status).toBe(403);
    expect((await readFile(path, "utf8")).trim()).toBe(token);
    expect((await create(token)).status).toBe(201);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await prepareSetup(handle.db, fixed)).toBeUndefined();
    expect(logs.output()).toContain("POST /v1/public/setup 201");
    for (const privateValue of [
      token,
      fixed,
      "wrong-code",
      "synthetic-owner-password",
      "owner@synthetic.test",
    ])
      expect(logs.output()).not.toContain(privateValue);
  } finally {
    logs.restore();
    await setup?.dispose?.();
    await handle.close();
  }
}, 60_000);

it("previews mail only with an explicit development opt-in", async () => {
  const logs = captureLogs();
  const mail = { to: "dev@synthetic.test", subject: "example subject", text: "synthetic-body" };
  try {
    for (const env of [
      {},
      { NODE_ENV: "development" },
      { DEV_LOG_EMAILS: "1" },
      { NODE_ENV: "production", DEV_LOG_EMAILS: "1" },
    ])
      await createMailer(env).send(mail);
    expect(logs.output()).toBe("");
    await createMailer({ NODE_ENV: "development", DEV_LOG_EMAILS: "1" }).send(mail);
    expect(logs.output()).toContain(mail.text);
  } finally {
    logs.restore();
  }
});

it("keeps SMTP credentials and transport debugging out of diagnostics", async () => {
  const logs = captureLogs();
  try {
    expect(() => createMailer({ SMTP_URL: "bad-synthetic-password" })).toThrow(
      /^Invalid SMTP_URL\. Check the SMTP scheme and credentials\.$/,
    );
    const mailer = createMailer({
      NODE_ENV: "production",
      SMTP_URL: "smtp://dev:synthetic-password@127.0.0.1:1?debug=true&logger=true&transactionLog=true",
    });
    await expect(
      mailer.send({ to: "dev@synthetic.test", subject: "private subject", text: "private body" }),
    ).rejects.toThrow();
    expect(logs.output()).toBe("");
  } finally {
    logs.restore();
  }
}, 15_000);
