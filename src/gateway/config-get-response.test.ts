import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createConfigIO } from "../config/io.factory.js";
import {
  resolveExpectedRootBoundIncludeFile,
  writeRootBoundJsonFile,
} from "../config/mutate.include-io.js";
import { replaceConfigFile } from "../config/mutate.js";
import { ConfigMutationConflictError } from "../config/mutation-conflict.js";
import { REDACTED_SENTINEL, restoreRedactedValues } from "../config/redact-snapshot.js";
import { makeSnapshot } from "../config/redact-snapshot.test-helpers.js";
import {
  invalidateGatewayRuntimeConfigSchema,
  loadGatewayConfigRedactionHints,
} from "../config/runtime-schema.js";
import * as schema from "../config/schema.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/types.openclaw.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { respondConfigMutationConflict } from "./server-methods/config-write-snapshot.js";

const mocks = vi.hoisted(() => ({
  pluginRegistryVersion: 1,
  config: {} as OpenClawConfig,
  snapshot: vi.fn<() => Promise<ConfigFileSnapshot>>(),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  readConfigFileSnapshot: mocks.snapshot,
  getRuntimeConfig: () => mocks.config,
}));

vi.mock("../config/runtime-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/runtime-snapshot.js")>()),
  getRuntimeConfigAppliedHash: () => "applied-1",
}));

vi.mock("../plugins/runtime.js", () => ({
  getActivePluginRegistryVersion: () => mocks.pluginRegistryVersion,
}));

const { invalidateConfigGetResponseCache, readConfigGetResponse: readResponseImpl } =
  await import("./config-get-response.js");

const revisionProjector = {
  projectRawHash: (hash: string) => `raw-token:${hash}`,
  projectResolvedHash: (hash: string) => `resolved-token:${hash}`,
  hashResponseSessionBearer: () => "unused-test-scope",
};

function readResponse(
  params: Omit<Parameters<typeof readResponseImpl>[0], "revisionProjector" | "disclosure"> & {
    disclosure?: "admin" | "read";
  },
) {
  return readResponseImpl({ disclosure: "admin", ...params, revisionProjector });
}

const withToken = (kind: string) => ({
  gateway: { auth: { token: `synthetic-${kind}-token-canary` } },
});
const activeWatcher = () => "active" as const;
const disabledWatcher = () => "disabled" as const;
const readWatched = () => readResponse({ getHotReloadStatus: activeWatcher });

function webhookRoutes(routes: Record<string, unknown>, enabled?: boolean): OpenClawConfig {
  const webhooks = { config: { routes }, ...(enabled === undefined ? {} : { enabled }) };
  return { plugins: { entries: { webhooks } } };
}

function objectSchema(properties: Record<string, unknown>, $defs?: Record<string, unknown>) {
  return { type: "object", properties, ...($defs ? { $defs } : {}) };
}

beforeEach(() => {
  invalidateConfigGetResponseCache();
  mocks.pluginRegistryVersion = 1;
  mocks.config = {};
  invalidateGatewayRuntimeConfigSchema();
  setGatewayPluginMetadataSnapshot(createPluginMetadataSnapshotFixture({ plugins: [] }));
  mocks.snapshot.mockReset().mockResolvedValue(makeSnapshot({ gateway: { port: 19_001 } }));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearCurrentPluginMetadataSnapshot();
  invalidateGatewayRuntimeConfigSchema();
});

