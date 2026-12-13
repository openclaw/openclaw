import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import { writeFixtureJson } from "../cli/cli-fixtures.test-support.js";
import { stateOwnerEnv } from "../cli/cli-process-fixture.test-support.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { enforceSqliteSessionHistoryDiskBudget } from "../config/sessions/session-history-eviction.js";
import { resolveMaintenanceConfig } from "../config/sessions/store-maintenance-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayClient } from "../gateway/client.js";
import { startGatewayServer } from "../gateway/server.js";
import { GATEWAY_TEST_ENV_KEYS } from "../gateway/test-helpers.env.js";
import { acquireGatewayLock, type GatewayLockHandle } from "../infra/gateway-lock.js";
import { resetGatewayRestartStateForInProcessRestart } from "../infra/restart.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { captureEnv } from "../test-utils/env.js";
import { acquireTestPortBlock, type TestPortClaim } from "../test-utils/port-claims.js";
import { prepareUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
import { sessionsCommand } from "./sessions.js";
import { createCapturingTestRuntime } from "./test-runtime-config-helpers.js";

// Every models.list the running Gateway actually dispatches lands here, so the
// proof reports the wire-visible provider ids rather than a stubbed client.
const served = vi.hoisted(() => ({ providers: [] as string[] }));

vi.mock("../gateway/server-methods/models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/server-methods/models.js")>();
  const list = actual.modelsHandlers["models.list"];
  if (!list) {
    throw new Error("models.list handler is missing from the Gateway server methods");
  }
  return {
    ...actual,
    modelsHandlers: {
      ...actual.modelsHandlers,
      "models.list": (async (context: Parameters<typeof list>[0]) => {
        const provider = (context.params as { provider?: unknown } | undefined)?.provider;
        served.providers.push(typeof provider === "string" ? provider : "<none>");
        return await list(context);
      }) as typeof list,
    },
  };
});

const roots = useAutoCleanupTempDirTracker(afterAll);
const token = "synthetic-sessions-catalog-token";
const model = "gpt-5.3-codex";
const modelProvider = "openai";
const modelRef = `${modelProvider}/${model}`;
const cfg: OpenClawConfig = {
  agents: {
    ownership: "explicit",
    entries: { copilot: {}, reviewer: {} },
    defaults: {
      model: { primary: modelRef },
      models: { [modelRef]: { agentRuntime: { id: "openclaw" } } },
      systemAgent: { agentId: "reviewer" },
    },
  },
};
// The Gateway serves the on-disk fixture, so both readers share one runtime config shape.
const runtimeCfg: OpenClawConfig = {
  ...cfg,
  models: {
    providers: {
      [modelProvider]: {
        baseUrl: "https://api.example.test/v1",
        apiKey: "test-key",
        models: [
          {
            id: model,
            name: model,
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            maxTokens: 8192,
          },
        ],
      },
    },
  },
};
type SessionRow = {
  agentId: string;
  model: string;
  modelProvider: string;
  acpRuntime: boolean;
  contextTokens: number | null;
};

