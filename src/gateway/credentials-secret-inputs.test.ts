import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  type DatabaseEngineSelection,
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { SqliteSchemaVersionError } from "../infra/sqlite-user-version.js";
import { providerResolutionError } from "../secrets/resolve-errors.js";
import { resolveGatewayCredentialsWithSecretInputs } from "./credentials-secret-inputs.js";
import { GatewaySecretRefUnavailableError } from "./credentials.js";

const mocks = vi.hoisted(() => ({
  resolveDatabaseEngineSelection: vi.fn(),
}));

vi.mock("../infra/database-engine/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/database-engine/config.js")>()),
  resolveDatabaseEngineSelection: mocks.resolveDatabaseEngineSelection,
}));

const storeMocks = vi.hoisted(() => ({
  sqliteToken: undefined as string | undefined,
  sqliteFailure: undefined as Error | undefined,
}));

vi.mock("../secrets/resolve-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../secrets/resolve-store.js")>()),
  resolveStoreRefs: async (params: { refs: Array<{ id: string }>; providerName: string }) => {
    if (storeMocks.sqliteFailure) {
      throw providerResolutionError({
        source: "store",
        provider: params.providerName,
        message: "Secret store database is unavailable.",
        cause: storeMocks.sqliteFailure,
      });
    }
    const token =
      getDatabaseEngineSelection()?.effectiveEngines.state === "postgres"
        ? "store-token"
        : storeMocks.sqliteToken;
    return new Map(token ? params.refs.map((ref) => [ref.id, token]) : []);
  },
}));

const postgresSelection: DatabaseEngineSelection = Object.freeze({
  effectiveEngines: Object.freeze(
    resolveDatabaseFamilyEngines({ database: { families: { state: { engine: "postgres" } } } }),
  ),
  postgres: { connection: "postgresql://127.0.0.1/openclaw", schemaPrefix: "openclaw" },
});

const config = {
  gateway: {
    mode: "local",
    auth: {
      mode: "token",
      token: { source: "store", provider: "default", id: "GATEWAY_AUTH_TOKEN" },
    },
  },
  database: { families: { state: { engine: "postgres" } } },
} as OpenClawConfig;

const sqliteConfig = { gateway: config.gateway } as OpenClawConfig;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function expectProviderUnavailableMessage(error: unknown, canary: string) {
  const message = formatErrorMessage(error);
  expect(message).toContain("gateway.auth.token");
  expect(message).toMatch(/secret provider/i);
  expect(message).not.toMatch(/--(?:token|password)|OPENCLAW_GATEWAY_/);
  expect(message).not.toContain(canary);
}

afterEach(() => {
  mocks.resolveDatabaseEngineSelection.mockReset();
  storeMocks.sqliteToken = undefined;
  storeMocks.sqliteFailure = undefined;
});

