import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import * as codexPluginModule from "../../extensions/codex/index.js";
import type { ModelsListResult } from "../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import { getPublishedPreparedModelCatalogOwnerSnapshot } from "../../src/agents/prepared-model-catalog.js";
import { getRuntimeConfig } from "../../src/config/config.js";
import type { ModelProviderConfig } from "../../src/config/types.models.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { waitForCatalogPublication } from "../../src/gateway/server-methods/models-auth-catalog.test-support.js";
import { listModels } from "../../src/gateway/server-methods/models-list-result.openai-routes.test-support.js";
import {
  disconnectGatewayClient,
  startGatewayWithClient,
} from "../../src/gateway/test-helpers.e2e.js";
import { WITHOUT_OPENAI_ENV_AUTH } from "../../src/gateway/test-helpers.env.js";
import * as pluginModuleLoader from "../../src/plugins/plugin-module-loader-cache.js";
import { withEnvAsync } from "../../src/test-utils/env.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import { createDeferred, withinTest } from "../helpers/promise.js";

afterEach(() => vi.restoreAllMocks());
it("models.list selects a native user-home API-key catalog through the prepared Gateway owner", async (ctx) => {
  const requests: string[] = [];
  await withOpenClawTestState({ layout: "state-only", prefix: "native-catalog-" }, (state) =>
    withEnvAsync(
      {
        ...WITHOUT_OPENAI_ENV_AUTH,
        CODEX_HOME: `${state.home}/codex`,
        SYNTHETIC_ABSENT_KEY: undefined,
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_SKIP_GMAIL_WATCHER: "1",
        OPENCLAW_SKIP_CRON: "1",
        OPENCLAW_SKIP_CANVAS_HOST: "1",
        OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      },
      async () => {
        // macOS Unix sockets have a short path limit; keep them outside the state fixture.
        const socketDir = await mkdtemp(
          path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "oc-catalog-"),
        );
        const socketPath =
          process.platform === "win32"
            ? `\\\\.\\pipe\\${path.basename(socketDir)}`
            : path.join(socketDir, "s");
        const model = {
          id: "synthetic-opaque",
          model: "synthetic-opaque",
          displayName: "Synthetic name",
          description: "Synthetic model",
          inputModalities: ["text"],
          supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
          defaultReasoningEffort: "low",
          hidden: false,
          isDefault: true,
        };
        const httpServer = createServer();
        const server = new WebSocketServer({ server: httpServer });
        ctx.onTestFinished(async () => {
          for (const socket of server.clients) {
            socket.terminate();
          }
          await promisify(server.close.bind(server))();
          await new Promise<void>((resolve) => {
            httpServer.close(() => resolve());
          });
          await rm(socketDir, { recursive: true, force: true });
        });
        let account: Record<string, unknown> | null = { type: "apiKey" };
        let modelListRequested = createDeferred();
        server.on("connection", (socket) => {
          socket.on("message", (data) => {
            const request = JSON.parse(rawDataToString(data)) as {
              id?: number;
              method: string;
            };
            requests.push(request.method);
            if (request.method === "model/list") {
              modelListRequested.resolve();
            }
            if (request.id !== undefined) {
              const result =
                request.method === "initialize"
                  ? { userAgent: "openclaw/0.149.1 (test)" }
                  : request.method === "account/read"
                    ? { account, requiresOpenaiAuth: true }
                    : request.method === "model/list"
                      ? { data: [model], nextCursor: null }
                      : {};
              socket.send(JSON.stringify({ id: request.id, result }));
            }
          });
        });
        const listening = once(server, "listening", { signal: ctx.signal });
        httpServer.listen(socketPath);
        await listening;
        const token = "native-catalog-gateway-token";
        const pluginConfig = {
          appServer: {
            transport: "unix",
            url: `unix://${socketPath}`,
            homeScope: "user",
            approvalPolicy: "on-request",
            sandbox: "workspace-write",
          },
          computerUse: { enabled: false },
        };
        const config: OpenClawConfig = {
          gateway: { mode: "local", auth: { mode: "token", token } },
          agents: {
            defaults: {
              workspace: state.workspaceDir,
              model: "openai/synthetic-opaque",
              models: { "openai/synthetic-opaque": { agentRuntime: { id: "codex" } } },
            },
          },
          plugins: {
            allow: ["codex", "openai"],
            slots: { memory: "none" },
            entries: { codex: { enabled: true, config: pluginConfig } },
          },
        };
        const codexRoot = fileURLToPath(new URL("../../extensions/codex/", import.meta.url));
        const bundledModulePath = path.join(codexRoot, "index.ts");
        const actualModuleLoader = pluginModuleLoader.getCachedPluginModuleLoader;
        // Keep real bundled modules in the host graph; the Gateway still owns registration.
        vi.spyOn(pluginModuleLoader, "getCachedPluginModuleLoader").mockImplementation((params) => {
          const load = actualModuleLoader(params);
          return (target) => {
            const modulePath = target.startsWith("file:")
              ? fileURLToPath(target)
              : path.resolve(target);
            return modulePath === bundledModulePath ? codexPluginModule : load(target);
          };
        });
        await state.writeConfig(config);
        const gateway = await startGatewayWithClient({
          cfg: config,
          configPath: state.configPath,
          token,
          scopes: ["operator.admin"],
          beforeConnect: async (gatewayServer) => {
            await withinTest(gatewayServer.startupSettled, ctx.signal);
            await withinTest(
              import("../../src/gateway/server/ws-connection/message-handler.js"),
              ctx.signal,
            );
          },
          connectSignal: ctx.signal,
        });
        try {
          const registeredList = (refresh = false) =>
            gateway.client.request<ModelsListResult>(
              "models.list",
              {
                agentId: "main",
                view: "all",
                refresh,
                ...(refresh ? { provider: "openai" } : {}),
              },
              { timeoutMs: null, signal: ctx.signal },
            );
          // Cold catalog preparation and native discovery are host-dependent; wake on owner
          // publications instead of timing the first demanded read.
          const nativeCatalogSettled = (
            available: boolean,
            start?: () => Promise<ModelsListResult>,
          ) =>
            waitForCatalogPublication({
              signal: ctx.signal,
              start,
              read: () => registeredList(),
              ready: (result) =>
                !result.pendingProviders?.includes("openai") &&
                result.models.find((row) => row.id === model.id)?.available === available,
            });
          await nativeCatalogSettled(true);
          const owner = getPublishedPreparedModelCatalogOwnerSnapshot({
            agentId: "main",
            config: getRuntimeConfig(),
          });
          const harness = owner?.pluginRegistry?.agentHarnesses.find(
            (entry) => entry.harness.id === "codex",
          )?.harness;
          if (!owner || !harness?.loadModelCatalog || !harness.readModelCatalogReadiness) {
            throw new Error("Gateway did not publish the bundled native harness owner");
          }
          const scope = {
            config: owner.observationConfig,
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
          };
          const readiness = (cfg = scope.config) =>
            harness.readModelCatalogReadiness?.({
              ...scope,
              config: cfg,
              provider: "openai",
              modelId: model.id,
            });
          const waitForReadinessRevocation = async () => {
            while (readiness() !== undefined) {
              await delay(25, undefined, { signal: ctx.signal });
            }
          };
          const rows =
            owner.readFullModelCatalog?.()?.entries.filter((row) => row.id === model.id) ?? [];
          const configured = (
            cfg = owner.observationConfig,
            view: "configured" | "all" = "configured",
          ) =>
            listModels({
              ...scope,
              cfg,
              pluginRegistry: owner.pluginRegistry,
              catalog: rows,
              view,
              preparedOnly: true,
            });
          const result = await registeredList();
          const publicRow = result.models.find((row) => row.id === model.id);
          expect(publicRow).toMatchObject({
            name: "Synthetic name",
            available: true,
            reasoning: true,
          });
          expect(requests).toContain("account/read");
          expect(publicRow).not.toHaveProperty("nativeRuntime");

          account = null;
          for (const socket of server.clients) {
            socket.send(JSON.stringify({ method: "account/updated", params: { authMode: null } }));
          }
          await waitForReadinessRevocation();
          for (const [value, available] of [
            [{ type: "chatgpt", email: "synthetic@example.test", planType: "plus" }, true],
            [null, false],
            [{ type: "apiKey" }, true],
          ] as const) {
            account = value;
            modelListRequested = createDeferred();
            await nativeCatalogSettled(available, async () => {
              await registeredList(true);
              await withinTest(modelListRequested.promise, ctx.signal);
              return await registeredList();
            });
          }
          // Inline model routes and unresolved credentials each block native-account fallback.
          const hostRoutes: ModelProviderConfig[] = [
            { api: "openai-responses", baseUrl: "https://host.example.test/v1", models: [] },
            {
              baseUrl: "",
              models: [
                {
                  id: model.id,
                  name: "Synthetic name",
                  api: "openai-responses",
                  baseUrl: "https://host.example.test/v1",
                  reasoning: true,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  maxTokens: 100,
                },
              ],
            },
            {
              baseUrl: "",
              apiKey: { source: "env", provider: "default", id: "SYNTHETIC_ABSENT_KEY" },
              models: [],
            },
          ];
          for (const [routeIndex, openai] of hostRoutes.entries()) {
            const hostConfig = { ...owner.observationConfig, models: { providers: { openai } } };
            await harness.loadModelCatalog({ ...scope, config: hostConfig });
            expect(readiness(hostConfig)).toEqual({ accountType: "apiKey", authMode: "api_key" });
            // An explicit host route blocks native-account fallback. A valid unresolved
            // SecretRef keeps availability unknown; it is not a confirmed missing key.
            // The all view retains the supplied catalog row in either case.
            const hostRow = (await configured(hostConfig, "all")).models.find(
              (row) => row.provider === "openai" && row.id === model.id,
            );
            expect(hostRow, `host route ${routeIndex}`).toBeDefined();
            expect(hostRow?.available, `host route ${routeIndex}`).toBe(
              routeIndex === 2 ? undefined : false,
            );
          }
          expect(requests).not.toContain("account/login/start");
          for (const socket of server.clients) {
            socket.close();
          }
          await waitForReadinessRevocation();
        } finally {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close();
        }
      },
    ),
  );
}, 180_000);
