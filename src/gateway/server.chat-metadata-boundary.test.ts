import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { waitForGatewayStartup } from "../../test/helpers/gateway-startup.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { clearRuntimeConfigSnapshot, getRuntimeConfig } from "../config/config.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { writeGatewayConfig as writeConfig } from "./test-helpers.config-runtime.js";
import {
  connectOk,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
  startServerWithClient,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

type ConnectedGateway = Awaited<ReturnType<typeof startServerWithClient>>;

let gateway: ConnectedGateway;
let minimalGatewayEnv: ReturnType<typeof captureEnv> | undefined;
const firstPublication = createDeferred();

beforeAll(async () => {
  minimalGatewayEnv = captureEnv(["OPENCLAW_TEST_MINIMAL_GATEWAY"]);
  setTestEnvValue("OPENCLAW_TEST_MINIMAL_GATEWAY", "0");
  await writeGatewayConfig(boundaryConfig());
  const startup = await import("./server-startup-model-runtime.js");
  const publish = startup.publishConfiguredModelRuntimeSnapshots;
  vi.spyOn(startup, "publishConfiguredModelRuntimeSnapshots").mockImplementationOnce(
    async (params) => {
      await firstPublication.promise;
      return publish(params);
    },
  );
  gateway = await startServerWithClient(undefined, { sidecarStartup: "defer" });
  await connectOk(gateway.ws);
}, 60_000);

afterAll(async () => {
  firstPublication.resolve();
  if (gateway) {
    gateway.ws.close();
    await gateway.server.close();
    gateway.envSnapshot.restore();
  }
  minimalGatewayEnv?.restore();
});

const boundaryConfig = (missingOwner = false) =>
  ({
    agents: {
      ownership: "explicit",
      defaults: {
        systemAgent: { agentId: "main" },
        model: { primary: "openai/gpt-boundary" },
        models: { "openai/gpt-boundary": {}, "openai/alternate": {} },
      },
      entries: { main: {}, healthy: {}, ...(missingOwner ? { missing: {} } : {}) },
    },
    models: {
      providers: {
        openai: {
          baseUrl: "https://openai.example.com/v1",
          models: [
            { id: "gpt-boundary", name: "GPT Boundary" },
            { id: "alternate", name: "Alternate" },
          ],
        },
      },
    },
  }) as const;
const metadata = (agentId = "main") => rpcReq(gateway.ws, "chat.metadata", { agentId });
const unavailable = (message: string) => ({
  ok: false,
  error: { code: "UNAVAILABLE", message: expect.stringContaining(message) },
});

async function expectModels(
  method = "chat.metadata",
  params: Record<string, unknown> = { agentId: "main" },
) {
  const result = await rpcReq(gateway.ws, method, params);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(result.payload).toMatchObject({
    models: expect.arrayContaining([
      expect.objectContaining({ id: "gpt-boundary", provider: "openai" }),
    ]),
  });
}

async function expectComposerView() {
  const sessionKey = "agent:main:composer";
  const compact = await rpcReq(gateway.ws, "chat.metadata", { sessionKey, mode: "composer" });
  expect(compact).toMatchObject({
    ok: true,
    payload: {
      currentModel: { id: "gpt-boundary", provider: "openai" },
      recording: { supported: false },
    },
  });
  expect(compact.payload).not.toHaveProperty("models");
  expect(compact.payload).not.toHaveProperty("accountSelection");
  expect(compact.payload).not.toHaveProperty("commands");
  const full = await rpcReq(gateway.ws, "models.list", { sessionKey, view: "configured" });
  expect(full.payload).toMatchObject({
    models: expect.arrayContaining([expect.objectContaining({ id: "alternate" })]),
  });
  expect(JSON.stringify(compact.payload)).not.toContain("alternate");
  expect(JSON.stringify(compact.payload).length).toBeLessThan(JSON.stringify(full.payload).length);
}

async function writeGatewayConfig(config: Record<string, unknown>, resetRuntime = false) {
  await writeConfig(config);
  if (resetRuntime) {
    clearRuntimeConfigSnapshot();
  }
}

test("metadata RPCs recover from retryable startup and preserve owner isolation and publication failures", async () => {
  const readMetadata = (method: "chat.metadata" | "models.list") => {
    const response = onceMessage(
      gateway.ws,
      (frame) => frame.type === "res" && frame.id === method,
    );
    gateway.ws.send(
      JSON.stringify({ type: "req", id: method, method, params: { agentId: "main" } }),
    );
    return response;
  };
  try {
    expect((await fetch(`http://127.0.0.1:${gateway.port}/readyz`)).status).toBe(503);
    for (const method of ["chat.metadata", "models.list"] as const) {
      expect(await readMetadata(method)).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          retryable: true,
          message: expect.stringContaining("starting"),
          details: { reason: "startup-sidecars", method },
        },
      });
    }
  } finally {
    firstPublication.resolve();
    await gateway.server.startupSettled;
    await waitForGatewayStartup(gateway.port);
  }
  for (const method of ["chat.metadata", "models.list"] as const) {
    expect(await readMetadata(method)).toMatchObject({
      ok: true,
      payload: {
        models: expect.arrayContaining([expect.objectContaining({ id: "gpt-boundary" })]),
      },
    });
  }
  await expectComposerView();
  const publicationEvents = await import("../agents/prepared-model-runtime.publication-events.js");
  await writeGatewayConfig(boundaryConfig(true), true);
  publicationEvents.notifyPreparedModelRuntimePublication({ phase: "published" });
  for (const method of ["chat.metadata", "models.list"] as const) {
    await expectModels(method);
  }

  await writeGatewayConfig(boundaryConfig(), true);
  await expectModels();

  const { refreshPreparedModelRuntimeSnapshots } =
    await import("../agents/prepared-model-runtime.js");
  await refreshPreparedModelRuntimeSnapshots(getRuntimeConfig(), { gatewayLifecycle: true });
  await expect(metadata()).resolves.toMatchObject({ ok: true });

  const modelsListResult = await import("./server-methods/models-list-result.js");
  const prepareModelsListResult = modelsListResult.prepareModelsListResult;
  const projectionSpy = vi
    .spyOn(modelsListResult, "prepareModelsListResult")
    .mockImplementation(async (params) => {
      if (params.agentId === "main") {
        throw new Error("configured model catalog unavailable");
      }
      return prepareModelsListResult(params);
    });

  publicationEvents.notifyPreparedModelRuntimePublication({ phase: "invalidated" });
  publicationEvents.notifyPreparedModelRuntimePublication({ phase: "published" });
  expect(await metadata()).toMatchObject(unavailable("configured model catalog unavailable"));
  await expect(metadata("healthy")).resolves.toMatchObject({ ok: true });

  projectionSpy.mockRestore();
  await expect(metadata()).resolves.toMatchObject({ ok: true });

  const {
    createAgentDatabaseInspectionRefusal,
    preparePendingAgentDatabase,
    recordAgentDatabaseAdmissions,
  } = await import("../state/agent-database-admission.js");
  const { resolveOpenClawAgentSqlitePath } = await import("../state/openclaw-agent-db.paths.js");
  const env = { ...process.env };
  const refusal = createAgentDatabaseInspectionRefusal({
    agentId: "main",
    paths: [resolveOpenClawAgentSqlitePath({ agentId: "main", env })],
    pending: true,
    reason: "Synthetic deferred startup admission",
  });
  const releasePublication = createDeferred();
  let latePublication: Promise<void> | undefined;
  recordAgentDatabaseAdmissions([refusal], { env, source: "startup" });
  try {
    await preparePendingAgentDatabase(refusal, { env, assertCurrent() {} }, async () => {
      await refreshPreparedModelRuntimeSnapshots(getRuntimeConfig(), {
        agentIds: new Set(["main"]),
        catalogMode: "static",
        allowGatewaySubagentBinding: true,
      });
      latePublication = releasePublication.promise.then(() => {
        publicationEvents.notifyPreparedModelRuntimePublication({
          phase: "catalog-published",
          modelFactsChanged: false,
          refreshStatusChanged: true,
        });
      });
    });
    await expect(metadata()).resolves.toMatchObject({ ok: true });
    releasePublication.resolve();
    await latePublication;
    for (const [method, params] of [
      ["chat.metadata", { agentId: "main" }],
      ["models.list", { agentId: "main", view: "configured", preparedOnly: true }],
    ] as const) {
      await expectModels(method, params);
    }
  } finally {
    releasePublication.resolve();
    await latePublication;
    recordAgentDatabaseAdmissions([], { env, source: "startup" });
  }

  publicationEvents.notifyPreparedModelRuntimePublication({ phase: "invalidated" });
  publicationEvents.notifyPreparedModelRuntimePublication({
    phase: "failed",
    error: new Error("prepared model owner publication failed"),
  });
  for (const agentId of ["main", "healthy"]) {
    expect(await metadata(agentId)).toMatchObject(
      unavailable("prepared model owner publication failed"),
    );
  }
});
