/**
 * Tests configured secret input resolution for gateway method parameters.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { coerceConfig, resolveConfigForRead } from "../config/io.read-helpers.js";
import { setConfigResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.js";
import { SqliteSchemaVersionError } from "../infra/sqlite-user-version.js";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
import { withMockedWindowsAclVerificationUnavailable } from "../test-utils/vitest-spies.js";
import {
  resolveCanonicalConfiguredSecretInputString,
  resolveCanonicalConfiguredSecretInputWithFallback,
  resolveCanonicalRequiredConfiguredSecretRefInputString,
} from "./resolve-configured-secret-input-string.js";

let fixtureRoot = "";

beforeAll(async () => {
  fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gateway-secret-input-"));
});

afterAll(async () => {
  await fs.rm(fixtureRoot, { recursive: true, force: true });
});

function createConfig(value: unknown): OpenClawConfig {
  return {
    gateway: {
      auth: {
        token: value,
      },
    },
    secrets: {
      providers: {
        default: { source: "env" },
      },
    },
  } as OpenClawConfig;
}

async function createWindowsAclUnavailableConfig() {
  const filePath = path.join(fixtureRoot, "gateway-token.txt");
  await fs.writeFile(filePath, "secret-token", { mode: 0o600 });
  return {
    filePath,
    config: {
      gateway: {
        auth: {
          token: { source: "file", provider: "filemain", id: "value" },
        },
      },
      secrets: {
        providers: {
          filemain: { source: "file", path: filePath, mode: "singleValue" },
        },
      },
    } as OpenClawConfig,
  };
}

describe("resolveCanonicalConfiguredSecretInputWithFallback", () => {
  it.each([
    [
      "returns plaintext config value when present",
      {
        value: "config-token",
        env: {},
        fallback: "env-token",
        expected: { value: "config-token", source: "config", secretRefConfigured: false },
      },
    ],
    [
      "ignores blank fallback values when no SecretRef is configured",
      {
        value: "",
        env: {},
        fallback: "   ",
        expected: { secretRefConfigured: false },
      },
    ],
    [
      "normalizes fallback values when no SecretRef is configured",
      {
        value: "",
        env: {},
        fallback: "  env-token  ",
        expected: { value: "env-token", source: "fallback", secretRefConfigured: false },
      },
    ],
    [
      "returns resolved SecretRef value with fallback metadata",
      {
        value: "${CUSTOM_GATEWAY_TOKEN}",
        env: { CUSTOM_GATEWAY_TOKEN: "resolved-token" },
        fallback: undefined,
        expected: { value: "resolved-token", source: "secretRef", secretRefConfigured: true },
      },
    ],
  ] as const)("%s", async (_name, { value, env, fallback, expected }) => {
    const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
      config: createConfig(value),
      env: { ...env } as NodeJS.ProcessEnv,
      value,
      path: "gateway.auth.token",
      readFallback: () => fallback,
    });

    expect(resolved).toEqual({ ...expected });
  });

  it.each([
    { source: "env", provider: "default", id: "MISSING_GATEWAY_TOKEN" },
    { source: "file", provider: "missingfile", id: "value" },
    { source: "exec", provider: "missingexec", id: "gateway/token" },
    { source: "store", provider: "missingstore", id: "MISSING_GATEWAY_TOKEN" },
  ] as const)(
    "never reads fallback credentials after an unresolved $source SecretRef",
    async (ref) => {
      const fallbackCredential = "fallback-secret-must-not-be-read-or-disclosed";
      const readFallback = vi.fn(() => fallbackCredential);
      const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
        config: createConfig(ref),
        env: {} as NodeJS.ProcessEnv,
        value: ref,
        path: "gateway.auth.token",
        readFallback,
      });

      expect(readFallback).not.toHaveBeenCalled();
      expect(resolved).toEqual({
        unresolvedRefReason: `gateway.auth.token SecretRef is unresolved (${ref.source}:${ref.provider}:${ref.id}).`,
        secretRefConfigured: true,
      });
      expect(resolved.unresolvedRefReason).not.toContain(fallbackCredential);
    },
  );

  it("keeps generic Windows ACL failures byte-compatible", async () => {
    await withMockedWindowsAclVerificationUnavailable(
      path.join(fixtureRoot, "missing-windows-system-root"),
      async () => {
        const { config } = await createWindowsAclUnavailableConfig();
        const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
          config,
          env: {} as NodeJS.ProcessEnv,
          value: config.gateway?.auth?.token,
          path: "gateway.auth.token",
        });

        expect(resolved.unresolvedRefReason).toBe(
          "gateway.auth.token SecretRef is unresolved (file:filemain:value).",
        );
      },
    );
  });

  it("adds only the sanitized Windows ACL diagnostic in detailed mode", async () => {
    await withMockedWindowsAclVerificationUnavailable(
      path.join(fixtureRoot, "missing-windows-system-root"),
      async () => {
        const { config, filePath } = await createWindowsAclUnavailableConfig();
        const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
          config,
          env: {} as NodeJS.ProcessEnv,
          value: config.gateway?.auth?.token,
          path: "gateway.auth.token",
          unresolvedReasonStyle: "detailed",
        });

        expect(resolved.unresolvedRefReason).toBe(
          "gateway.auth.token SecretRef is unresolved (file:filemain:value). Windows path security could not be verified. Restore Windows path security verification, or use an existing secret file whose owner and ACLs OpenClaw can verify.",
        );
        expect(resolved.unresolvedRefReason).not.toContain(filePath);
      },
    );
  });

  it("keeps unrelated detailed provider failures unchanged", async () => {
    const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
      config: createConfig("${MISSING_GATEWAY_TOKEN}"),
      env: {} as NodeJS.ProcessEnv,
      value: "${MISSING_GATEWAY_TOKEN}",
      path: "gateway.auth.token",
      unresolvedReasonStyle: "detailed",
    });

    expect(resolved.unresolvedRefReason).toBe(
      "gateway.auth.token SecretRef is unresolved (env:default:MISSING_GATEWAY_TOKEN).",
    );
  });
});

describe("resolveCanonicalRequiredConfiguredSecretRefInputString", () => {
  it("returns undefined when no SecretRef is configured", async () => {
    const value = await resolveCanonicalRequiredConfiguredSecretRefInputString({
      config: createConfig("plain-token"),
      env: {} as NodeJS.ProcessEnv,
      value: "plain-token",
      path: "gateway.auth.token",
    });

    expect(value).toBeUndefined();
  });

  it("returns resolved SecretRef value when required", async () => {
    const value = await resolveCanonicalRequiredConfiguredSecretRefInputString({
      config: createConfig("${CUSTOM_GATEWAY_TOKEN}"),
      env: { CUSTOM_GATEWAY_TOKEN: "resolved-token" } as NodeJS.ProcessEnv,
      value: "${CUSTOM_GATEWAY_TOKEN}",
      path: "gateway.auth.token",
    });

    expect(value).toBe("resolved-token");
  });

  it("throws when SecretRef cannot be resolved", async () => {
    await expect(
      resolveCanonicalRequiredConfiguredSecretRefInputString({
        config: createConfig("${MISSING_GATEWAY_TOKEN}"),
        env: {} as NodeJS.ProcessEnv,
        value: "${MISSING_GATEWAY_TOKEN}",
        path: "gateway.auth.token",
      }),
    ).rejects.toThrow(/MISSING_GATEWAY_TOKEN/i);
  });
});

describe("resolveCanonicalConfiguredSecretInputString target identity", () => {
  it.each([
    { path: 'plugins.entries.fixture.config["simple"]', id: "SIMPLE_TOKEN" },
    { path: 'plugins.entries.fixture.config["constructor"]', id: "CONSTRUCTOR_TOKEN" },
    { path: 'plugins.entries.fixture.config["prototype"]', id: "PROTOTYPE_TOKEN" },
    { path: 'plugins.entries.fixture.config["0"]', id: "OBJECT_TOKEN" },
    { path: "plugins.entries.fixture.config.0", id: "OBJECT_TOKEN" },
    { path: "plugins.entries.fixture.config.list[0]", id: "ARRAY_TOKEN" },
    { path: "plugins.entries.fixture.config.list.0", id: "ARRAY_TOKEN" },
  ])("resolves the actual config target at $path", async ({ path: configPath, id }) => {
    const read = resolveConfigForRead(
      {
        plugins: {
          entries: {
            fixture: {
              config: {
                simple: "${SIMPLE_TOKEN}",
                constructor: "${CONSTRUCTOR_TOKEN}",
                prototype: "${PROTOTYPE_TOKEN}",
                "0": "${OBJECT_TOKEN}",
                list: ["${ARRAY_TOKEN}"],
              },
            },
          },
        },
      },
      {},
    );
    const config = coerceConfig(read.resolvedConfigRaw);
    setConfigResolutionFacts(config, read.resolutionFacts);

    const resolved = await resolveCanonicalConfiguredSecretInputString({
      config,
      env: {},
      value: `\${${id}}`,
      path: configPath,
    });

    expect(resolved.value).toBeUndefined();
    expect(resolved.unresolvedRefReason).toContain(`env:default:${id}`);
  });

  it.each([true, false])(
    "keeps a literal target separate from a neighboring reference (available: %s)",
    async (available) => {
      const read = resolveConfigForRead(
        {
          plugins: {
            entries: {
              "foo.config.bar": { config: { token: "${SOURCE_A}" } },
              foo: { config: { bar: { config: { token: "B_LITERAL" } } } },
            },
          },
        },
        {},
      );
      const config = coerceConfig(read.resolvedConfigRaw);
      setConfigResolutionFacts(config, read.resolutionFacts);
      const env = available ? { SOURCE_A: "A_REFERENCE" } : {};
      const reference = await resolveCanonicalConfiguredSecretInputString({
        config,
        env,
        value: "${SOURCE_A}",
        path: 'plugins.entries["foo.config.bar"].config.token',
      });
      const literal = await resolveCanonicalConfiguredSecretInputString({
        config,
        env,
        value: "B_LITERAL",
        path: "plugins.entries.foo.config.bar.config.token",
      });

      expect(literal).toEqual({ value: "B_LITERAL" });
      if (available) {
        expect(reference).toEqual({ value: "A_REFERENCE" });
      } else {
        expect(reference.value).toBeUndefined();
        expect(reference.unresolvedRefReason).toContain("env:default:SOURCE_A");
      }
    },
  );
});

describe("store refs in a state database written by a newer build", () => {
  const tempDirs = useStateDatabaseTempDirs();
  const ref = { source: "store", provider: "default", id: "GATEWAY_TOKEN" } as const;
  const config = { gateway: { auth: { token: ref } } } as OpenClawConfig;

  async function newerSchemaEnv(): Promise<NodeJS.ProcessEnv> {
    const stateDir = tempDirs.make("openclaw-gateway-secret-input-");
    await fs.mkdir(path.join(stateDir, "state"));
    using database = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
    database.exec(
      "CREATE TABLE schema_meta (meta_key TEXT PRIMARY KEY, app_version TEXT NOT NULL);" +
        "INSERT INTO schema_meta (meta_key, app_version) VALUES ('primary', '2099.1.1');" +
        "PRAGMA user_version = 999;",
    );
    return { OPENCLAW_STATE_DIR: stateDir };
  }

  it("explains the refusal on a detailed Gateway path without reading fallback credentials", async () => {
    const env = await newerSchemaEnv();
    const readFallback = vi.fn(() => "fallback-secret-must-not-be-read");
    const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
      config,
      env,
      value: ref,
      path: "gateway.auth.token",
      unresolvedReasonStyle: "detailed",
      readFallback,
    });

    expect(readFallback).not.toHaveBeenCalled();
    expect(resolved).toEqual({
      unresolvedRefReason: expect.stringContaining("newer schema version 999"),
      secretRefConfigured: true,
    });
    expect(
      await resolveCanonicalConfiguredSecretInputString({
        config,
        env,
        value: ref,
        path: "gateway.auth.token",
        unresolvedReasonStyle: "detailed",
      }),
    ).toStrictEqual({
      unresolvedRefReason: expect.stringContaining("newer schema version 999"),
    });
  });

  it.each([
    { path: "gateway.auth.token", style: "generic" },
    { path: "plugins.entries.fixture.config.token", style: "detailed" },
  ] as const)(
    "keeps the $style reason for $path free of database details",
    async ({ path: configPath, style }) => {
      const resolved = await resolveCanonicalConfiguredSecretInputWithFallback({
        config,
        env: await newerSchemaEnv(),
        value: ref,
        path: configPath,
        unresolvedReasonStyle: style,
      });

      expect(resolved).toEqual({
        unresolvedRefReason: `${configPath} SecretRef is unresolved (store:default:GATEWAY_TOKEN).`,
        secretRefConfigured: true,
      });
    },
  );

  it("rejects a required Gateway ref with the refusal in detailed mode and keeps generic mode unchanged", async () => {
    const passwordConfig = { gateway: { auth: { password: ref } } } as OpenClawConfig;
    const env = await newerSchemaEnv();

    await expect(
      resolveCanonicalRequiredConfiguredSecretRefInputString({
        config: passwordConfig,
        env,
        value: ref,
        path: "gateway.auth.password",
        unresolvedReasonStyle: "detailed",
      }),
    ).rejects.toBeInstanceOf(SqliteSchemaVersionError);

    const genericError = await resolveCanonicalRequiredConfiguredSecretRefInputString({
      config: passwordConfig,
      env,
      value: ref,
      path: "gateway.auth.password",
    }).catch((caught: unknown) => caught);
    expect(genericError).toBeInstanceOf(Error);
    expect(genericError).not.toBeInstanceOf(SqliteSchemaVersionError);
    expect((genericError as Error).message).toBe(
      "gateway.auth.password SecretRef is unresolved (store:default:GATEWAY_TOKEN).",
    );
  });
});
