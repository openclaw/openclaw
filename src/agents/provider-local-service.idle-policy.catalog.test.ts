import { setTimeout as waitRealMs } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type {
  ModelDefinitionConfig,
  ModelProviderLocalServiceConfig,
} from "../config/types.models.js";
import type { Model } from "../llm/types.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { applyConfiguredProviderOverrides } from "./embedded-agent-runner/model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "./embedded-agent-runner/model.provider-runtime.test-support.js";
import {
  ensureModelProviderLocalService,
  getManagedProviderLocalServiceDiagnosticsForTest,
  prepareModelProviderLocalServiceHold,
} from "./provider-local-service.js";
import { withSpawnReadyHealthProbe } from "./provider-local-service.spawn-probe.test-support.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { hasManagedProviderLocalServices } from "./provider-runtime-lifecycle.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const PROVIDER_ID = "lmstudio";

type CatalogProvider = {
  baseUrl: string;
  models: ModelDefinitionConfig[];
  localService: ModelProviderLocalServiceConfig;
};

/** Publishes the provider with one global unload time for both power sources. */
function publish(provider: CatalogProvider) {
  setRuntimeConfigSnapshot({
    models: {
      localModels: { unloadAfterMs: { pluggedIn: MINUTE, onBattery: MINUTE } },
      providers: { [PROVIDER_ID]: provider },
    },
  });
}

/** The provider with its own idleStopMs set (undefined: none). */
function withIdleStopMs(provider: CatalogProvider, idleStopMs: number | undefined) {
  return { ...provider, localService: { ...provider.localService, idleStopMs } };
}

// The idle clock also follows real time, so the stop's own short waits still finish.
function useIdleClock() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true });
}

async function expectRunningAfter(pid: number, ms: number) {
  vi.advanceTimersByTime(ms);
  await waitRealMs(75);
  expect(isPidAlive(pid)).toBe(true);
}

async function expectStoppedAfter(pid: number, ms: number) {
  vi.advanceTimersByTime(ms);
  await expect.poll(() => isPidAlive(pid), { timeout: 5_000 }).toBe(false);
  await expect.poll(() => hasManagedProviderLocalServices(), { timeout: 5_000 }).toBe(false);
}

