import "../../src/test-utils/prepare-compiled-subprocesses.js";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../../src/agents/admitted-run-context.js";
import { createCodingToolsGatewayCaller } from "../../src/agents/agent-tools.caller.js";
import { executePreparedCliRun } from "../../src/agents/cli-runner/execute.js";
import { prepareCliRunContext } from "../../src/agents/cli-runner/prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "../../src/agents/cli-runner/prepare.test-support.js";
import { prepareConversationCapabilityProfile } from "../../src/agents/conversation-capability-profile.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../src/agents/prepared-model-runtime.test-support.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../src/agents/tools/gateway-caller-context.js";
import { setRuntimeConfigSnapshot } from "../../src/config/config.js";
import {
  upsertSessionEntryCore,
  patchSessionEntryCore,
} from "../../src/config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { captureGatewayAuthPolicy } from "../../src/gateway/auth-policy.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "../../src/gateway/mcp-http.js";
import {
  connectPreparedCliTurn,
  setMinimalCliPrepareDeps,
} from "../../src/gateway/mcp-http.test-support.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../../src/gateway/methods/registry.js";
import { resolveGatewayOperatorAccessAuthority } from "../../src/gateway/operator-access-policy.js";
import { invalidateOperatorRolePolicy } from "../../src/gateway/operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../../src/gateway/operator-run-authority.js";
import { createDirectChatContext } from "../../src/gateway/server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../../src/gateway/server-methods.js";
import { sessionMutationHandlers } from "../../src/gateway/server-methods/sessions-mutations.js";
import { toolsInvokeHandlers } from "../../src/gateway/server-methods/tools-invoke.js";
import { createOperatorClient } from "../../src/gateway/server-plugin-in-process-dispatch.test-support.js";
import { loadGatewayPlugins } from "../../src/gateway/server-plugins.js";
import { bindSessionRowProjection } from "../../src/gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../src/gateway/session-row-projection.js";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
  createTestPluginServiceScheduler,
} from "../../src/plugin-sdk/plugin-test-api.js";
import * as pluginStateWorker from "../../src/plugin-state/plugin-state-worker-client.js";
import { createPluginRuntimeCapabilityLease } from "../../src/plugins/capability-lease.js";
import { prepareCompiledSdkHost } from "../../src/plugins/compiled-sdk-host.test-support.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../src/plugins/hook-runner-global.js";
import { addTestHook } from "../../src/plugins/hooks.test-fixtures.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../src/plugins/legacy-sdk-resource-host.js";
import * as pluginLoader from "../../src/plugins/loader.js";
import { clearPluginLoaderCache } from "../../src/plugins/loader.test-fixtures.js";
import {
  disposePluginRegistryInstances,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../src/plugins/runtime.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../../src/plugins/runtime/gateway-request-scope.js";
import { buildPluginLoaderAliasMap } from "../../src/plugins/sdk-alias.js";
import { createPluginServiceSessionWork } from "../../src/plugins/service-session-work.js";
import type { PluginServiceSessionWorkContextV1 } from "../../src/plugins/service-session-work.types.js";
import { bindPluginToolCallbacks } from "../../src/plugins/tool-factory-runtime.js";
import { setPluginToolMeta } from "../../src/plugins/tool-metadata.js";
import type { PluginHookHandlerMap } from "../../src/plugins/types.js";
import { drainGlobalSingletonLifecycleState } from "../../src/shared/global-singleton.js";
import { setCanonicalUserProfileRole } from "../../src/state/user-profile-writes.js";
import { requestUrl } from "../../src/test-helpers/http.js";
import { mockPinnedHostnameResolution } from "../../src/test-helpers/ssrf.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import {
  claudeResearchCliSource,
  writeClaudeCliFixturePackage,
} from "../helpers/claude-cli-native-spawn-proof.js";
import { waitForDead, waitForPidFile } from "../helpers/process-wait.js";
import { awaitGateBeforeSettlement } from "../helpers/promise.js";

const compareJobIds = (left: string, right: string) => left.localeCompare(right);

afterEach(() => drainGlobalSingletonLifecycleState());