it("serves read-scope callers the public projection without source text", async () => {
  const config: OpenClawConfig = {
    ui: { seamColor: "#ff8800", prefs: { locale: "de" } },
    gateway: {
      publicOrigin: "https://gateway.example.test/synthetic-origin-path",
      controlUi: { experimental: { chatBubbles: true } },
    },
    agents: { defaults: { experimental: { decisionAssistance: true } } },
    desktop: { host: { enabled: true, passwordFile: "/run/synthetic-desktop-password-file" } },
    cloudWorkers: { desktop: true },
    tools: { web: { search: { enabled: true, provider: "brave" } } },
    mcp: { servers: { crawler: { url: "https://mcp.example.test/synthetic-mcp-path-key/v2" } } },
    models: {
      providers: {
        relay: {
          baseUrl: "https://relay.example.test/synthetic-base-url-key/v1",
          apiKey: "synthetic-provider-key",
          models: [],
        },
      },
    },
    plugins: {
      entries: {
        courier: { enabled: true, config: { carriers: [{ credential: "synthetic-list-secret" }] } },
      },
    },
  };
  const raw = [
    "{",
    '  // gateway: { auth: { token: "synthetic-commented-token" } },',
    '  models: { providers: { relay: { apiKey: "synthetic-repeated-key", apiKey: "synthetic-provider-key" } } },',
    "}",
  ].join("\n");
  mocks.snapshot.mockResolvedValue(makeSnapshot(config, raw));

  const response = await readResponse({ disclosure: "read" });

  expect(response).toMatchObject({
    raw: null,
    parsed: null,
    valid: true,
    hash: "raw-token:abc123",
    config: {
      ui: { seamColor: "#ff8800", prefs: { locale: "de" } },
      gateway: {
        publicOrigin: "https://gateway.example.test",
        controlUi: { experimental: { chatBubbles: true } },
      },
      agents: { defaults: { experimental: { decisionAssistance: true } } },
      desktop: { host: { enabled: true } },
      cloudWorkers: { desktop: true },
      tools: { web: { search: { enabled: true, provider: "brave" } } },
      mcp: { servers: { crawler: { url: "https://mcp.example.test" } } },
      plugins: { entries: { courier: { enabled: true } } },
    },
  });
  expect(response.runtimeConfig).toEqual(response.config);
  expect(JSON.stringify(response)).not.toMatch(
    /synthetic-(origin-path|mcp-path-key|base-url-key|provider-key|list-secret|commented-token|repeated-key|desktop-password-file)/,
  );
});

it("caches each disclosure tier separately when admin and read callers interleave", async () => {
  mocks.snapshot.mockResolvedValue(makeSnapshot(withToken("tier")));

  const [admin, read, adminAgain, readAgain] = await Promise.all([
    readWatched(),
    readResponse({ getHotReloadStatus: activeWatcher, disclosure: "read" }),
    readWatched(),
    readResponse({ getHotReloadStatus: activeWatcher, disclosure: "read" }),
  ]);

  expect(mocks.snapshot).toHaveBeenCalledTimes(2);
  expect(adminAgain).toBe(admin);
  expect(readAgain).toBe(read);
  expect(admin.raw).toContain(REDACTED_SENTINEL);
  expect(read.raw).toBeNull();
  expect(JSON.stringify(read)).not.toContain("synthetic-tier-token-canary");
});

it("redacts cold config reads without building the form schema", async () => {
  mocks.config = withToken("cold");
  mocks.config.env = { vars: { REDACTION_TEST_INLINE: "synthetic-inline-credential" } };
  mocks.snapshot.mockResolvedValue(makeSnapshot(mocks.config));
  const buildSchema = vi.spyOn(schema, "buildConfigSchemaCore");

  const response = await readWatched();
  const redacted = response.config as OpenClawConfig;
  expect(redacted.gateway?.auth?.token).toBe(REDACTED_SENTINEL);
  expect(redacted.env?.vars?.REDACTION_TEST_INLINE).toBe(REDACTED_SENTINEL);
  expect(JSON.stringify(response)).not.toContain("synthetic-inline-credential");
  expect(JSON.stringify(response)).not.toContain("synthetic-cold-token-canary");
  expect(buildSchema).not.toHaveBeenCalled();
});