describe("sessions catalog reads against a running Gateway", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let claim: TestPortClaim;
  let lock: GatewayLockHandle | null;
  let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
  let releaseProfiles: (() => void) | undefined;
  let client: GatewayClient | undefined;
  const restoreEnv = captureEnv([
    ...GATEWAY_TEST_ENV_KEYS,
    "OPENCLAW_HOME",
    "OPENCLAW_PATH_BOOTSTRAPPED",
  ]);

  beforeAll(async () => {
    // Canonical paths: the Gateway keys resident state by the identity path the CLI resolves.
    root = await fs.realpath(roots.make("openclaw-sessions-acp-catalog-"));
    claim = await acquireTestPortBlock({ offsets: [0] });
    env = stateOwnerEnv(root, { OPENCLAW_GATEWAY_TOKEN: token });
    await fs.mkdir(env.OPENCLAW_STATE_DIR!, { recursive: true });
    await writeFixtureJson(env.OPENCLAW_CONFIG_PATH!, {
      gateway: {
        mode: "local",
        port: claim.port,
        auth: { mode: "token", token },
        reload: { mode: "hybrid" },
      },
      ...runtimeCfg,
    });
    // Plain assignment: suite-wide stubs would be reset before each test while this Gateway runs.
    Object.assign(process.env, {
      HOME: env.HOME,
      USERPROFILE: env.USERPROFILE,
      OPENCLAW_HOME: env.OPENCLAW_HOME,
      OPENCLAW_STATE_DIR: env.OPENCLAW_STATE_DIR,
      OPENCLAW_CONFIG_PATH: env.OPENCLAW_CONFIG_PATH,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
      // The sessions CLI resolves Gateway credentials from the environment, like the real binary.
      OPENCLAW_GATEWAY_TOKEN: token,
    });
    lock = await acquireGatewayLock({ port: claim.port, allowInTests: true, timeoutMs: 0 });
    expect(lock).not.toBeNull();
    server = await startGatewayServer(claim.port, {
      auth: { mode: "token", token },
      controlUiEnabled: false,
      gatewayStateOwner: lock!,
    });
    await server.startupSettled;
    releaseProfiles = (await prepareUserProfileCatalogForTest()).release;
    client = new GatewayClient({
      url: `ws://127.0.0.1:${claim.port}`,
      token,
      clientName: "gateway-client",
      clientVersion: "1.0.0",
      platform: "test",
      mode: "backend",
      deviceIdentity: null,
      scopes: ["operator.admin"],
      hostDeps: {
        loadDeviceAuthToken: () => null,
        storeDeviceAuthToken: () => {},
        clearDeviceAuthToken: () => {},
      },
      onHelloOk: () => {},
      onConnectError: () => {},
      onClose: () => {},
    });
    client.start();
    // ACP rows carry their metadata in the agent store; ordinary rows carry only a session entry.
    const acpOwner = {
      agentId: "copilot",
      sessionKey: "agent:copilot:acp:current-session",
      storePath: path.join(root, "state", "agents", "copilot", "agent", "openclaw-agent.sqlite"),
    };
    const ordinaryOwner = {
      agentId: "reviewer",
      sessionKey: "agent:reviewer:main",
      storePath: path.join(root, "state", "agents", "reviewer", "agent", "openclaw-agent.sqlite"),
    };
    replaceSessionEntrySync(acpOwner, { sessionId: "copilot-session", updatedAt: Date.now() });
    replaceSessionEntrySync(ordinaryOwner, {
      sessionId: "reviewer-session",
      model,
      modelProvider,
      updatedAt: Date.now() - 60_000,
    });
    await upsertAcpSessionMeta({
      ...acpOwner,
      cfg,
      mutate: () => ({
        backend: "copilot",
        agent: "copilot",
        runtimeSessionName: "copilot-runtime-session",
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      }),
    });
    setRuntimeConfigSnapshot(runtimeCfg);
  }, 120_000);

  beforeEach(() => {
    served.providers.length = 0;
  });

  afterAll(async () => {
    const maintenance = resolveMaintenanceConfig();
    await Promise.all(
      ["copilot", "reviewer"].map((agentId) =>
        enforceSqliteSessionHistoryDiskBudget({
          agentId,
          storePath: path.join(root, "state", "agents", agentId, "agent", "openclaw-agent.sqlite"),
          mode: maintenance.mode,
          maintenance,
        }),
      ),
    );
    await client?.stopAndWait();
    clearRuntimeConfigSnapshot();
    releaseProfiles?.();
    await server?.close();
    resetGatewayRestartStateForInProcessRestart();
    await closeOpenClawStateDatabaseAsync();
    await lock?.release();
    await claim?.release();
    restoreEnv.restore();
  });

  it("proves the running Gateway rejects the synthetic ACP provider", async () => {
    await expect(client!.request("models.list", { provider: "acpx", view: "all" })).rejects.toThrow(
      /Unknown model catalog provider/,
    );
    // A registered provider still resolves, so the rejection above is specific to the synthetic id.
    await expect(
      client!.request("models.list", { provider: modelProvider, view: "all" }),
    ).resolves.toBeDefined();
  });

  it("shows ACP and ordinary sessions without requesting the synthetic catalog", async () => {
    const { runtime, logs, errors } = createCapturingTestRuntime();
    // A superseded catalog read is a Gateway race, not this fix's subject; the synthetic
    // provider used to earn an "Unknown model catalog provider" rejection instead.
    const unknownProviderWarnings = () =>
      errors.filter((line) => line.includes("Unknown model catalog provider"));
    await sessionsCommand({ json: true, allAgents: true }, runtime);
    const rows = (JSON.parse(logs.join("\n")) as { sessions: SessionRow[] }).sessions;
    expect(rows.find((row) => row.agentId === "copilot")).toMatchObject({
      model: "copilot-acp",
      modelProvider: "acpx",
      acpRuntime: true,
      contextTokens: null,
    });
    expect(rows.find((row) => row.agentId === "reviewer")).toMatchObject({
      model,
      modelProvider,
      acpRuntime: false,
    });
    expect(unknownProviderWarnings()).toEqual([]);
    // The only catalog read the Gateway served belongs to the ordinary provider.
    expect(served.providers).toEqual([modelProvider]);
  });
});