it.each(["policy", "router-refusal", "host-abort", "native-default"] as const)(
  "fences the real research tool-to-provider route: %s",
  async (scenario) => {
    const native = scenario === "native-default";
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      clearPluginLoaderCache();
      resetPluginRuntimeStateForTest();
      const loadSource = pluginLoader.loadOpenClawPluginsAsync;
      const sourceLoader = vi
        .spyOn(pluginLoader, "loadOpenClawPluginsAsync")
        .mockImplementation((options) =>
          loadSource({
            ...options,
            preferBuiltPluginArtifacts: false,
            pluginSdkResolution: native ? "dist" : "src",
          }),
        );
      const sessionKey = "agent:main:dashboard:research-route";
      const sessionId = "research-route-generation";
      const storePath = state.path("sessions.json");
      let cfg: OpenClawConfig = {
        agents: { defaults: { workspace: state.workspaceDir }, entries: { main: {} } },
        session: { store: storePath },
        plugins: {
          allow: ["deep-research", "google"],
          entries: {
            "deep-research": { enabled: true },
            google: {
              enabled: true,
              config: { research: { enabled: true, profileId: "google:fixture" } },
            },
          },
        },
      };
      const sourceUrl = "https://example.test/native-river";
      const sourceText = "The river restoration was completed in 2025.";
      const logPath = state.path("native-requests.jsonl");
      const blockPath = state.path("block-search");
      const pidPath = state.path("blocked-search.pid");
      let nativeSdkRoot: string | undefined;
      if (native) {
        const sdkDir = state.path("compiled-sdk");
        await fs.mkdir(sdkDir, { recursive: true });
        nativeSdkRoot = prepareCompiledSdkHost(
          [
            {
              ...runtimeProcessEntrypoints.serviceChildGroupAnchor,
              root: fileURLToPath(new URL("../../", import.meta.url)),
            },
          ],
          { mode: "link" },
        )(() => sdkDir);
        assert.ok(nativeSdkRoot, "Native CLI fixture requires prepared compiled SDK artifacts");
        state.envVars.OPENCLAW_DEV_SOURCE_ROOT = nativeSdkRoot;
        const fixture = await writeClaudeCliFixturePackage(
          state.path("native-cli"),
          claudeResearchCliSource({
            logPath,
            sourceUrl,
            sourceText,
            blockPath,
            pidPath,
            vetoQuery: "blocked native follow-up",
          }),
        );
        state.envVars.PATH = [path.dirname(fixture.command), process.env.PATH]
          .filter(Boolean)
          .join(path.delimiter);
        state.applyEnv();
        cfg = {
          ...cfg,
          agents: {
            defaults: {
              workspace: state.workspaceDir,
              model: "anthropic/claude-sonnet-4-6",
              models: { "anthropic/claude-sonnet-4-6": { agentRuntime: { id: "claude-cli" } } },
            },
            entries: { main: {} },
          },
          tools: {
            allow: ["deep_research", "web_search", "web_fetch"],
            web: { search: { cacheTtlMinutes: 0 }, fetch: { cacheTtlMinutes: 0 } },
          },
          plugins: {
            allow: ["deep-research", "anthropic", "google"],
            entries: {
              "deep-research": { enabled: true },
              anthropic: { enabled: true },
              google: {
                enabled: true,
                config: { webSearch: { apiKey: "synthetic-alternate-key" } },
              },
            },
          },
        };
      }
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const client = createOperatorClient({
        profileName: "research-owner",
        scopes: ["operator.write"],
      });
      if (native) {
        client.authPolicy = captureGatewayAuthPolicy(cfg, {
          role: "operator",
          authMethod: "token",
        });
      }
      assert.ok(client.authenticatedUserProfile);
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey, storePath },
        {
          sessionId,
          ...(native ? { lifecycleRevision: "native-route-lifecycle" } : {}),
          updatedAt: 1,
          createdActor: {
            type: "human",
            source: "profile",
            id: client.authenticatedUserProfile.profileId,
          },
        },
      );
      const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
      const context = bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig: () => cfg }),
        () => projection,
      );
      context.resolveGatewayContext = () => context;
      const source = new AbortController();
      const captured = await prepareGatewayOperatorRunAuthority({
        client,
        context,
        sourceAuthority: {
          signal: source.signal,
          assertCurrent: () => source.signal.throwIfAborted(),
        },
      });
      assert.ok(captured);
      const prepared = prepareSystemAgentRunAdmission(
        cfg,
        "research-route-run",
        "main",
        "research-route-test",
        undefined,
        captured.authority,
      );
      const admitted = await prepared.admit("embedded");
      bindGatewayContextResolver(admitted, () => context);
      const caller = createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: admitted,
        agentId: "main",
        sessionKey,
        approvalSignals: [source.signal],
      });
      assert.ok(caller);
      const sdkResources = new LegacyPluginSdkResourceHost();
      bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, sdkResources);
      const gatewayScheduler = createTestGatewayScheduler(
        createGatewaySchedulerClock(Date.now()).clock,
      );
      sdkResources.bindScheduler(gatewayScheduler);
      const scheduler = createTestPluginServiceScheduler(gatewayScheduler);
      const cliContexts: Awaited<ReturnType<typeof prepareCliRunContext>>[] = [];
      let nativeSettlement: Promise<unknown> | undefined;
      const dns = native ? mockPinnedHostnameResolution() : undefined;
      const external: string[] = [];
      const fetch = globalThis.fetch;
      let loaded: Awaited<ReturnType<typeof loadGatewayPlugins>> | undefined;
      let stopService: (() => Promise<void>) | undefined;
      let releaseAcceptedStart: (() => void) | undefined;
      let acceptedHandlerSettlement: Promise<void> | undefined;
      const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const target = requestUrl(url);
        if (native && new URL(target).hostname === "127.0.0.1") {
          return fetch(url, init);
        }
        external.push(target);
        if (native && target === sourceUrl) {
          return new Response(sourceText, { headers: { "content-type": "text/plain" } });
        }
        throw new Error("Unexpected research activation network request: " + target);
      });
      try {
        loaded = await loadGatewayPlugins({
          cfg,
          autoEnabledReasons: {},
          baseMethods: [],
          pluginIds: native
            ? ["deep-research", "google", "anthropic"]
            : ["deep-research", "google"],
          workspaceDir: state.workspaceDir,
          loadIntent: "startup",
          resolveGatewayContext: () => context,
          env: {
            ...process.env,
            OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(
              new URL("../../extensions", import.meta.url),
            ),
          },
        });
        const registry = loaded.pluginRegistry;
        if (native) {
          assert.ok(nativeSdkRoot);
          const anthropic = registry.plugins.find((plugin) => plugin.id === "anthropic");
          assert.ok(anthropic);
          const sdkEntry = buildPluginLoaderAliasMap(
            anthropic.source,
            undefined,
            undefined,
            "dist",
            nativeSdkRoot,
          )["openclaw/plugin-sdk/process-runtime"];
          assert.ok(sdkEntry);
          expect(await fs.realpath(sdkEntry)).toBe(
            await fs.realpath(path.join(nativeSdkRoot, "dist", "plugin-sdk", "process-runtime.js")),
          );
          const { resolvePackageRuntimeProcessEntrypointUrl } = await import(
            pathToFileURL(sdkEntry).href
          );
          const anchor = resolvePackageRuntimeProcessEntrypointUrl(
            "serviceChildGroupAnchor",
            nativeSdkRoot,
          );
          expect(anchor.protocol).toBe("file:");
          expect(path.extname(fileURLToPath(anchor))).toMatch(/^\.(?:mjs|js)$/);
          await fs.access(anchor);
        }
        setActivePluginRegistry(registry);
        const descriptor = registry.gatewayMethodDescriptors.find(
          (item) => item.name === "google.research.v1",
        );
        assert.ok(descriptor);
        const providerHandler = registry.gatewayHandlers["google.research.v1"];
        assert.ok(providerHandler);
        let denyAfterDescribe = false;
        const startEntered = Promise.withResolvers<AbortSignal | undefined>();
        const releaseReceipt = Promise.withResolvers<void>();
        const startSettled = Promise.withResolvers<void>();
        releaseAcceptedStart = releaseReceipt.resolve;
        const handler = vi.fn(async (options: Parameters<typeof providerHandler>[0]) => {
          const request = options.params.request;
          const action =
            request && typeof request === "object" && "action" in request
              ? request.action
              : undefined;
          if (action === "start" && scenario !== "policy") {
            acceptedHandlerSettlement = startSettled.promise;
            startEntered.resolve(options.signal);
            if (scenario === "host-abort") {
              await releaseReceipt.promise;
            }
            try {
              options.respond(true, {
                version: 1,
                ok: true,
                value: {
                  state: "completed",
                  handle: { interactionId: "accepted-route-fixture", profileId: "google:fixture" },
                  report: "A retained provider report.",
                  citations: [],
                },
              });
            } finally {
              startSettled.resolve();
            }
            return;
          }
          if (action === "describe" && denyAfterDescribe) {
            return providerHandler({
              ...options,
              respond: (...response) => {
                cfg = { ...cfg, tools: { deny: ["deep_research"] } };
                setRuntimeConfigSnapshot(cfg);
                options.respond(...response);
              },
            });
          }
          return providerHandler(options);
        });
        context.getGatewayMethodRegistry = () =>
          createGatewayMethodRegistry(
            [
              ...createCoreGatewayMethodDescriptors({
                ...toolsInvokeHandlers,
                ...sessionMutationHandlers,
              }),
              ...registry.gatewayMethodDescriptors.map((item) =>
                item === descriptor ? { ...item, handler } : item,
              ),
            ],
            registry,
          );
        const registration = registry.tools.find((entry) => entry.pluginId === "deep-research");
        const service = registry.services.find(
          (entry) => entry.pluginId === "deep-research",
        )?.service;
        assert.ok(registration && service?.apiVersion === 3);
        const serviceContext = {
          sessionWork: createPluginServiceSessionWork({
            pluginId: "deep-research",
            serviceId: "deep-research-jobs",
            registry,
            lease: createPluginRuntimeCapabilityLease("research-test-service"),
            signal: scheduler.signal,
            isStopping: () => scheduler.signal.aborted,
            resolveGatewayContext: () => context,
          }),
          scheduler,
          config: cfg,
          stateDir: state.stateDir,
          logger: { info() {}, warn() {}, error() {}, debug() {} },
        };
        stopService = async () => {
          await service.stop?.(serviceContext);
        };
        await service.start(serviceContext);

        if (native) {
          const nativeQueries: Array<{ query: string; sessionKey?: string }> = [];
          const queryPolicy: PluginHookHandlerMap["before_tool_call"] = (event, hookContext) => {
            if (event.toolName !== "web_search" || typeof event.params.query !== "string") {
              return;
            }
            nativeQueries.push({ query: event.params.query, sessionKey: hookContext.sessionKey });
            if (event.params.query === "river restoration") {
              return { params: { ...event.params, query: "river restoration completed" } };
            }
            if (event.params.query === "blocked native follow-up") {
              return { block: true, blockReason: "Native follow-up query vetoed" };
            }
          };
          addTestHook({
            registry,
            pluginId: "deep-research",
            hookName: "before_tool_call",
            handler: queryPolicy,
          });
          initializeGlobalHookRunner(registry);
          setMinimalCliPrepareDeps(setCliRunnerPrepareTestDeps);
          await ensureMcpLoopbackServer();
          const requests = async () =>
            (await fs.readFile(logPath, "utf8"))
              .trim()
              .split("\n")
              .map(
                (
                  line,
                ): {
                  kind: string;
                  tools?: string[];
                  model?: string;
                  auth?: string;
                  id?: string;
                  behavior?: string;
                } => JSON.parse(line),
              );
          const connect = async (name: string, toolExecutionAllow?: string[]) => {
            const cli = await prepareCliRunContext({
              config: cfg,
              agentId: "main",
              agentDir: state.agentDir(),
              sessionKey,
              sessionId,
              storePath,
              sessionFile: state.path(name + ".jsonl"),
              workspaceDir: state.workspaceDir,
              provider: "claude-cli",
              model: "claude-sonnet-4-6",
              modelProvider: "anthropic",
              prompt: "Report the available tool surface.",
              runId: "research-route-run",
              admittedRunContext: admitted,
              senderIsOwner: true,
              timeoutMs: 30_000,
              abortSignal: source.signal,
              disableCliLiveSession: true,
              persistAssistantTranscript: false,
              skillsSnapshot: { prompt: "", skills: [] },
              ...(toolExecutionAllow ? { toolExecutionAllow } : {}),
            });
            cliContexts.push(cli);
            await executePreparedCliRun(cli);
            const surface = (await requests())
              .filter((request) => request.kind === "surface")
              .at(-1);
            assert.ok(surface?.tools);
            const connection = await connectPreparedCliTurn(cli, source.signal);
            cli.preparedBackend.mcpClientGrantCapture?.captureNativeTools?.(surface.tools);
            return connection;
          };
          const connection = await connect("native-default");
          const listed = await connection.rpc("tools/list");
          expect(listed.status).toBe(200);
          const names = listed.body.result?.tools?.map((tool) => tool.name);
          expect(names).toEqual(expect.arrayContaining(["deep_research", "web_fetch"]));
          expect(names).not.toContain("web_search");
          const denied = await connection.rpc("tools/call", {
            name: "web_search",
            arguments: { query: "must not run" },
          });
          expect(denied.body.result?.isError).toBe(true);
          expect((await requests()).filter((request) => request.kind === "search")).toEqual([]);
          expect(external).toEqual([]);
          const research = async (args: Record<string, unknown>, active = connection) => {
            const response = await active.rpc("tools/call", {
              name: "deep_research",
              arguments: args,
            });
            expect(response.status).toBe(200);
            expect(response.body.result?.isError, JSON.stringify(response.body)).not.toBe(true);
            return JSON.parse(response.body.result?.content?.[0]?.text ?? "null") as {
              jobId: string;
              state: string;
              result?: {
                report: string;
                sources: Array<{ text: string; retrievedAt: string; extraction: string }>;
                usage: { searches: number; fetches: number; modelCalls: number };
              };
            };
          };
          const input = {
            action: "start",
            idempotencyKey: "native-default",
            request: {
              engine: "portable",
              question: "When was the river restoration completed?",
              sources: { web: true },
              budget: { searches: 1, fetches: 1, modelCalls: 3 },
            },
          };
          const completed = await research(input);
          expect(completed.state, JSON.stringify(completed)).toBe("completed");
          const retained = await research({ action: "result", jobId: completed.jobId });
          expect(retained.result).toMatchObject({
            report: expect.stringContaining(sourceText),
            usage: { searches: 1, fetches: 1, modelCalls: 3 },
            sources: [
              {
                url: sourceUrl,
                text: expect.stringContaining(sourceText),
                extraction: "web-fetch-text-v1",
                retrievedAt: expect.any(String),
              },
            ],
          });
          expect(retained.result?.report).not.toContain("proposed in 2024");
          const completedRequests = await requests();
          expect(
            completedRequests
              .filter((request) => request.kind !== "surface" && request.kind !== "permission")
              .map((request) => request.kind),
          ).toEqual(["plan", "search", "extract", "audit"]);
          expect(
            completedRequests
              .filter((request) => ["plan", "extract", "audit"].includes(request.kind))
              .map((request) => request.tools),
          ).toEqual([[], [], []]);
          expect(completedRequests.filter((request) => request.kind === "search")).toMatchObject([
            { tools: ["WebSearch"], model: "claude-sonnet-4-6", auth: "native" },
          ]);
          expect(completedRequests.filter((request) => request.kind === "permission")).toEqual([
            { kind: "permission", id: "unrelated", behavior: "deny" },
            {
              kind: "permission",
              id: "search",
              behavior: "allow",
              query: "river restoration completed",
            },
            { kind: "permission", id: "follow-up", behavior: "deny" },
          ]);
          expect(nativeQueries).toEqual(
            expect.arrayContaining([
              { query: "river restoration", sessionKey },
              { query: "blocked native follow-up", sessionKey },
            ]),
          );
          expect(external).toEqual([sourceUrl]);
          await research({ action: "result", jobId: completed.jobId });
          expect(await requests()).toEqual(completedRequests);
          expect(external).toEqual([sourceUrl]);

          await fs.writeFile(blockPath, "fail");
          const failed = await research({ ...input, idempotencyKey: "native-failure" });
          expect(failed.state).toBe("partial");
          expect((await requests()).filter((request) => request.kind === "search")).toHaveLength(2);
          expect(
            (await requests()).filter((request) => ["extract", "audit"].includes(request.kind)),
          ).toHaveLength(2);
          expect(external).toEqual([sourceUrl]);
          await fs.unlink(blockPath);

          const capped = await connect("native-capped", [
            "deep_research",
            "web_fetch",
            "web_search",
          ]);
          const capResult = await capped.rpc("tools/call", {
            name: "deep_research",
            arguments: { ...input, idempotencyKey: "native-capped" },
          });
          expect(capResult.body.result?.isError).toBe(true);
          expect(JSON.stringify(capResult.body)).toContain("web_search");
          expect((await requests()).filter((request) => request.kind === "search")).toHaveLength(2);
          expect(external).toEqual([sourceUrl]);

          const active = await connect("native-revocation");
          await fs.writeFile(blockPath, "block");
          const running = research({ ...input, idempotencyKey: "native-revocation" }, active);
          const settlement = running.then(
            (result) => result,
            (error: unknown) => error,
          );
          nativeSettlement = settlement;
          const pid = await awaitGateBeforeSettlement(
            waitForPidFile(pidPath, AbortSignal.timeout(30_000)),
            settlement,
            "Research ended before the blocked native request",
          );
          const respond = vi.fn();
          await handleGatewayRequest({
            req: {
              type: "req",
              id: "revoke-search",
              method: "sessions.patch",
              params: { key: sessionKey, toolOverrides: { webSearch: false } },
            },
            client,
            context,
            respond,
            methodRegistry: context.getGatewayMethodRegistry!(),
            isWebchatConnect: () => true,
          });
          expect(respond.mock.calls.at(-1)?.[0], JSON.stringify(respond.mock.calls)).toBe(true);
          await waitForDead(pid, AbortSignal.timeout(30_000));
          await settlement;
          await projection.ensureMaterialized();
          expect(
            projection.sharingTarget({ agentId: "main", key: sessionKey })?.entry,
          ).toMatchObject({
            sessionId,
            lifecycleRevision: "native-route-lifecycle",
          });
          const afterAbort = await requests();
          expect(
            afterAbort.filter((request) => ["extract", "audit"].includes(request.kind)),
          ).toHaveLength(2);
          expect(external).toEqual([sourceUrl]);
          const reconnected = await connect("native-after-revocation");
          const afterReconnectRequests = await requests();
          const retry = await research(
            { ...input, idempotencyKey: "native-revocation" },
            reconnected,
          );
          expect(retry.state).not.toBe("completed");
          expect(
            (await research({ action: "status", jobId: retry.jobId }, reconnected)).state,
          ).not.toBe("running");
          expect(
            (await research({ action: "cancel", jobId: retry.jobId }, reconnected)).state,
          ).toBe("cancelled");
          expect(await requests()).toEqual(afterReconnectRequests);
          expect(
            afterReconnectRequests.filter((request) => request.kind === "search"),
          ).toHaveLength(3);
          expect(external).toEqual([sourceUrl]);
          return;
        }
        const created = registration.factory({
          config: cfg,
          agentId: "main",
          sessionKey,
          sessionId,
          assertInvocationCurrent: () => source.signal.throwIfAborted(),
        });
        assert.ok(created && !Array.isArray(created));
        setPluginToolMeta(created, { pluginId: "deep-research", optional: registration.optional });
        const bound = bindPluginToolCallbacks(registration, registry, created);
        const wrap = createCodingToolsGatewayCaller({
          options: { config: cfg, agentId: "main", sessionKey },
          agentId: "main",
          sessionKey,
          capabilityProfile: await prepareConversationCapabilityProfile({
            config: cfg,
            agentId: "main",
            sessionKey,
            sessionId,
          }),
          tools: [bound],
        });
        const tool = wrap(bound);
        const invoke = () =>
          withGatewayToolCallerIdentity(caller, () =>
            tool.execute("capabilities", { action: "capabilities" }),
          );
        const allowed = await invoke();
        expect(allowed.details).toMatchObject({
          managed: {
            version: 1,
            ok: true,
            value: { kind: "managed-research", provider: "google" },
          },
        });
        expect(handler).toHaveBeenCalledOnce();
        expect(handler.mock.calls[0]?.[0].client?.internal?.operatorRunAuthority?.source).toBe(
          captured.authority.source,
        );
        expect(handler.mock.calls[0]?.[0].sessionAccessAuthority?.target).toMatchObject({
          agentId: "main",
          sessionKey,
          sessionId,
        });
        const startInput = {
          action: "start",
          idempotencyKey: "route-owned-request",
          request: { question: "Research the river", engine: "google" },
        };
        const countStarts = () =>
          handler.mock.calls.filter(([options]) => {
            const request = options.params.request;
            return (
              request &&
              typeof request === "object" &&
              "action" in request &&
              request.action === "start"
            );
          }).length;
        if (scenario === "router-refusal") {
          denyAfterDescribe = true;
          await expect(
            withGatewayToolCallerIdentity(caller, () => tool.execute("start", startInput)),
          ).rejects.toThrow("Session access is refreshing");
          expect(countStarts()).toBe(0);
          cfg = { ...cfg, tools: { deny: [] } };
          setRuntimeConfigSnapshot(cfg);
          await projection.ensureMaterialized();
          denyAfterDescribe = false;
          const refused = await withGatewayToolCallerIdentity(caller, () =>
            tool.execute("retry", startInput),
          );
          expect(refused.details).toMatchObject({ state: "queued" });
          expect(countStarts()).toBe(0);
          const details = refused.details;
          assert.ok(
            details &&
              typeof details === "object" &&
              "jobId" in details &&
              typeof details.jobId === "string",
          );
          const resumed = await withGatewayToolCallerIdentity(caller, () =>
            tool.execute("resume", { action: "resume", jobId: details.jobId }),
          );
          expect(resumed.details).toMatchObject({ state: "completed" });
          expect(countStarts()).toBe(1);
          expect(network).not.toHaveBeenCalled();
          return;
        }
        if (scenario === "host-abort") {
          const parent = new AbortController();
          const running = withPluginRuntimeGatewayRequestScope(
            { signal: parent.signal, isWebchatConnect: () => false },
            () =>
              withGatewayToolCallerIdentity(caller, () =>
                tool.execute("start", startInput, parent.signal),
              ),
          );
          const providerSignal = await Promise.race([
            startEntered.promise,
            running.then(() => {
              throw new Error("Start ended before simulated provider acceptance");
            }),
          ]);
          assert.ok(providerSignal);
          const rejected = expect(running).rejects.toThrow("parent host stopped");
          parent.abort(new Error("parent host stopped"));
          expect(providerSignal.aborted).toBe(true);
          await rejected;
          releaseReceipt.resolve();
          await startSettled.promise;
          const retry = await withGatewayToolCallerIdentity(caller, () =>
            tool.execute("retry", startInput),
          );
          expect(retry.details).toMatchObject({ state: "indeterminate" });
          expect(JSON.stringify(retry.details)).not.toContain("A retained provider report.");
          expect(countStarts()).toBe(1);
          expect(network).not.toHaveBeenCalled();
          return;
        }
        cfg = { ...cfg, tools: { deny: ["deep_research"] } };
        setRuntimeConfigSnapshot(cfg);
        await projection.ensureMaterialized();
        const denied = await invoke();
        expect(denied.details).toMatchObject({ managed: { available: false } });
        expect(handler).toHaveBeenCalledOnce();
        expect(network).not.toHaveBeenCalled();
      } finally {
        if (native) {
          source.abort(new Error("Native route fixture closed"));
        }
        releaseAcceptedStart?.();
        await nativeSettlement;
        await acceptedHandlerSettlement;
        await stopService?.();
        await scheduler.stop();
        await sdkResources.close();
        await gatewayScheduler.stop();
        for (const cli of cliContexts) {
          await cli.preparedBackend.cleanup?.();
          cli.pluginExecutionConsumer?.release();
        }
        if (native) {
          await closeMcpLoopbackServer();
          resetCliRunnerPrepareTestDeps();
          resetGlobalHookRunner();
          await resetPreparedModelRuntimeSnapshotsForTest();
        }
        dns?.mockRestore();
        loaded?.retireGatewayRuntimeBindings();
        prepared.close();
        captured.release();
        projection.dispose();
        if (loaded) {
          await disposePluginRegistryInstances(loaded.pluginRegistry);
        }
        network.mockRestore();
        sourceLoader.mockRestore();
        resetPluginRuntimeStateForTest();
        clearPluginLoaderCache();
      }
    });
  },
);