it("round-trips wildcard plugin SecretRefs through an unrelated form save", async () => {
  const secretRef = {
    source: "store" as const,
    provider: "default",
    id: `TEST_${randomUUID().replaceAll("-", "").toUpperCase()}`,
  };
  const plaintext = randomUUID();
  const config = webhookRoutes(
    {
      publish: { sessionKey: "agent:main", secret: secretRef },
      deploy: { sessionKey: "agent:main", secret: secretRef },
      plain: { sessionKey: "agent:main", secret: plaintext },
    },
    true,
  );
  config.gateway = { port: 19_001 };
  const { manifestRegistry } = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "webhooks",
        origin: "bundled",
        configContracts: {
          secretInputs: {
            paths: [{ path: "routes.*.secret", expected: "string", ownerKind: "route" }],
          },
        },
        configSchema: objectSchema(
          {
            routes: { type: "object", additionalProperties: { $ref: "#/$defs/route" } },
          },
          {
            secretRef: objectSchema({
              source: { type: "string" },
              provider: { type: "string" },
              id: { type: "string" },
            }),
            secretInput: {
              anyOf: [{ type: "string" }, { $ref: "#/$defs/secretRef" }],
            },
            route: objectSchema({ secret: { $ref: "#/$defs/secretInput" } }),
          },
        ),
      },
    ],
  });
  mocks.config = config;
  setGatewayPluginMetadataSnapshot(createPluginMetadataSnapshotFixture(manifestRegistry));
  const uiHints = loadGatewayConfigRedactionHints();
  const secretPath = "plugins.entries.webhooks.config.routes.*.secret";
  expect(uiHints[secretPath]?.sensitive).toBe(true);

  mocks.snapshot.mockResolvedValue(makeSnapshot(config));
  const response = await readResponse({});
  const redactedSecret = { ...secretRef, id: REDACTED_SENTINEL };
  const redacted = response.config as OpenClawConfig;
  expect(redacted.plugins?.entries?.webhooks?.config).toMatchObject({
    routes: {
      publish: { secret: redactedSecret },
      deploy: { secret: redactedSecret },
      plain: { secret: REDACTED_SENTINEL },
    },
  });
  expect(response.raw).toContain(REDACTED_SENTINEL);
  expect(JSON.stringify(response)).not.toContain(plaintext);
  expect(JSON.stringify(response)).not.toContain(secretRef.id);

  const formValue = structuredClone(redacted);
  formValue.gateway = { ...formValue.gateway, port: 19_002 };
  expect(restoreRedactedValues(formValue, config, uiHints)).toEqual({
    ok: true,
    result: { ...config, gateway: { port: 19_002 } },
  });
});

it("redacts every projection, including disabled channel owners", async () => {
  const config: OpenClawConfig = {
    plugins: {
      entries: { core: { enabled: true }, plus: { enabled: false } },
    },
    channels: {
      proofchat: {
        core: "synthetic-core",
        plus: "synthetic-plus",
        visibleToken: "public-setting",
        endpoint: "https://synthetic-user:synthetic-password@example.test",
      },
    },
  };
  const { manifestRegistry } = createPluginMetadataSnapshotFixture({
    plugins: ["core", "plus"].map((id) => ({
      id,
      origin: "config",
      channels: ["proofchat"],
      channelConfigs: {
        proofchat: {
          schema: objectSchema({ [id]: { type: "string" } }),
          uiHints: {
            [id]: { sensitive: true },
            visibleToken: { sensitive: false },
            endpoint: { sensitive: false, tags: ["url-secret"] },
          },
        },
      },
    })),
  });
  mocks.snapshot.mockResolvedValue(makeSnapshot(config));
  mocks.config = config;
  setGatewayPluginMetadataSnapshot(createPluginMetadataSnapshotFixture(manifestRegistry));
  const response = await readResponse({});
  const output = JSON.stringify(response);
  expect(output).not.toContain("synthetic-core");
  expect(output).not.toContain("synthetic-plus");
  expect(output).not.toContain("synthetic-password");
  const redacted = REDACTED_SENTINEL;
  const proofchat = {
    core: redacted,
    plus: redacted,
    visibleToken: "public-setting",
    endpoint: redacted,
  };
  const projected = { channels: { proofchat } };
  expect(response).toMatchObject({
    config: projected,
    sourceConfig: projected,
    runtimeConfig: projected,
    parsed: projected,
    resolved: projected,
  });
  expect(response.raw).toContain("public-setting");
});

