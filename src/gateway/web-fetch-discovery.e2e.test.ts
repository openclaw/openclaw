import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as pluginLoader from "../plugins/loader.js";
import * as pluginGeneration from "../plugins/plugin-generation-artifact.js";
import * as pluginPreparation from "../plugins/plugin-generation-worker.js";
import * as pluginSourceReferences from "../plugins/plugin-source-references.js";
import { setTestEnvValue } from "../test-utils/env.js";
import {
  createGatewayConfigPath,
  nextGatewayId,
  removeGatewayTempHome,
  resetGatewayTestState,
  setupGatewayTempHome,
} from "./gateway.test-support.js";
import { startGatewayServer } from "./server.js";
import { acquireGatewayE2ePortBlock, startClaimedGateway } from "./test-helpers.listener.js";

const GATEWAY_E2E_TIMEOUT_MS = 90_000;

const legacyRegistration = `    api.registerWebFetchProvider({
      id: "legacy-fetch",
      label: "Legacy Fetch Fixture",
      hint: "",
      envVars: [],
      placeholder: "",
      signupUrl: "",
      credentialPath: "apiKey",
      getCredentialValue() { return "fixture-only"; },
      getConfiguredCredentialValue() { return "fixture-only"; },
      setCredentialValue() {},
      createTool() {
        return {
          description: "Fixture fallback without network or model calls",
          parameters: {},
          async execute({ url }) {
            return { url, text: "cold provider fallback succeeded", status: 200 };
          },
        };
      },
    });`;

async function startLoopbackTokenGateway(token: string) {
  const claim = await acquireGatewayE2ePortBlock();
  const server = await startClaimedGateway(claim, () =>
    startGatewayServer(claim.port, {
      bind: "loopback",
      auth: { mode: "token", token },
      controlUiEnabled: false,
      sidecarStartup: "defer",
    }),
  );
  return { port: claim.port, server };
}

async function runColdFetches(
  invoke: (pathname: string) => Promise<void>,
  pluginDir: string,
  signal: AbortSignal,
) {
  const preparing = createDeferred();
  const release = createDeferred();
  const prepareArtifact = pluginPreparation.preparePluginGenerationArtifact;
  const prepare = vi
    .spyOn(pluginPreparation, "preparePluginGenerationArtifact")
    .mockImplementation(async (params) => {
      if (params.rootDir === pluginDir) {
        preparing.resolve();
        await release.promise;
      }
      return prepareArtifact(params);
    });

  // Distinct URLs bypass response sharing. Hold the first preparation until
  // the second request enters the loader so a warm hit cannot pass as a join.
  const first = invoke("cold-first");
  const cold = [first];
  try {
    await withinTest(
      awaitGateBeforeSettlement(preparing.promise, first, "first fetch skipped preparation"),
      signal,
    );
    const joined = createDeferred();
    const load = pluginLoader.loadOpenClawPluginsAsync;
    vi.spyOn(pluginLoader, "loadOpenClawPluginsAsync").mockImplementation((...args) => {
      const [options] = args;
      const joining =
        options?.activate === false &&
        options.cache === true &&
        options.config?.plugins?.load?.paths?.includes(pluginDir) &&
        pluginLoader.isPluginRegistryLoadInFlight(options);
      const pending = load(...args);
      if (joining) {
        joined.resolve();
      }
      return pending;
    });
    cold.push(invoke("cold-second"));
    await withinTest(
      awaitGateBeforeSettlement(joined.promise, Promise.race(cold), "cold fetch did not join"),
      signal,
    );
  } finally {
    release.resolve();
    await Promise.allSettled(cold);
  }
  await Promise.all(cold);
  return prepare;
}

