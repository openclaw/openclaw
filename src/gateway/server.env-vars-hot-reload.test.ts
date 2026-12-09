// Exercise env.vars hot-reload end to end through the real Gateway config RPC and live agent turns.
import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import type { HelloOk } from "../../packages/gateway-protocol/src/index.js";
import { withTestTimeout } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { resetGatewayRestartStateForInProcessRestart } from "../infra/restart.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { getFreePort } from "../test-utils/ports.js";
import { GatewayClient } from "./client.js";
import { startGatewayServer } from "./server.js";

const TOKEN = "env-vars-hot-reload-synthetic-token";
const API_KEY_ENV = "OPENCLAW_E2E_ENV_HOT_RELOAD_API_KEY";
const AUX_ENV = "OPENCLAW_E2E_ENV_HOT_RELOAD_AUX";
const PROVIDER_ID = "synthetic-env-reload";
const MODEL_ID = "synthetic-model";
const SESSION_KEY = "agent:main:env-vars-hot-reload-e2e";

type ConfigPatchAck = {
  hash: string;
  restart?: unknown;
  sentinel: { payload: { stats: { requiresRestart: boolean } } };
};

let state: OpenClawTestState | undefined;
let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
let client: GatewayClient | undefined;
let providerServer: http.Server | undefined;
const restartSignal = vi.fn();

afterEach(async () => {
  await runQaGatewayFixture(
    async () => resetGatewayRestartStateForInProcessRestart(),
    async () => {
      await client?.stopAndWait();
      client = undefined;
    },
    async () => {
      await server?.close({ reason: "env-vars hot-reload test cleanup" });
      server = undefined;
    },
    async () => {
      if (providerServer) {
        await new Promise<void>((resolve) => {
          providerServer!.close(() => resolve());
        });
        providerServer = undefined;
      }
    },
    () => resetGatewayRestartStateForInProcessRestart(),
    () => process.off("SIGUSR1", restartSignal),
    () => state?.cleanup(),
    () => resetLogger(),
    () => clearPluginMetadataLifecycleCaches(),
  );
});