it("serves identical bytes without filesystem work on an active-watcher cache hit", async () => {
  const first = await readWatched();
  const stat = vi.spyOn(fs.promises, "stat");
  mocks.snapshot.mockClear();

  const hit = await readWatched();

  expect(hit).toBe(first);
  expect(stat).not.toHaveBeenCalled();
  expect(mocks.snapshot).not.toHaveBeenCalled();

  invalidateConfigGetResponseCache();
  const fresh = await readWatched();
  expect(hit).toEqual(fresh);
  await expect(readResponse({ getHotReloadStatus: disabledWatcher })).resolves.toEqual(fresh);
  expect(mocks.snapshot).toHaveBeenCalledTimes(2);
});

it("shares one projection across concurrent active-watcher callers", async () => {
  const responses = await Promise.all(Array.from({ length: 8 }, () => readWatched()));

  expect(mocks.snapshot).toHaveBeenCalledOnce();
  expect(responses.every((response) => response === responses[0])).toBe(true);
});

it("reports a failed reload only for the matching saved revision and clears it on retry", async () => {
  await readWatched();
  invalidateConfigGetResponseCache(revisionProjector, "abc123");
  expect((await readWatched()).applyFailed).toBe(true);
  invalidateConfigGetResponseCache(revisionProjector, "older");
  expect((await readWatched()).applyFailed).toBeUndefined();
  invalidateConfigGetResponseCache(revisionProjector, "abc123");
  invalidateConfigGetResponseCache(revisionProjector);
  expect((await readWatched()).applyFailed).toBeUndefined();
});

it.each(["read failure", "metadata generation"])("rebuilds after %s", async (reason) => {
  if (reason === "read failure") {
    mocks.snapshot.mockRejectedValueOnce(new Error("transient read failure"));
    await expect(readWatched()).rejects.toThrow("transient read failure");
  } else {
    await readWatched();
    mocks.pluginRegistryVersion = 2;
  }
  await expect(readWatched()).resolves.toMatchObject({
    appliedConfigHash: "resolved-token:applied-1",
  });
  expect(mocks.snapshot).toHaveBeenCalledTimes(2);
});

it("refreshes the real config read cache after a terminal include-target refusal", async () => {
  await withTestDir({ prefix: "config-get-target-" }, async (dir) => {
    const configPath = path.join(dir, "openclaw.json");
    const original = path.join(dir, "original.json");
    const replacement = path.join(dir, "replacement.json");
    const includePath = path.join(dir, "include.json");
    const before = JSON.stringify({ port: 19001 });
    await fs.promises.writeFile(configPath, "{}");
    await fs.promises.writeFile(original, before);
    await fs.promises.writeFile(replacement, before);
    await fs.promises.symlink(original, includePath);
    mocks.snapshot.mockImplementation(async () => {
      const raw = await fs.promises.readFile(includePath, "utf8");
      return {
        ...makeSnapshot({ gateway: JSON.parse(raw) }),
        hash: await fs.promises.realpath(includePath),
      };
    });
    const cached = await readWatched();
    await fs.promises.unlink(includePath);
    await fs.promises.symlink(replacement, includePath);
    const respond = vi.fn();
    try {
      await resolveExpectedRootBoundIncludeFile({
        configPath,
        includePath,
        allowedRoots: [],
        expectedAbsolutePath: original,
      });
      throw new Error("Expected target conflict");
    } catch (error) {
      if (!(error instanceof ConfigMutationConflictError)) {
        throw error;
      }
      respondConfigMutationConflict(respond, error);
    }
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      false,
      undefined,
      expect.objectContaining({ retryable: false }),
    );
    expect(await fs.promises.readFile(replacement, "utf8")).toBe(before);
    const fresh = await readWatched();
    expect(fresh.hash).not.toBe(cached.hash);
    expect(fresh.hash).toBe(`raw-token:${replacement}`);
    expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    await writeRootBoundJsonFile({
      env: {},
      databaseAccess: "none",
      configPath,
      includePath,
      allowedRoots: [],
      expectedTargetPath: replacement,
      expectedRaw: before,
      value: { port: 19002 },
      includeGraph: { hashes: {}, targets: {} },
      skipBackup: true,
      skipOutputLogs: true,
      assertIncludeGraphForWrite: async () => undefined,
      assertConfigPathForWrite: () => undefined,
      assertOwnerForRollback: () => undefined,
    });
    expect(JSON.parse(await fs.promises.readFile(replacement, "utf8"))).toEqual({ port: 19002 });
    expect(await fs.promises.readFile(original, "utf8")).toBe(before);
  });
});

