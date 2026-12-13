import { readFileSync } from "node:fs";
import {
  API_INT_SETTINGS,
  MCP_INT_SETTINGS,
  SERVICE_ENV,
  WEB_INT_SETTINGS,
  type IntSetting,
} from "@knotworking/core";
import { describe, expect, it } from "vitest";

/**
 * The self-hosted stack passes each setting to the service that reads it (audit M5: compose.yaml
 * once dropped NOTIFICATION_SWEEP_INTERVAL_SECONDS and MCP_MAX_BODY_BYTES), and the environment
 * examples, turbo.json and docs/self-hosting.md describe the same numeric settings.
 */
const repoFile = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

type Environment = Map<string, string | null>;

/**
 * The `environment:` maps of compose.yaml's services, with `<<: *anchor` merges resolved. A small
 * reader for this file's layout (two-space indents, block maps), so the test needs no YAML library;
 * `docker compose config` renders the same names.
 */
function composeEnvironments(text: string): Map<string, Environment> {
  const anchors = new Map<string, Environment>();
  const services = new Map<string, Environment>();
  let current: Environment | undefined;
  let currentIndent = 0;
  let section: "anchor" | "services" | undefined;
  let service: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (indent === 0) {
      current = undefined;
      const anchor = /^[\w-]+: &([\w-]+)$/.exec(content);
      section = anchor ? "anchor" : content === "services:" ? "services" : undefined;
      if (anchor) anchors.set(anchor[1]!, (current = new Map()));
      currentIndent = 2;
      continue;
    }
    if (section === "services" && indent === 2) {
      service = content.replace(/:$/, "");
      current = undefined;
      continue;
    }
    if (section === "services" && indent === 4) {
      current = content === "environment:" && service ? new Map() : undefined;
      if (current) services.set(service!, current);
      currentIndent = 6;
      continue;
    }
    if (!current || indent !== currentIndent) continue;
    const merge = /^<<: \*([\w-]+)$/.exec(content);
    if (merge) {
      const anchored = anchors.get(merge[1]!);
      if (!anchored) throw new Error(`compose.yaml merges unknown anchor *${merge[1]}`);
      for (const [key, value] of anchored) current.set(key, value);
      continue;
    }
    if (content.startsWith("<<:")) throw new Error(`Unsupported merge in compose.yaml: ${content}`);
    const entry = /^([A-Z][A-Z0-9_]*):(?:\s+(.*?))?(?:\s+#.*)?$/.exec(content);
    if (entry) current.set(entry[1]!, entry[2]?.replace(/^(["'])(.*)\1$/, "$2") ?? null);
  }
  return services;
}

const compose = composeEnvironments(repoFile("compose.yaml"));
const env = (service: string) => {
  const found = compose.get(service);
  if (!found) throw new Error(`compose.yaml has no environment for ${service}`);
  return found;
};

/** `ENV` names a Dockerfile stage sets itself. */
function imageEnv(stage: string): Set<string> {
  const dockerfile = repoFile("Dockerfile");
  const body = dockerfile.split(/^FROM /m).find((part) => new RegExp(`^\\S+ AS ${stage}\\b`).test(part));
  const names = [...(body ?? "").matchAll(/^ENV (.+)$/gm)].flatMap((m) =>
    [...m[1]!.matchAll(/([A-Z][A-Z0-9_]*)=/g)].map((n) => n[1]!),
  );
  return new Set(names);
}

/**
 * Read by the service but deliberately not passed by compose.yaml, with the reason.
 */
const notPassed: Record<"api" | "mcp", Record<string, string>> = {
  api: {
    NODE_ENV: "image",
    PORT: "image",
    MIGRATIONS_DIR: "image",
    MCP_PORT: "only used without MCP_INTERNAL_URL, which compose sets",
    DEV_LOG_EMAILS: "development only",
  },
  mcp: { MCP_PORT: "image", MCP_HOST: "image" },
};

describe("compose.yaml", () => {
  it("reads the services and the shared auth block", () => {
    expect([...compose.keys()]).toEqual(expect.arrayContaining(["db", "api", "web", "mcp", "caddy"]));
    expect(env("api").get("API_HOST")).toBe("0.0.0.0");
    expect(env("api").has("BETTER_AUTH_SECRET")).toBe(true);
    expect(env("mcp").has("BETTER_AUTH_SECRET")).toBe(false);
  });

  for (const service of ["api", "mcp"] as const) {
    it(`passes every setting the ${service} reads to the ${service} service`, () => {
      const passed = env(service);
      const missing = SERVICE_ENV[service].filter(
        (name) => !passed.has(name) && !(name in notPassed[service]),
      );
      expect(missing).toEqual([]);
    });

    it(`sets what it leaves out for the ${service} in the image, or says why`, () => {
      const image = imageEnv(service);
      for (const [name, reason] of Object.entries(notPassed[service])) {
        expect(SERVICE_ENV[service], name).toContain(name);
        if (reason === "image") expect(image, `${name} in the ${service} image`).toContain(name);
      }
      if (service === "api") expect(env("api").get("MCP_INTERNAL_URL")).toBe("http://mcp:4100/mcp");
    });
  }

  it("gives numeric settings the same default the services use, or passes them through unset", () => {
    for (const [service, settings] of [
      ["api", API_INT_SETTINGS],
      ["mcp", MCP_INT_SETTINGS],
    ] as const) {
      for (const setting of Object.values(settings) as IntSetting[]) {
        const value = env(service).get(setting.name);
        // Not passed (checked above), or passed through only when set in deploy/.env.
        if (value === undefined || value === null) continue;
        const fallback = /^\$\{(\w+):-([^}]*)\}$/.exec(value);
        expect(fallback?.[1], `${service} ${setting.name}`).toBe(setting.name);
        expect(fallback?.[2], `${service} ${setting.name}`).toBe(String(setting.default));
      }
    }
  });

  it("does not pass one service's numeric settings to another", () => {
    const apiOnly = Object.values(API_INT_SETTINGS)
      .map((s) => s.name)
      .filter((name) => !SERVICE_ENV.mcp.includes(name as never));
    const mcpOnly = Object.values(MCP_INT_SETTINGS)
      .map((s) => s.name)
      .filter((name) => !SERVICE_ENV.api.includes(name as never));
    expect(apiOnly.filter((name) => env("mcp").has(name))).toEqual([]);
    expect(mcpOnly.filter((name) => env("api").has(name))).toEqual([]);
  });

  it("tells the web app about the one proxy (Caddy) in front of it", () => {
    expect(env("web").get(WEB_INT_SETTINGS.trustedProxies.name)).toBe("1");
  });
});

describe("numeric settings are documented", () => {
  const operatorSettings = [...Object.values(API_INT_SETTINGS), ...Object.values(MCP_INT_SETTINGS)].filter(
    (s) => s.name !== "PORT" && s.name !== "MCP_PORT",
  );
  const allSettings = [
    ...Object.values(API_INT_SETTINGS),
    ...Object.values(MCP_INT_SETTINGS),
    ...Object.values(WEB_INT_SETTINGS),
  ];

  it.each([".env.example", "deploy/env.example"])("in %s, with their defaults", (path) => {
    const text = repoFile(path);
    for (const setting of operatorSettings) {
      const line = new RegExp(`^#? ?${setting.name}=(\\S*)`, "m").exec(text);
      expect(line, `${setting.name} in ${path}`).not.toBeNull();
      // Example values may differ from the default only where the example says so (e.g. 90 days).
      if (setting.name !== "SYNC_RETENTION_DAYS")
        expect(line![1], `${setting.name} in ${path}`).toBe(String(setting.default));
    }
  });

  it("in turbo.json's globalEnv", () => {
    const globalEnv = (JSON.parse(repoFile("turbo.json")) as { globalEnv: string[] }).globalEnv;
    expect(allSettings.map((s) => s.name).filter((name) => !globalEnv.includes(name))).toEqual([]);
  });

  it("in docs/self-hosting.md, with unit, default and range", () => {
    const docs = repoFile("docs/self-hosting.md");
    for (const setting of allSettings) {
      // The row of the "Numeric settings" table (the setting may appear in other tables too).
      const row = docs
        .split("\n")
        .find(
          (line) =>
            line.startsWith(`| \`${setting.name}\` `) && line.includes(` ${setting.min} to ${setting.max} `),
        );
      expect(row, setting.name).toBeDefined();
      expect(row, setting.name).toContain(` ${setting.unit} `);
      if (setting !== WEB_INT_SETTINGS.trustedProxies)
        expect(row, setting.name).toContain(`\`${setting.default}\``);
    }
  });
});