// A provider that names no endpoint of its own, e.g. a bundled one that only adds a local
// service: its model's endpoint comes from the catalog, so its config cannot show which server
// the model uses.
describe("provider local service unload timer for a model at a catalog endpoint", () => {
  const fixture = createProviderLocalServiceTestFixture();
  afterEach(async () => {
    await fixture.cleanup();
    vi.useRealTimers();
    clearRuntimeConfigSnapshot();
  });

  async function startCatalogServer(idleStopMs?: number) {
    const port = await fixture.claimPort();
    const endpoint = `http://127.0.0.1:${port}/v1`;
    const provider: CatalogProvider = {
      baseUrl: "",
      models: [],
      localService: {
        command: process.execPath,
        args: [
          "-e",
          `require("node:http").createServer((req,res)=>res.end("ok")).listen(${port},"127.0.0.1");`,
        ],
        readyTimeoutMs: 5_000,
        idleStopMs,
      },
    };
    const resolve = (from: CatalogProvider) =>
      applyConfiguredProviderOverrides({
        cfg: { models: { providers: { [PROVIDER_ID]: from } } },
        providerConfig: from,
        provider: PROVIDER_ID,
        modelId: "local",
        discoveredModel: {
          id: "local",
          name: "Local",
          provider: PROVIDER_ID,
          api: "openai-completions",
          baseUrl: endpoint,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 4_096,
          maxTokens: 256,
        },
        manifestAlias: { provider: PROVIDER_ID },
        runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
      });
    publish(provider);
    const model = resolve(provider);
    expect(model?.baseUrl).toBe(endpoint);
    const lease = await withSpawnReadyHealthProbe(() =>
      ensureModelProviderLocalService(model as Model),
    );
    const pid = getManagedProviderLocalServiceDiagnosticsForTest()[0]?.pid;
    if (!lease || !pid) {
      throw new Error("Expected a local service lease and pid");
    }
    return { endpoint, provider, resolve, lease, pid };
  }

  it.each([
    ["stays loaded when its provider saves Never", 0],
    ["unloads after the global time while its provider sets no time", undefined],
  ] as const)("%s", async (_name, saved) => {
    const { provider, lease, pid } = await startCatalogServer();
    useIdleClock();
    lease.release();
    publish(withIdleStopMs(provider, saved));
    // An edit reaches idle models once its publication settles.
    await Promise.resolve();
    if (saved === undefined) {
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
    } else {
      await expectRunningAfter(pid, 10 * MINUTE);
    }
  });

  // The provider's own time replaces the global one for all of its servers; a server it moved
  // away from keeps the time it had, and without one stays loaded.
  it.each([
    ["local", 0],
    [`${PROVIDER_ID}/local`, 0],
    ["local", undefined],
  ] as const)(
    "keeps the old server loaded when the model row %s moves the model away (own time: %s)",
    async (rowId, own) => {
      const { endpoint, provider, resolve, lease, pid } = await startCatalogServer(own);
      useIdleClock();
      lease.release();
      const row: ModelDefinitionConfig = {
        id: rowId,
        name: "Local",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 4_096,
        maxTokens: 256,
        baseUrl: `${endpoint}/other`,
      };
      const moved = withIdleStopMs({ ...provider, models: [row] }, SECOND);
      expect(resolve(moved)?.baseUrl).toBe(`${endpoint}/other`);
      publish(moved);
      await Promise.resolve();
      await expectRunningAfter(pid, 10 * MINUTE);
    },
  );

  /**
   * Starts the server with the provider's own time `began`, holds it for `replies` replies that
   * resolved their model then, saves `later`, and ends the first request and one resolved after
   * the edit while the replies hold the server.
   */
  async function holdWithLaterRequest(began: number, later: number, replies = 1) {
    const { provider, resolve, lease, pid } = await startCatalogServer(began);
    const endReplies = Array.from({ length: replies }, () =>
      prepareModelProviderLocalServiceHold(resolve(provider) as Model)?.(),
    );
    const edited = withIdleStopMs(provider, later);
    publish(edited);
    const request = await ensureModelProviderLocalService(resolve(edited) as Model);
    useIdleClock();
    lease.release();
    request?.release();
    return { provider, resolve, pid, endReplies };
  }

  // A request that ends while replies hold the server starts no unload time; the last reply to
  // end starts the time of the last such request.
  it.each([1, 2])(
    "unloads one minute after the last of %i Never replies ends when a one-minute request ended during them",
    async (replies) => {
      const { pid, endReplies } = await holdWithLaterRequest(0, MINUTE, replies);
      for (const endReply of endReplies) {
        await expectRunningAfter(pid, 10 * MINUTE);
        endReply?.();
      }
      await expectRunningAfter(pid, MINUTE - SECOND);
      await expectStoppedAfter(pid, SECOND);
    },
  );

  it("stays loaded after a one-minute reply ends when a Never request ended during it", async () => {
    const { pid, endReplies } = await holdWithLaterRequest(MINUTE, 0);
    endReplies[0]?.();
    await expectRunningAfter(pid, 10 * MINUTE);
  });

  it("keeps a Never reply's own time when no request ended during it", async () => {
    const { provider, resolve, lease, pid } = await startCatalogServer(MINUTE);
    useIdleClock();
    lease.release();
    const saved = withIdleStopMs(provider, 0);
    publish(saved);
    prepareModelProviderLocalServiceHold(resolve(saved) as Model)?.()?.();
    await expectRunningAfter(pid, 10 * MINUTE);
  });

  it("does not give an earlier request's minute to a later Never reply", async () => {
    const { provider, resolve, pid, endReplies } = await holdWithLaterRequest(0, MINUTE);
    endReplies[0]?.();
    // Back to Never: a request ends while no reply holds the server, then a reply with no request.
    publish(provider);
    const request = await ensureModelProviderLocalService(resolve(provider) as Model);
    request?.release();
    prepareModelProviderLocalServiceHold(resolve(provider) as Model)?.()?.();
    await expectRunningAfter(pid, 10 * MINUTE);
  });
});