it.each(
  (["root", "include-owned"] as const).flatMap((writer) =>
    [false, true].map((mixed) => ({ writer, mixed })),
  ),
)(
  "refreshes cached config after a disappeared include refuses the $writer writer (mixed: $mixed)",
  async ({ writer, mixed }) => {
    await withTestDir({ prefix: "config-get-disappeared-" }, async (dir) => {
      const configPath = path.join(dir, "openclaw.json");
      const includePath = path.join(dir, "gateway.json");
      const loggingPath = path.join(dir, "logging.json");
      const loggingRaw = JSON.stringify({ level: mixed ? "debug" : "info" });
      const rootRaw = JSON.stringify({
        logging: { $include: "./logging.json" },
        gateway: { $include: "./gateway.json" },
      });
      await fs.promises.writeFile(configPath, rootRaw);
      await fs.promises.writeFile(loggingPath, JSON.stringify({ level: "info" }));
      await fs.promises.writeFile(includePath, JSON.stringify({ mode: "local", port: 19001 }));
      const io = createConfigIO({
        env: { OPENCLAW_CONFIG_PATH: configPath, OPENCLAW_TEST_FAST: "1" },
        observe: false,
        pluginValidation: "skip",
        logger: { warn: () => {}, error: () => {} },
      });
      mocks.snapshot.mockImplementation(() => io.readConfigFileSnapshot());
      expect(await readWatched()).toMatchObject({ valid: true });
      const { snapshot, writeOptions } = await io.readConfigFileSnapshotForWrite();
      const alterIncludes = async () => {
        await fs.promises.unlink(includePath);
        if (mixed) {
          await fs.promises.writeFile(loggingPath, loggingRaw);
        }
      };
      if (writer === "include-owned") {
        await alterIncludes();
      }
      const nextConfig =
        writer === "root"
          ? { ...snapshot.sourceConfig, tools: { profile: "minimal" as const } }
          : mixed
            ? { ...snapshot.sourceConfig, logging: { level: "warn" as const } }
            : { ...snapshot.sourceConfig, gateway: { mode: "local" as const, port: 19002 } };
      const write =
        writer === "root"
          ? io.writeConfigFile(nextConfig, {
              ...writeOptions,
              baseSnapshot: snapshot,
              preCommitRuntimePreflight: alterIncludes,
            })
          : replaceConfigFile({ io, snapshot, writeOptions, baseHash: snapshot.hash, nextConfig });
      const respond = vi.fn();
      try {
        await write;
        throw new Error("Expected disappeared include conflict");
      } catch (error) {
        if (!(error instanceof ConfigMutationConflictError)) {
          throw error;
        }
        respondConfigMutationConflict(respond, error);
      }
      expect(respond).toHaveBeenCalledExactlyOnceWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          retryable: false,
          details: { code: "CONFIG_MUTATION_CONFLICT", mutationAccepted: false },
          message: expect.stringContaining(
            "reload config and review the fresh configuration before saving again",
          ),
        }),
      );
      expect(await fs.promises.readFile(configPath, "utf8")).toBe(rootRaw);
      expect(await fs.promises.readFile(loggingPath, "utf8")).toBe(loggingRaw);
      await expect(fs.promises.stat(includePath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readWatched()).toMatchObject({ valid: false });
      expect(mocks.snapshot).toHaveBeenCalledTimes(2);
    });
  },
);