describe("resolveGatewayCredentialsWithSecretInputs store refs", () => {
  it("reads store refs from the configured engine when the process has none selected", async () => {
    mocks.resolveDatabaseEngineSelection.mockResolvedValue(postgresSelection);
    const env = { OPENCLAW_GATEWAY_TOKEN: "env-token" };

    await expect(resolveGatewayCredentialsWithSecretInputs({ config, env })).resolves.toEqual({
      token: "store-token",
      password: undefined,
    });
    expect(mocks.resolveDatabaseEngineSelection).toHaveBeenCalledWith(
      expect.objectContaining({ database: config.database }),
      env,
    );
    expect(getDatabaseEngineSelection()).toBeUndefined();
  });

  it("reads SQLite state directly when only another family uses PostgreSQL", async () => {
    mocks.resolveDatabaseEngineSelection.mockRejectedValue(new Error("DSN env ref unavailable"));
    storeMocks.sqliteToken = "sqlite-token";
    const mixed = {
      ...config,
      database: {
        postgres: { connection: { source: "env", provider: "default", id: "SERVICE_ONLY_DSN" } },
        families: { state: { engine: "sqlite" }, workboard: { engine: "postgres" } },
      },
    } as OpenClawConfig;

    await expect(
      resolveGatewayCredentialsWithSecretInputs({ config: mixed, env: {} }),
    ).resolves.toEqual({ token: "sqlite-token", password: undefined });
    expect(mocks.resolveDatabaseEngineSelection).not.toHaveBeenCalled();
  });

  it("keeps the selection a process already owns", async () => {
    await expect(
      withDatabaseEngineSelection(postgresSelection, () =>
        resolveGatewayCredentialsWithSecretInputs({ config, env: {} }),
      ),
    ).resolves.toEqual({ token: "store-token", password: undefined });
    expect(mocks.resolveDatabaseEngineSelection).not.toHaveBeenCalled();
  });

  it("reports the ref unavailable when the configured engine cannot be selected", async () => {
    const canary = "DSN file missing";
    mocks.resolveDatabaseEngineSelection.mockRejectedValue(new Error(canary));

    const error = await resolveGatewayCredentialsWithSecretInputs({ config, env: {} }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(GatewaySecretRefUnavailableError);
    expectProviderUnavailableMessage(error, canary);
  });

  it("reports a state database this build cannot open instead of an unavailable ref", async () => {
    const refusal = new SqliteSchemaVersionError("State database uses newer schema version 999.");
    storeMocks.sqliteFailure = refusal;

    await expect(
      resolveGatewayCredentialsWithSecretInputs({ config: sqliteConfig, env: {} }),
    ).rejects.toBe(refusal);
  });

  it("keeps a healthy sibling credential when another ref hits that database", async () => {
    storeMocks.sqliteFailure = new SqliteSchemaVersionError(
      "State database uses newer schema version 999.",
    );
    const remote = {
      gateway: {
        mode: "remote",
        remote: {
          url: "wss://gateway.example",
          token: { source: "store", provider: "default", id: "GATEWAY_REMOTE_TOKEN" },
          password: { source: "env", provider: "default", id: "GATEWAY_REMOTE_PASSWORD" },
        },
      },
    } as OpenClawConfig;

    await expect(
      resolveGatewayCredentialsWithSecretInputs({
        config: remote,
        env: { GATEWAY_REMOTE_PASSWORD: "remote-password" },
      }),
    ).resolves.toEqual({ token: undefined, password: "remote-password" });
  });

  it("reports SQLite provider failures without exposing details or suggesting credential replacement", async () => {
    const canary = "amber-cedar-compass-4731";
    storeMocks.sqliteFailure = new Error(`Unexpected token in secret row: ${canary}`);

    const error = await resolveGatewayCredentialsWithSecretInputs({
      config: sqliteConfig,
      env: {},
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewaySecretRefUnavailableError);
    expectProviderUnavailableMessage(error, canary);
  });
});

describe("resolveGatewayCredentialsWithSecretInputs provider errors", () => {
  it("points to the provider when it is not configured", async () => {
    const canary = "GATEWAY_PROVIDER_DETAIL_CANARY";
    const error = await resolveGatewayCredentialsWithSecretInputs({
      config: {
        gateway: {
          mode: "local",
          auth: { mode: "token", token: { source: "env", provider: "unconfigured", id: canary } },
        },
      },
      env: {},
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(GatewaySecretRefUnavailableError);
    expectProviderUnavailableMessage(error, canary);
  });

  it.each([
    { name: "missing", env: {}, names: true },
    { name: "empty", env: { GATEWAY_TOKEN_VARIABLE: "" }, names: true },
    {
      name: "missing and not allowed",
      env: {},
      allowlist: ["OTHER"],
      names: false,
      reason: "policy-denied",
    },
    {
      name: "set but not allowed",
      env: { GATEWAY_TOKEN_VARIABLE: "gateway-token-canary" },
      allowlist: ["OTHER"],
      names: false,
      reason: "policy-denied",
    },
    {
      name: "missing from an unconfigured provider",
      env: {},
      provider: "other",
      names: false,
      reason: "provider-unavailable",
    },
  ])(
    "names the variable only when setting it is enough ($name)",
    async ({ env, allowlist, provider = "default", names, reason }) => {
      const id = "GATEWAY_TOKEN_VARIABLE";
      const error = await resolveGatewayCredentialsWithSecretInputs({
        config: {
          ...(allowlist
            ? { secrets: { providers: { default: { source: "env", allowlist } } } }
            : {}),
          gateway: {
            mode: "local",
            auth: { mode: "token", token: { source: "env", provider, id } },
          },
        },
        env,
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(GatewaySecretRefUnavailableError);
      expect(error).toHaveProperty("missingEnvVar", names ? id : undefined);
      expect(error).toHaveProperty("reason", reason);
      const { message } = error as GatewaySecretRefUnavailableError;
      expect(message.includes("does not allow that secret")).toBe(reason === "policy-denied");
      expect(message).not.toMatch(/GATEWAY_TOKEN_VARIABLE|OTHER|canary/);
    },
  );

  it.skipIf(process.platform === "win32")(
    "distinguishes an exec provider failure from a missing key",
    async () => {
      const canary = "gateway/provider-detail-canary";
      const response = JSON.stringify({
        protocolVersion: 1,
        values: {},
        errors: {
          [canary]: { message: "Secret backend unavailable" },
          MISSING_KEY: { code: "NOT_FOUND" },
        },
      });
      const command = path.join(tempDirs.make("openclaw-gateway-credentials-"), "provider.sh");
      await writeFile(command, `#!/bin/sh\nprintf '%s' '${response}'\n`, { mode: 0o700 });

      const resolveToken = (id: string) =>
        resolveGatewayCredentialsWithSecretInputs({
          config: {
            secrets: { providers: { fixture: { source: "exec", command } } },
            gateway: {
              mode: "local",
              auth: { mode: "token", token: { source: "exec", provider: "fixture", id } },
            },
          },
          env: {},
        });

      const error = await resolveToken(canary).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GatewaySecretRefUnavailableError);
      expectProviderUnavailableMessage(error, canary);

      const missing = resolveToken("MISSING_KEY");
      await expect(missing).rejects.toBeInstanceOf(GatewaySecretRefUnavailableError);
      await expect(missing).rejects.toThrow("--token");
      await expect(missing).rejects.not.toThrow(/secret provider/i);
    },
  );
});