it("hot-applies env.vars add, update, and removal via config.patch and updates live provider requests without restarting", async () => {
  const seenAuthHeaders: Array<string | undefined> = [];
  providerServer = http.createServer((req, res) => {
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      seenAuthHeaders.push(req.headers.authorization);
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        const auth = req.headers.authorization;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { stream?: boolean };
        if (!auth || !auth.startsWith("Bearer sk-hot-")) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
          return;
        }
        if (body.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-env-hot-reload",
              object: "chat.completion.chunk",
              created: 1_700_000_000,
              model: MODEL_ID,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: `ok:${auth}` },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-env-hot-reload",
              object: "chat.completion.chunk",
              created: 1_700_000_000,
              model: MODEL_ID,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-env-hot-reload",
            object: "chat.completion",
            created: 1_700_000_000,
            model: MODEL_ID,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: `ok:${auth}` },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    providerServer!.once("error", reject);
    providerServer!.listen(0, "127.0.0.1", resolve);
  });
  const providerAddress = providerServer.address();
  if (!providerAddress || typeof providerAddress === "string") {
    throw new Error("expected synthetic provider server address");
  }

  state = await createOpenClawTestState({
    label: "env-vars-hot-reload",
    env: {
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      [API_KEY_ENV]: undefined,
      [AUX_ENV]: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
  });
  setLoggerOverride({ level: "silent", consoleLevel: "silent" });
  process.on("SIGUSR1", restartSignal);

  const baseConfig = {
    gateway: {
      mode: "local" as const,
      bind: "loopback" as const,
      reload: { mode: "hybrid" as const },
    },
    agents: {
      defaults: {
        workspace: state.workspaceDir,
        model: { primary: `${PROVIDER_ID}/${MODEL_ID}` },
      },
      entries: { main: {} },
    },
    models: {
      providers: {
        [PROVIDER_ID]: {
          baseUrl: `http://127.0.0.1:${providerAddress.port}/v1`,
          api: "openai-completions" as const,
          apiKey: { source: "env" as const, provider: "default", id: API_KEY_ENV },
          models: [{ id: MODEL_ID, name: MODEL_ID, reasoning: false, input: ["text" as const] }],
        },
      },
    },
    plugins: {
      slots: { memory: "none" },
    },
  };
  await state.writeConfig(baseConfig);

  const port = await getFreePort();
  const hotReloadRecovery = vi.fn(() => ({ status: "emitted" as const }));
  server = await startGatewayServer(port, {
    auth: { mode: "token", token: TOKEN },
    controlUiEnabled: false,
    hotReloadRecovery,
  });

  const connected = createDeferredCore<HelloOk>();
  const hellos: HelloOk[] = [];
  const connectionClosed = vi.fn();
  client = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token: TOKEN,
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
    onHelloOk: (hello) => {
      hellos.push(hello);
      connected.resolve(hello);
    },
    onConnectError: (error) => connected.reject(error),
    onClose: connectionClosed,
  });
  client.start();
  await withTestTimeout(connected.promise, 10_000, "Gateway connect timeout");
  await server.startupSettled;

  const gateway = client;
  const patchConfig = async (patch: Record<string, unknown>) => {
    const current = await gateway.request<{ hash: string }>("config.get", {});
    return await gateway.request<ConfigPatchAck>("config.patch", {
      raw: JSON.stringify(patch),
      baseHash: current.hash,
    });
  };
  const runTurn = async (message: string, runId: string) => {
    expect(
      await gateway.request("chat.send", {
        sessionKey: SESSION_KEY,
        message,
        idempotencyKey: runId,
      }),
    ).toMatchObject({ runId, status: "started" });
    return await gateway.request<{ status: string }>("agent.wait", { runId });
  };

  expect(process.env[API_KEY_ENV]).toBeUndefined();
  expect(process.env[AUX_ENV]).toBeUndefined();

  // 1. Add a new env.vars block with a provider key and auxiliary env var.
  const addAck = await patchConfig({
    env: {
      vars: {
        [API_KEY_ENV]: "sk-hot-v1",
        [AUX_ENV]: "aux-v1",
      },
    },
  });
  expect(addAck.sentinel.payload.stats.requiresRestart).toBe(false);
  expect(addAck.restart).toBeUndefined();
  expect(process.env[API_KEY_ENV]).toBe("sk-hot-v1");
  expect(process.env[AUX_ENV]).toBe("aux-v1");

  // Run a real turn: the newly hot-reloaded env.vars key must authenticate against the provider.
  expect(await runTurn("hello v1", "env-hot-reload-turn-v1")).toMatchObject({ status: "ok" });
  expect(seenAuthHeaders).toEqual(["Bearer sk-hot-v1"]);

  // 2. Rotate the key in place via env.vars without restarting.
  const rotateAck = await patchConfig({
    env: {
      vars: {
        [API_KEY_ENV]: "sk-hot-v2",
      },
    },
  });
  expect(rotateAck.sentinel.payload.stats.requiresRestart).toBe(false);
  expect(rotateAck.restart).toBeUndefined();
  expect(process.env[API_KEY_ENV]).toBe("sk-hot-v2");
  expect(process.env[AUX_ENV]).toBe("aux-v1");

  // Run another real turn: the rotated key must reach the upstream provider immediately.
  expect(await runTurn("hello v2", "env-hot-reload-turn-v2")).toMatchObject({ status: "ok" });
  expect(seenAuthHeaders).toEqual(["Bearer sk-hot-v1", "Bearer sk-hot-v2"]);

  // 3. Remove an env.vars key via JSON merge-patch null without restarting.
  const removeAck = await patchConfig({
    env: {
      vars: {
        [AUX_ENV]: null,
      },
    },
  });
  expect(removeAck.sentinel.payload.stats.requiresRestart).toBe(false);
  expect(removeAck.restart).toBeUndefined();
  expect(process.env[API_KEY_ENV]).toBe("sk-hot-v2");
  expect(process.env[AUX_ENV]).toBeUndefined();

  // 4. Direct on-disk config file edit of env.vars also hot-applies via the watcher.
  await state.writeConfig({
    ...baseConfig,
    env: {
      vars: {
        [API_KEY_ENV]: "sk-hot-v3",
      },
    },
  });
  await expect.poll(() => process.env[API_KEY_ENV], { timeout: 10_000 }).toBe("sk-hot-v3");
  expect(await runTurn("hello v3", "env-hot-reload-turn-v3")).toMatchObject({ status: "ok" });
  expect(seenAuthHeaders).toEqual(["Bearer sk-hot-v1", "Bearer sk-hot-v2", "Bearer sk-hot-v3"]);

  // 5. Verify no restart signal, no recovery restart, and the WebSocket connection stayed live.
  expect(restartSignal).not.toHaveBeenCalled();
  expect(hotReloadRecovery).not.toHaveBeenCalled();
  expect(connectionClosed).not.toHaveBeenCalled();
  expect(hellos).toHaveLength(1);
});