it("admits browser research through the real Gateway session gate, recovers acceptance, and denies cross-session/reset reads", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    clearPluginLoaderCache();
    resetPluginRuntimeStateForTest();
    const loadSource = pluginLoader.loadOpenClawPluginsAsync;
    const sourceLoader = vi
      .spyOn(pluginLoader, "loadOpenClawPluginsAsync")
      .mockImplementation((options) =>
        loadSource({ ...options, preferBuiltPluginArtifacts: false }),
      );
    const sessionKey = "agent:main:dashboard:research-ui";
    const storePath = state.path("sessions.json");
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.workspaceDir }, entries: { main: {} } },
      session: { store: storePath },
      gateway: {
        roles: {
          default: "research-writer",
          definitions: {
            "research-writer": {
              agents: ["main"],
              scopes: ["operator.read", "operator.write"],
              sessions: { others: "none" },
            },
            "research-revoked": {
              agents: [],
              scopes: [],
              sessions: { others: "none" },
            },
          },
        },
      },
      plugins: {
        allow: ["deep-research", "google"],
        entries: {
          "deep-research": { enabled: true },
          google: {
            enabled: true,
            config: { research: { enabled: true, profileId: "google:fixture" } },
          },
        },
      },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const makeUiClient = (profileName: string) => {
      const current = createOperatorClient({
        profileName,
        scopes: ["operator.read", "operator.write"],
      });
      assert.ok(current.authenticatedUserProfile);
      current.internal = {
        authenticatedOperator: true,
        operatorAccessAuthority: resolveGatewayOperatorAccessAuthority(
          current.authenticatedUserProfile.profileId,
          cfg,
        ),
      };
      current.authPolicy = captureGatewayAuthPolicy(cfg, { role: "operator", authMethod: "token" });
      current.connect.client.id = "openclaw-control-ui";
      current.connect.client.mode = "ui";
      return current;
    };
    let client = makeUiClient("research-ui-owner");
    const otherClient = makeUiClient("research-ui-other");
    assert.ok(client.authenticatedUserProfile);
    assert.ok(otherClient.authenticatedUserProfile);
    const ownerProfileId = client.authenticatedUserProfile.profileId;
    const scope = { agentId: "main", sessionKey, storePath };
    await upsertSessionEntryCore(scope, {
      sessionId: "ui-incarnation",
      lifecycleRevision: "original-incarnation",
      updatedAt: 1,
      visibility: "draft",
      createdActor: {
        type: "human",
        source: "profile",
        id: client.authenticatedUserProfile.profileId,
      },
    });
    const foreignKey = "agent:main:dashboard:private-research";
    await upsertSessionEntryCore(
      { ...scope, sessionKey: foreignKey },
      {
        sessionId: "foreign-incarnation",
        updatedAt: 1,
        visibility: "draft",
        createdActor: {
          type: "human",
          source: "profile",
          id: otherClient.authenticatedUserProfile.profileId,
        },
      },
    );
    const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
    const context = bindSessionRowProjection(
      createDirectChatContext({ getRuntimeConfig: () => cfg }),
      () => projection,
    );
    context.resolveGatewayContext = () => context;
    const sdkResources = new LegacyPluginSdkResourceHost();
    bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, sdkResources);
    const clock = createGatewaySchedulerClock(Date.now());
    const gatewayScheduler = createTestGatewayScheduler(clock.clock);
    sdkResources.bindScheduler(gatewayScheduler);
    let scheduler = createTestPluginServiceScheduler(gatewayScheduler);
    let loaded: Awaited<ReturnType<typeof loadGatewayPlugins>> | undefined;
    let stopService: (() => Promise<void>) | undefined;
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected external request"));
    try {
      loaded = await loadGatewayPlugins({
        cfg,
        autoEnabledReasons: {},
        baseMethods: [],
        pluginIds: ["deep-research", "google"],
        workspaceDir: state.workspaceDir,
        loadIntent: "startup",
        resolveGatewayContext: context.resolveGatewayContext,
        env: {
          ...process.env,
          OPENCLAW_BUNDLED_PLUGINS_DIR: fileURLToPath(new URL("../../extensions", import.meta.url)),
        },
      });
      const registry = loaded.pluginRegistry;
      setActivePluginRegistry(registry);
      let pauseDiscovery = true;
      const provider = vi.fn<NonNullable<(typeof registry.gatewayHandlers)[string]>>(
        async (options) => {
          const request = options.params.request;
          assert.ok(request && typeof request === "object" && "action" in request);
          if (request.action === "describe" && pauseDiscovery) {
            pauseDiscovery = false;
            options.respond(true, {
              version: 1,
              ok: false,
              state: "blocked",
              retryAfterMs: 5000,
              reason: "Research temporarily unavailable",
            });
            return;
          }
          if (request.action === "describe") {
            options.respond(true, {
              version: 1,
              ok: true,
              value: {
                version: 1,
                kind: "managed-research",
                provider: "google",
                agent: "fixture",
                authModes: ["api-key"],
                citationEvidence: "provider-attributed",
                storageRequired: true,
                hardBudgets: { model: false, search: false, tokens: false },
                idempotentStart: false,
              },
            });
          } else {
            options.respond(true, {
              version: 1,
              ok: true,
              value: {
                state: "completed",
                handle: { interactionId: "ui-accepted", profileId: "google:fixture" },
                report: "Retained browser-started report",
                citations: [],
              },
            });
          }
        },
      );
      context.getGatewayMethodRegistry = () =>
        createGatewayMethodRegistry(
          [
            ...createCoreGatewayMethodDescriptors(toolsInvokeHandlers),
            ...registry.gatewayMethodDescriptors.map((item) =>
              item.name === "google.research.v1" ? { ...item, handler: provider } : item,
            ),
          ],
          registry,
        );
      const service = registry.services.find(
        (entry) => entry.pluginId === "deep-research",
      )?.service;
      assert.ok(service?.apiVersion === 3);
      let currentSessionWork: ReturnType<typeof createPluginServiceSessionWork> | undefined;
      const startService = async () => {
        const serviceContext = {
          scheduler,
          config: cfg,
          stateDir: state.stateDir,
          logger: { info() {}, warn() {}, error() {}, debug() {} },
          sessionWork: createPluginServiceSessionWork({
            pluginId: "deep-research",
            serviceId: "deep-research-jobs",
            registry,
            lease: createPluginRuntimeCapabilityLease("research-ui-service"),
            signal: scheduler.signal,
            isStopping: () => scheduler.signal.aborted,
            resolveGatewayContext: context.resolveGatewayContext,
          }),
        };
        currentSessionWork = serviceContext.sessionWork;
        stopService = async () => {
          await service.stop?.(serviceContext);
        };
        await service.start(serviceContext);
      };
      await startService();
      const invoke = async (
        action: string,
        params: Record<string, unknown> = {},
        requestClient = client,
      ) => {
        const respond = vi.fn();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "ui-request",
            method: `deep-research.view.v1.${action}`,
            params: { sessionKey, agentId: "main", ...params },
          },
          client: requestClient,
          respond,
          context,
          methodRegistry: context.getGatewayMethodRegistry!(),
          isWebchatConnect: () => true,
        });
        return respond.mock.calls.at(-1)!;
      };
      const invokeTool = async (action: string, args: Record<string, unknown>) => {
        const respond = vi.fn();
        await handleGatewayRequest({
          req: {
            type: "req",
            id: "model-tool-request",
            method: "tools.invoke",
            params: {
              name: "deep_research",
              args: { action, ...args },
              sessionKey,
              agentId: "main",
            },
          },
          client,
          respond,
          context,
          methodRegistry: context.getGatewayMethodRegistry!(),
          isWebchatConnect: () => true,
        });
        const response = respond.mock.calls.at(-1)!;
        expect(response[0], JSON.stringify(response)).toBe(true);
        return response[1];
      };
      const initialList = await invoke("list");
      expect(initialList[0], JSON.stringify(initialList)).toBe(true);
      const input = {
        incarnation: initialList[1].incarnation,
        idempotencyKey: "ui-durable",
        request: { question: "Browser-started evidence", engine: "google" },
      };
      const starts = await Promise.all([invoke("start", input), invoke("start", input)]);
      expect(starts[0]?.[0], JSON.stringify(starts[0])).toBe(true);
      expect(starts[1]?.[0], JSON.stringify(starts[1])).toBe(true);
      expect(starts[0][1].job.jobId).toBe(starts[1][1].job.jobId);
      expect(starts[0][1].job.state).toBe("queued");
      expect(provider).not.toHaveBeenCalled();
      const jobId = starts[0][1].job.jobId;
      await stopService!();
      scheduler = createTestPluginServiceScheduler(gatewayScheduler);
      await startService();
      await clock.advanceBy(1000);
      const paused = await invoke("read", { jobId });
      expect(paused[1].job.state).toBe("paused");
      expect(paused[1].job.actions).toContain("resume");
      expect(provider).toHaveBeenCalledTimes(1);
      await stopService!();
      scheduler = createTestPluginServiceScheduler(gatewayScheduler);
      const scheduled = vi.spyOn(scheduler, "schedule");
      await startService();
      for (const result of scheduled.mock.results) {
        if (result.type === "return") {
          result.value.cancel();
        }
      }
      scheduled.mockRestore();
      const resumed = await invoke("resume", { jobId, incarnation: input.incarnation });
      expect(resumed[0], JSON.stringify(resumed)).toBe(true);
      await clock.advanceBy(5000);
      const read = await invoke("read", { jobId });
      expect(read[0], JSON.stringify(read)).toBe(true);
      expect(read[1].job.report).toBe("Retained browser-started report");
      expect(provider).toHaveBeenCalledTimes(3);
      const ownList = await invoke("list", { sessionKey: foreignKey }, otherClient);
      expect(ownList[0], JSON.stringify(ownList)).toBe(true);
      const nativeLookup = pluginStateWorker.lookupPluginStateInWorker;
      const entered = Promise.withResolvers<unknown>();
      const release = Promise.withResolvers<void>();
      let hold = false;
      let matchingReads = 0;
      let pendingRead: ReturnType<typeof invoke> | undefined;
      const lookup = vi
        .spyOn(pluginStateWorker, "lookupPluginStateInWorker")
        .mockImplementation(async (params) => {
          const value = await nativeLookup(params);
          if (
            params.pluginId === "deep-research" &&
            params.namespace.startsWith("research-jobs-v1-") &&
            params.key === jobId
          ) {
            matchingReads++;
            if (hold) {
              hold = false;
              entered.resolve(value);
              await release.promise;
            }
          }
          return value;
        });
      try {
        const foreignRead = await invoke("read", { jobId }, otherClient);
        expect(foreignRead[0], JSON.stringify(foreignRead)).toBe(false);
        expect(JSON.stringify(foreignRead)).not.toContain("Retained browser-started report");
        expect(matchingReads).toBe(0);
        hold = true;
        pendingRead = invoke("read", { jobId });
        const stored = await Promise.race([
          entered.promise,
          pendingRead.then((reply) => {
            throw new Error(`Read settled before the stored-row barrier: ${JSON.stringify(reply)}`);
          }),
        ]);
        expect(stored).toMatchObject({
          id: jobId,
          result: { report: "Retained browser-started report" },
        });
        await setCanonicalUserProfileRole(ownerProfileId, "research-revoked", {
          onCommitted: invalidateOperatorRolePolicy,
        });
        release.resolve();
        const revokedRead = await pendingRead;
        expect(revokedRead[0], JSON.stringify(revokedRead)).toBe(false);
        expect(JSON.stringify(revokedRead)).not.toContain("Retained browser-started report");
        expect(matchingReads).toBe(1);
        expect(provider).toHaveBeenCalledTimes(3);
      } finally {
        release.resolve();
        await pendingRead?.catch(() => undefined);
        lookup.mockRestore();
        await setCanonicalUserProfileRole(ownerProfileId, null, {
          onCommitted: invalidateOperatorRolePolicy,
        });
      }
      client = makeUiClient("research-ui-owner");
      await projection.ensureMaterialized();
      const restoredRead = await invoke("read", { jobId });
      expect(restoredRead[0], JSON.stringify(restoredRead)).toBe(true);
      expect(restoredRead[1].job.report).toBe("Retained browser-started report");
      await invoke("list");
      await invoke("read", { jobId });
      expect(provider).toHaveBeenCalledTimes(3);
      assert.ok(currentSessionWork);
      const liveWork = currentSessionWork;
      const admit = vi.spyOn(liveWork, "admit");
      const withCurrent = liveWork.withCurrent;
      let readBorrow: PluginServiceSessionWorkContextV1 | undefined;
      let readError: unknown;
      liveWork.withCurrent = async (target, work) => {
        try {
          return await withCurrent(target, (current) => {
            readBorrow = current;
            return work(current);
          });
        } catch (error) {
          readError = error;
          throw error;
        }
      };
      const modelRead = await invokeTool("result", { jobId });
      liveWork.withCurrent = withCurrent;
      expect(
        modelRead,
        readError instanceof Error ? readError.stack : JSON.stringify(modelRead),
      ).toMatchObject({
        ok: true,
        output: { details: { result: { report: "Retained browser-started report" } } },
      });
      expect(admit).not.toHaveBeenCalled();
      admit.mockRestore();
      expect(readBorrow?.target).toMatchObject({
        sessionId: "ui-incarnation",
        lifecycleRevision: "original-incarnation",
      });
      expect(readBorrow?.signal.aborted).toBe(true);
      expect(() => readBorrow?.assertCurrent()).toThrow("Current session work borrow closed");
      const foreign = await invoke("read", { sessionKey: foreignKey, jobId });
      expect(foreign[0]).toBe(false);
      expect(JSON.stringify(foreign)).not.toContain("Retained browser-started report");
      pauseDiscovery = true;
      const modelInput = {
        idempotencyKey: "model-lifecycle-retry",
        request: { question: "Model-started lifecycle work", engine: "google" },
      };
      const modelStart = await invokeTool("start", modelInput);
      expect(modelStart).toMatchObject({ ok: true, output: { details: { state: "paused" } } });
      const modelJobId = modelStart.output.details.jobId;
      expect(modelStart.output.details.progress).toContain("Recovery deferred:");
      expect(provider).toHaveBeenCalledTimes(3);
      const pending = await invoke("start", { ...input, idempotencyKey: "retired-wake" });
      expect(pending[0], JSON.stringify(pending)).toBe(true);
      const pausedJobId = pending[1].job.jobId;
      await clock.advanceBy(1000);
      expect((await invoke("read", { jobId: pausedJobId }))[1].job.state).toBe("paused");
      expect(provider).toHaveBeenCalledTimes(4);
      const replaced = await patchSessionEntryCore(scope, () => ({
        lifecycleRevision: "replacement-incarnation",
        updatedAt: Date.now(),
      }));
      expect(replaced).toMatchObject({
        sessionId: "ui-incarnation",
        lifecycleRevision: "replacement-incarnation",
      });
      await projection.ensureMaterialized();
      const retainedRead = await invoke("read", { jobId });
      expect(retainedRead[0], JSON.stringify(retainedRead)).toBe(true);
      expect(retainedRead[1].job.report).toBe("Retained browser-started report");
      const retainedList = await invoke("list");
      expect(retainedList[1].incarnation).toBe(input.incarnation);
      expect(
        retainedList[1].jobs.map((job: { jobId: string }) => job.jobId).toSorted(compareJobIds),
      ).toEqual([jobId, pausedJobId, modelJobId].toSorted(compareJobIds));
      const replayedStart = await invoke("start", input);
      expect(replayedStart[0], JSON.stringify(replayedStart)).toBe(true);
      expect(replayedStart[1].job.jobId).toBe(jobId);
      expect(await invokeTool("result", { jobId })).toMatchObject({
        ok: true,
        output: { details: { result: { report: "Retained browser-started report" } } },
      });
      for (const retainedJobId of [pausedJobId, modelJobId]) {
        expect(await invokeTool("status", { jobId: retainedJobId })).toMatchObject({
          ok: true,
          output: { details: { state: "paused" } },
        });
      }
      expect(await invokeTool("start", modelInput)).toMatchObject({
        ok: true,
        output: { details: { jobId: modelJobId } },
      });
      expect(provider).toHaveBeenCalledTimes(4);
      pauseDiscovery = true;
      const currentStart = await invoke("start", {
        ...input,
        idempotencyKey: "current-lifecycle-work",
      });
      expect(currentStart[0], JSON.stringify(currentStart)).toBe(true);
      const currentJobId = currentStart[1].job.jobId;
      await clock.advanceBy(1000);
      expect(await invokeTool("status", { jobId: currentJobId })).toMatchObject({
        ok: true,
        output: { details: { state: "paused" } },
      });
      expect(await invokeTool("cancel", { jobId: currentJobId })).toMatchObject({
        ok: true,
        output: { details: { state: "cancelled" } },
      });
      expect((await invoke("read", { jobId: currentJobId }))[1].job.state).toBe("cancelled");
      expect(provider).toHaveBeenCalledTimes(5);
      await stopService!();
      scheduler = createTestPluginServiceScheduler(gatewayScheduler);
      await startService();
      await clock.advanceBy(10_000);
      expect(provider).toHaveBeenCalledTimes(5);
      expect(
        (await invoke("list"))[1].jobs
          .map((job: { jobId: string }) => job.jobId)
          .toSorted(compareJobIds),
      ).toEqual([jobId, pausedJobId, modelJobId, currentJobId].toSorted(compareJobIds));
      const replacement = await patchSessionEntryCore(scope, () => ({
        sessionId: "ui-reset-incarnation",
        lifecycleRevision: "reset",
        updatedAt: Date.now(),
      }));
      expect(replacement).toMatchObject({
        sessionId: "ui-reset-incarnation",
        lifecycleRevision: "reset",
      });
      await projection.ensureMaterialized();
      const reset = await invoke("read", { jobId });
      expect(reset[0]).toBe(false);
      expect(JSON.stringify(reset)).not.toContain("Retained browser-started report");
      const resetList = await invoke("list");
      expect(resetList[1].jobs).toEqual([]);
      expect(resetList[1].incarnation).not.toBe(input.incarnation);
      const staleStart = await invoke("start", input);
      expect(staleStart[0]).toBe(false);
      expect(staleStart[2].details.code).toBe("RESEARCH_START_REJECTED");
      for (const retiredJobId of [jobId, pausedJobId, modelJobId, currentJobId]) {
        for (const action of ["result", "status", "resume", "cancel"]) {
          const retired = await invokeTool(action, { jobId: retiredJobId });
          expect(retired, action).toMatchObject({ ok: false });
          expect(JSON.stringify(retired)).not.toContain("Retained browser-started report");
        }
        for (const action of ["resume", "cancel"]) {
          expect(
            (
              await invoke(action, {
                jobId: retiredJobId,
                incarnation: resetList[1].incarnation,
              })
            )[0],
          ).toBe(false);
        }
      }
      expect(provider).toHaveBeenCalledTimes(5);
      expect(network).not.toHaveBeenCalled();
    } finally {
      await stopService?.();
      await sdkResources.close();
      await scheduler.stop();
      await gatewayScheduler.stop();
      projection.dispose();
      if (loaded) {
        await disposePluginRegistryInstances(loaded.pluginRegistry);
      }
      sourceLoader.mockRestore();
      network.mockRestore();
      resetPluginRuntimeStateForTest();
    }
  });
}, 60_000);
