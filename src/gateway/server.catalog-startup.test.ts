import { afterEach, expect, it, onTestFailed, onTestFinished, vi } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  getActiveRemoteModelCatalog,
  getRemoteModelCatalogProviderOverlay,
} from "../model-catalog/remote-overlay.js";
import { setRemoteModelCatalogOverlaySourcesForTest } from "../model-catalog/remote-overlay.test-support.js";
import { getFreePort } from "../test-utils/ports.js";
import { gatewayKernelLogs } from "./server-kernel.js";
import { startGatewayServerCore } from "./server-start.js";
import * as bootstrap from "./server-startup-bootstrap.js";
import { createStartupTestState } from "./server-startup.test-support.js";
import { startGatewayServer } from "./server.js";

it.each([false, true])("captures catalog before bootstrap (absent=%s)", async (absent) => {
  const modelRef = "anthropic/startup-model";
  const catalog = (model = "startup-model", input = 1, output = 2) =>
    JSON.stringify({
      schemaVersion: 1,
      generatedAt: 200,
      sourceCommit: "fixture",
      providers: { anthropic: { models: [{ id: model }] } },
      pricing: { [modelRef]: { input, output } },
    });
  const stored = {
    id: 1,
    bundle_json: catalog(),
    generated_at: 200,
    min_version: null,
    source_url: "https://catalog.openclaw.ai/models/v2/catalog.json",
    etag: null,
    last_modified: null,
    checked_at: 200,
  };
  const read = vi.fn(() => (absent ? undefined : stored));
  setRemoteModelCatalogOverlaySourcesForTest({
    bundledGeneratedAt: () => 100,
    readStoredCatalog: read,
  });
  const [pending, enteredBootstrap] = [createDeferred(), createDeferred()];
  const stopped = new Error("fixture stops bootstrap");
  const prepare = vi
    .spyOn(bootstrap, "prepareGatewayServerBootstrap")
    .mockImplementationOnce(async () => {
      enteredBootstrap.resolve();
      await pending.promise;
      throw stopped;
    });
  const startup = startGatewayServerCore(0).catch((error: unknown) => error);
  try {
    await enteredBootstrap.promise;
    read.mockReturnValue({ ...stored, bundle_json: catalog("downloaded-model", 3, 4) });
    expect(getRemoteModelCatalogProviderOverlay({}, "anthropic")).toEqual(
      absent ? undefined : { models: [{ id: "startup-model" }] },
    );
    const pricing = { [modelRef]: { cost: { input: 1, output: 2 }, explicit: false } };
    expect(getActiveRemoteModelCatalog({})?.pricing).toEqual(absent ? undefined : pricing);
  } finally {
    pending.resolve();
    const outcome = await startup;
    prepare.mockRestore();
    setRemoteModelCatalogOverlaySourcesForTest();
    expect(outcome).toBe(stopped);
  }
});

type StartupPhase = { phase: string; elapsedMs: number };

function createStartupPhaseTrace(intervalMs = 15_000) {
  const startedAt = performance.now();
  const phases: StartupPhase[] = [];
  let pending: { phase: string; since: number } | undefined;
  let failed: { phase: string; forMs: number } | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;
  const stopTicker = () => {
    if (ticker) {
      clearInterval(ticker);
    }
    ticker = undefined;
  };
  const current = () =>
    pending
      ? { phase: pending.phase, forMs: Math.round(performance.now() - pending.since) }
      : undefined;
  return {
    phase(phase: string) {
      stopTicker();
      const since = performance.now();
      pending = { phase, since };
      phases.push({ phase, elapsedMs: Math.round(since - startedAt) });
      console.warn(
        `[catalog-startup] awaiting phase "${phase}" at +${Math.round(since - startedAt)}ms`,
      );
      ticker = setInterval(() => {
        console.warn(
          `[catalog-startup] still awaiting phase "${phase}" after ${Math.round(performance.now() - since)}ms`,
        );
      }, intervalMs);
      ticker.unref();
    },
    markFailed() {
      failed ??= current();
    },
    reportFailedPhase() {
      stopTicker();
      const failure = failed ?? current();
      console.error("Provider settings startup phases", {
        phases,
        elapsedMs: Math.round(performance.now() - startedAt),
        failedPhase: failure?.phase ?? null,
        failedAfterMs: failure?.forMs ?? null,
      });
    },
    stop: stopTicker,
  };
}

const startupFixture = createFixtureLifetime();

afterEach(() => startupFixture.cleanup());

it(
  "starts with provider settings without model rows when a channel is auto-enabled",
  ({ signal }) =>
    startupFixture.run(async () => {
      const trace = createStartupPhaseTrace();
      signal.addEventListener("abort", () => trace.markFailed(), { once: true });
      onTestFailed(() => trace.reportFailedPhase());
      onTestFinished(() => trace.stop());
      const token = "provider-overlay-startup-token";
      trace.phase("create-isolated-state");
      await using state = await createStartupTestState("provider-overlay-startup", {
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_SKIP_PROVIDERS: process.env.OPENCLAW_SKIP_PROVIDERS,
        VITEST: process.env.VITEST,
      });
      let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
      async function closeGateway() {
        trace.phase("gateway-close");
        try {
          await server?.close({ reason: "provider overlay startup test complete" });
        } catch (error) {
          trace.markFailed();
          throw error;
        } finally {
          trace.phase("state-cleanup");
        }
      }
      try {
        trace.phase("reserve-port");
        const port = await getFreePort();
        trace.phase("write-config");
        await state.writeConfig({
          agents: { entries: { main: {} } },
          models: { providers: { openai: { apiKey: "synthetic-provider-key" }, codex: {} } },
          channels: { telegram: { botToken: "123456:synthetic-test-token" } },
          gateway: { auth: { mode: "token", token } },
        });
        state.applyEnv();
        const ready = createDeferred();
        const info = gatewayKernelLogs.log.info.bind(gatewayKernelLogs.log);
        using readyLog = vi.spyOn(gatewayKernelLogs.log, "info");
        readyLog.mockImplementation((message, meta) => {
          info(message, meta);
          if (message === "gateway ready") {
            ready.resolve();
          }
        });
        trace.phase("gateway-startup");
        server = await startGatewayServer(port, {
          bind: "loopback",
          auth: { mode: "token", token },
          controlUiEnabled: false,
        });
        trace.phase("startup-settled");
        await server.startupSettled;
        expect(getRuntimeConfigSnapshot()?.channels?.telegram).toMatchObject({ enabled: true });
        trace.phase("gateway-ready-log");
        await withinTest(ready.promise, signal);
        trace.phase("readyz-probe");
        const readiness = await fetch(`http://127.0.0.1:${port}/readyz`);
        expect(readiness.status).toBe(200);
        await expect(readiness.json()).resolves.toMatchObject({ ready: true });
      } catch (error) {
        trace.markFailed();
        throw error;
      } finally {
        await closeGateway();
      }
    }),
  90_000,
);