it("still requires a Gateway restart for env.shellEnv and startup/selector env.vars keys", async () => {
  state = await createOpenClawTestState({
    label: "env-vars-restart-exceptions",
    env: {
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    },
  });
  setLoggerOverride({ level: "silent", consoleLevel: "silent" });
  process.on("SIGUSR1", restartSignal);

  await state.writeConfig({
    gateway: {
      mode: "local",
      bind: "loopback",
      // Mode "off" keeps restart-required patches from signaling the test process while
      // still exercising the real config.patch restart requirement calculation.
      reload: { mode: "off" },
    },
    agents: {
      defaults: { workspace: state.workspaceDir },
      entries: { main: {} },
    },
    plugins: {
      slots: { memory: "none" },
    },
  });

  const port = await getFreePort();
  server = await startGatewayServer(port, {
    auth: { mode: "token", token: TOKEN },
    controlUiEnabled: false,
  });

  const connected = createDeferredCore<HelloOk>();
  client = new GatewayClient({
    url: `ws://127.0.0.1:${port}`,
    token: TOKEN,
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
    onHelloOk: (hello) => connected.resolve(hello),
    onConnectError: (error) => connected.reject(error),
  });
  client.start();
  await withTestTimeout(connected.promise, 10_000, "Gateway connect timeout");
  await server.startupSettled;

  const gateway = client;
  for (const patch of [
    { env: { shellEnv: { enabled: true } } },
    { env: { vars: { OPENCLAW_SKIP_CANVAS_HOST: "0" } } },
    { env: { vars: { OPENCLAW_SKIP_CRON: "0" } } },
    { env: { vars: { OPENCLAW_SKIP_GMAIL_WATCHER: "0" } } },
    { env: { vars: { OPENCLAW_SKIP_CHANNELS: "0" } } },
    { env: { vars: { OPENCLAW_GATEWAY_PORT: "19999" } } },
    { env: { vars: { OPENCLAW_GATEWAY_TOKEN: "rotated-via-env" } } },
  ]) {
    const current = await gateway.request<{ hash: string }>("config.get", {});
    const ack = await gateway.request<ConfigPatchAck>("config.patch", {
      raw: JSON.stringify(patch),
      baseHash: current.hash,
    });
    expect(ack.sentinel.payload.stats.requiresRestart).toBe(true);
  }

  // Process-stable Gateway selectors are rejected outright during reload.
  const beforeSelector = await gateway.request<{ hash: string }>("config.get", {});
  await expect(
    gateway.request<ConfigPatchAck>("config.patch", {
      raw: JSON.stringify({ env: { vars: { OPENCLAW_STATE_DIR: "/tmp/other-state-dir" } } }),
      baseHash: beforeSelector.hash,
    }),
  ).rejects.toMatchObject({
    code: "UNAVAILABLE",
    message: expect.stringContaining("OPENCLAW_STATE_DIR"),
  });
});