describe("gateway web fetch discovery", () => {
  let workspacePluginCleanup: Promise<void> | undefined;

  beforeEach(resetGatewayTestState);

  afterEach(async () => {
    try {
      // Vitest starts hooks on timeout without joining the body's async finally.
      await workspacePluginCleanup;
    } finally {
      workspacePluginCleanup = undefined;
      resetGatewayTestState();
    }
  });

  it(
    "keeps legacy web_fetch source capture off the Gateway thread",
    { timeout: GATEWAY_E2E_TIMEOUT_MS },
    ({ signal }) => exercise(signal),
  );

  it.runIf(Boolean(process.env.OPENCLAW_WEB_FETCH_DISCOVERY_BENCH))(
    "measures cold and warm web_fetch discovery over HTTP",
    { timeout: GATEWAY_E2E_TIMEOUT_MS },
    async ({ signal }) =>
      exercise(signal, await import("./web-fetch-discovery.bench.test-support.js")),
  );

  async function exercise(
    signal: AbortSignal,
    benchmark?: typeof import("./web-fetch-discovery.bench.test-support.js"),
  ) {
    const { envSnapshot, tempHome, workspaceDir } = await setupGatewayTempHome({
      prefix: "openclaw-gw-cold-web-fetch-",
    });
    const requests: string[] = [];
    const upstream = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(503, { "content-type": "text/plain" });
      response.end("fixture requires provider fallback");
    });
    let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
    const cleanupSettled = createDeferred();
    workspacePluginCleanup = cleanupSettled.promise;
    void workspacePluginCleanup.catch(() => {});
    try {
      const token = nextGatewayId("cold-web-fetch-token");
      setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", token);
      const pluginId = "legacy-fetch-fixture";
      const pluginDir = path.join(tempHome, pluginId);
      const pluginEntry = path.join(pluginDir, "index.cjs");
      const registeredPath = path.join(tempHome, "fetch-provider-registered.txt");
      await fs.mkdir(pluginDir, { recursive: true });
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: pluginId,
          // Legacy providers can register without a webFetchProviders contract.
          // No explicit startup activation or manifest provider hint is available.
          activation: { onStartup: false },
          configSchema: { type: "object", additionalProperties: false },
        }),
      );
      await fs.writeFile(
        pluginEntry,
        `module.exports = {
  id: ${JSON.stringify(pluginId)},
  register(api) {
    require("node:fs").appendFileSync(${JSON.stringify(registeredPath)}, "registered\\n");
${benchmark ? "" : legacyRegistration}
  },
};\n`,
      );
      await benchmark?.addSourceFanout(pluginDir, pluginEntry);
      const configPath = await createGatewayConfigPath(tempHome);
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { workspace: workspaceDir },
          entries: { main: { tools: { allow: ["web_fetch"] } } },
        },
        plugins: {
          allow: [pluginId],
          load: { paths: [pluginDir] },
          entries: { [pluginId]: { enabled: true } },
          slots: { memory: "none" },
        },
        tools: {
          web: {
            search: { enabled: false },
            fetch: {
              cacheTtlMinutes: 0,
              ssrfPolicy: { allowedHostnames: ["127.0.0.1"] },
            },
          },
        },
        gateway: { auth: { token } },
      };
      await fs.writeFile(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
      setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);

      const upstreamUrl = await listenLoopback(upstream);
      const started = await startLoopbackTokenGateway(token);
      server = started.server;
      await withinTest(server.startupSettled, signal);
      const registeredBefore = await fs.readFile(registeredPath, "utf8").catch(() => "");

      const invoke = async (pathname: string) => {
        const url = `${upstreamUrl}/${pathname}`;
        const response = await fetch(`http://127.0.0.1:${started.port}/tools/invoke`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            connection: "close",
          },
          body: JSON.stringify({
            tool: "web_fetch",
            args: { url },
            sessionKey: "main",
          }),
          signal,
        });
        const body = await response.json();
        if (benchmark) {
          // The reported stall had no provider. The local 503 must remain a tool error.
          expect(response.status, JSON.stringify(body)).toBe(500);
          expect(body).toMatchObject({ ok: false, error: { type: "tool_error" } });
          return;
        }
        expect(response.status, JSON.stringify(body)).toBe(200);
        expect(body).toMatchObject({
          ok: true,
          result: {
            details: {
              url,
              extractor: "legacy-fetch",
              text: expect.stringContaining("cold provider fallback succeeded"),
            },
          },
        });
      };
      if (benchmark) {
        await benchmark.measureDiscovery(invoke, pluginDir, started.port, signal);
        expect(requests.toSorted()).toEqual(["/cold-first", "/cold-second", "/warm-third"]);
        expect(await fs.readFile(registeredPath, "utf8")).toBe(`${registeredBefore}registered\n`);
        return;
      }
      // Observe the real loader without replacing its discovery or registration.
      const syncCapture = vi.spyOn(pluginGeneration, "capturePluginGenerationArtifactSteps");
      const sourceVisit = vi.spyOn(pluginSourceReferences, "visitPluginSourceReferences");
      const prepare = await runColdFetches(invoke, pluginDir, signal);
      const registeredAfter = await fs.readFile(registeredPath, "utf8").catch(() => "");
      const sourceVisits = sourceVisit.mock.calls.map(([source]) => source);
      const observation = JSON.stringify({
        registrationsBefore: registeredBefore.trim().split("\n").filter(Boolean).length,
        registrationsAfter: registeredAfter.trim().split("\n").filter(Boolean).length,
        sourceVisits,
        syncCaptures: syncCapture.mock.calls.map(([root]) => root),
        preparations: prepare.mock.calls.map(([params]) => params.rootDir),
      });
      expect(registeredAfter, observation).toBe(`${registeredBefore}registered\n`);
      expect(syncCapture, observation).not.toHaveBeenCalled();
      // Bun may inspect the prepared CJS entry once when binding it for execution.
      expect(sourceVisits, observation).toEqual(
        process.versions.bun && sourceVisits.length ? [pluginEntry] : [],
      );
      expect(prepare, observation).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ rootDir: pluginDir }));
      await invoke("warm-third");
      expect(await fs.readFile(registeredPath, "utf8")).toBe(registeredAfter);
      expect(syncCapture).not.toHaveBeenCalled();
      expect(sourceVisit).toHaveBeenCalledTimes(sourceVisits.length);
      expect(prepare).toHaveBeenCalledTimes(1);
    } finally {
      const cleanup = (async () => {
        try {
          vi.restoreAllMocks();
          await server?.close({ reason: "cold web fetch provider test complete" });
        } finally {
          try {
            if (upstream.listening) {
              await closeHttpServer(upstream);
            }
            await removeGatewayTempHome(tempHome);
          } finally {
            envSnapshot.restore();
          }
        }
      })();
      cleanupSettled.resolve(cleanup);
      await cleanup;
    }
  }
});
