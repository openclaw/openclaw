import "../../src/test-utils/prepare-compiled-subprocesses.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../../src/agents/admitted-run-context.js";
import { createCodingToolsGatewayCaller } from "../../src/agents/agent-tools.caller.js";
import { prepareConversationCapabilityProfile } from "../../src/agents/conversation-capability-profile.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../src/agents/prepared-model-runtime.test-support.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../src/agents/tools/gateway-caller-context.js";
import { createWebFetchTool, createWebSearchTool } from "../../src/agents/tools/web-tools.js";
import { setRuntimeConfigSnapshot } from "../../src/config/config.js";
import {
  upsertSessionEntryCore,
  patchSessionEntryCore,
  resetSessionEntryLifecycle,
  deleteSessionEntryLifecycle,
} from "../../src/config/sessions/session-accessor.js";
import { captureGatewayAuthPolicy } from "../../src/gateway/auth-policy.js";
import {
  createGatewayMethodRegistry,
  createCoreGatewayMethodDescriptors,
} from "../../src/gateway/methods/registry.js";
import { prepareGatewayOperatorRunAuthority } from "../../src/gateway/operator-run-authority.js";
import { createDirectChatContext } from "../../src/gateway/server-chat.agent-events.test-helpers.js";
import { toolsInvokeHandlers } from "../../src/gateway/server-methods/tools-invoke.js";
import { createOperatorClient } from "../../src/gateway/server-plugin-in-process-dispatch.test-support.js";
import { loadGatewayPlugins } from "../../src/gateway/server-plugins.js";
import { bindSessionRowProjection } from "../../src/gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../src/gateway/session-row-projection.js";
import { runtimeProcessEntrypoints } from "../../src/infra/runtime-process-entrypoints.js";
import { createPluginStateKeyedStoreV2ForTests } from "../../src/plugin-sdk/plugin-state-test-runtime.js";
import * as stateWriter from "../../src/plugin-state/plugin-state-worker-client.js";
import { prepareCompiledSdkHost } from "../../src/plugins/compiled-sdk-host.test-support.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../src/plugins/legacy-sdk-resource-host.js";
import * as pluginLoader from "../../src/plugins/loader.js";
import { clearPluginLoaderCache } from "../../src/plugins/loader.test-fixtures.js";
import { getPluginInstance } from "../../src/plugins/plugin-instance-scope.js";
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
import * as serviceAutomation from "../../src/plugins/service-automation-capabilities.js";
import type { PluginServiceSessionWorkContextV1 } from "../../src/plugins/service-session-work.types.js";
import { startPluginServices, type PluginServicesHandle } from "../../src/plugins/services.js";
import { bindPluginToolCallbacks } from "../../src/plugins/tool-factory-runtime.js";
import { sessionChanges } from "../../src/sessions/session-row-changes.js";
import { drainGlobalSingletonLifecycleState } from "../../src/shared/global-singleton.js";
import { setUserProfileRole } from "../../src/state/user-profile-writes.worker.js";
import { jsonResponse, requestUrl } from "../../src/test-helpers/http.js";
import { mockPinnedHostnameResolution } from "../../src/test-helpers/ssrf.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../src/test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";
import {
  claudeResearchCliSource,
  writeClaudeCliFixturePackage,
} from "../helpers/claude-cli-native-spawn-proof.js";
import {
  interruptPendingResearchCapture,
  prepareResearchRecoveryConfig,
  probeUnadmittedRuntimeSiblings,
} from "./deep-research-recovery.test-support.js";

afterEach(() => drainGlobalSingletonLifecycleState());

type StoredJob = {
  id: string;
  state: string;
  recovery?: string;
  nextWakeAt?: number;
  deadlineAt?: number;
  publicationId?: string;
  handle?: unknown;
  result?: { report?: string; gaps?: string[] };
};

it.each([
  "restart",
  "public-context",
  "stop-before-wake-admission",
  "admission-snapshot",
  "duplicate-admission-source",
  "refresh-before-work",
  "source-role-revoked",
  "source-role-reassigned",
  "queued-start-refresh",
  "queued-before-dispatch-refresh",
  "queued-during-dispatch-refresh",
  "portable-refresh",
  "pending-cancel",
  "cancel-late-completion",
  "ambiguous",
  "reset-after-await",
  "delete-after-await",
  "provider-reload-after-await",
  "portable-documents",
  "portable-agent-owner",
  "portable-foreground-agent-owner",
  "portable-web",
  "portable-native-wake",
  "portable-native-foreground",
  "portable-native-foreground-denied",
  "portable-expired",
] as const)(
  "recovers through the actual service/scheduler/provider boundary: %s",
  async (scenario) => {
    const portable = scenario.startsWith("portable-");
    const native = scenario.startsWith("portable-native-");
    const nativeDenied = scenario === "portable-native-foreground-denied";
    const web = scenario === "portable-web" || native;
    const expired = scenario === "portable-expired";
    const multiAgent = scenario.endsWith("agent-owner");
    const agentId = multiAgent ? "research" : "main";
    const queued = scenario.startsWith("queued-") || scenario === "portable-agent-owner";
    const duplicate = scenario === "duplicate-admission-source";
    const refresh = scenario === "refresh-before-work" || scenario === "portable-refresh";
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
      const sessionKey = `agent:${agentId}:dashboard:research-recovery`;
      const sessionId = "accepted-research-generation";
      const storePath = state.path("sessions.json");
      let cfg = await prepareResearchRecoveryConfig(state, {
        storePath,
        agentId,
        portable,
        web,
        expired,
        documentsOnly: scenario === "portable-documents",
      });
      const logPath = state.path("native-recovery-requests.jsonl");
      const sourceUrl = native
        ? "https://example.test/research-recovery-river"
        : "https://example.org/research-recovery-river";
      const sourceText = "The river restoration was completed in 2025.";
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
            blockPath: state.path("unused-block"),
            pidPath: state.path("unused-pid"),
            authProfile: { id: "anthropic:resumed", token: "synthetic-resume-token" },
          }),
        );
        state.envVars.PATH = [path.dirname(fixture.command), process.env.PATH]
          .filter(Boolean)
          .join(path.delimiter);
        state.applyEnv();
        cfg = {
          ...cfg,
          tools: {
            ...cfg.tools,
            web: { ...cfg.tools?.web, search: { enabled: true, cacheTtlMinutes: 0 } },
          },
          plugins: {
            ...cfg.plugins,
            allow: ["deep-research", "google", "anthropic"],
            entries: { ...cfg.plugins?.entries, anthropic: { enabled: true } },
          },
        };
        await state.writeConfig(cfg);
        await state.writeAuthProfiles({
          version: 1,
          profiles: {
            "anthropic:resumed": {
              type: "token",
              provider: "anthropic",
              token: "synthetic-resume-token",
            },
          },
        });
      }
      setRuntimeConfigSnapshot(cfg);
      const client = createOperatorClient({
        profileName: "research-recovery-owner",
        scopes: ["operator.admin"],
      });
      assert.ok(client.authenticatedUserProfile);
      client.internal = { authenticatedOperator: true, controlUiAdmin: true };
      client.authPolicy = captureGatewayAuthPolicy(cfg, { role: "operator", authMethod: "token" });
      const entry = {
        sessionId,
        lifecycleRevision: "accepted-lifecycle",
        ...(duplicate ? { visibility: "shared" as const } : {}),
        updatedAt: 1,
        createdActor: {
          type: "human" as const,
          source: "profile" as const,
          id: client.authenticatedUserProfile.profileId,
        },
      };
      await upsertSessionEntryCore({ agentId, sessionKey, storePath }, entry);
      const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
      const context = bindSessionRowProjection(
        createDirectChatContext({ getRuntimeConfig: () => cfg }),
        () => projection,
      );
      context.resolveGatewayContext = () => context;
      const sdkResources = new LegacyPluginSdkResourceHost();
      bindLegacyPluginSdkResourceHost(context.resolveGatewayContext, sdkResources);
      const captured = await prepareGatewayOperatorRunAuthority({
        client,
        context,
        sourceAuthority: null,
      });
      assert.ok(captured?.authority.recoverySnapshot);
      const prepared = prepareSystemAgentRunAdmission(
        cfg,
        "research-recovery-run",
        agentId,
        "research-recovery-test",
        undefined,
        captured.authority,
      );
      const admitted = await prepared.admit("embedded");
      bindGatewayContextResolver(admitted, context.resolveGatewayContext);
      const caller = createAdmittedGatewayToolCallerIdentity({
        admittedRunContext: admitted,
        agentId,
        sessionKey,
      });
      assert.ok(caller);
      let resumedAuthority: { close: () => void } | undefined;
      let secondary:
        | { client: typeof client; caller: typeof caller; close: () => void }
        | undefined;
      if (duplicate) {
        const otherClient = createOperatorClient({
          profileName: "research-recovery-other-operator",
          scopes: ["operator.admin"],
        });
        otherClient.internal = { authenticatedOperator: true, controlUiAdmin: true };
        otherClient.authPolicy = captureGatewayAuthPolicy(cfg, {
          role: "operator",
          authMethod: "token",
        });
        const otherCaptured = await prepareGatewayOperatorRunAuthority({
          client: otherClient,
          context,
          sourceAuthority: null,
        });
        assert.ok(otherCaptured?.authority.recoverySnapshot);
        expect(otherCaptured.authority.recoverySnapshot.profileId).not.toBe(
          captured.authority.recoverySnapshot.profileId,
        );
        const otherPrepared = prepareSystemAgentRunAdmission(
          cfg,
          "research-recovery-other-run",
          agentId,
          "research-recovery-test",
          undefined,
          otherCaptured.authority,
        );
        const otherAdmitted = await otherPrepared.admit("embedded");
        bindGatewayContextResolver(otherAdmitted, context.resolveGatewayContext);
        const otherCaller = createAdmittedGatewayToolCallerIdentity({
          admittedRunContext: otherAdmitted,
          agentId,
          sessionKey,
        });
        assert.ok(otherCaller);
        secondary = {
          client: otherClient,
          caller: otherCaller,
          close: () => {
            otherPrepared.close();
            otherCaptured.release();
          },
        };
      }
      const clock = createGatewaySchedulerClock(Date.now());
      const scheduler = createTestGatewayScheduler(clock.clock);
      sdkResources.bindScheduler(scheduler);
      const lookup = createPluginStateKeyedStoreV2ForTests<StoredJob>(
        "deep-research",
        {
          namespace: `research-jobs-v1-${createHash("sha256").update(`${agentId}\n${sessionKey}\n${sessionId}`).digest("hex")}`,
          maxEntries: 32,
          overflowPolicy: "reject-new",
          env: state.env,
        },
        { assertCurrent() {} },
      );
      let capabilitySpy: { mockRestore: () => void } | undefined;
      let interruptedAdmissions = 0;
      let services: PluginServicesHandle | undefined;
      let stopBeforeAdmission = scenario === "stop-before-wake-admission";
      const wakeAdmission = Promise.withResolvers<AbortSignal>();
      const releaseWakeAdmission = Promise.withResolvers<void>();
      let siblingResults: PromiseSettledResult<unknown>[] = [];
      let queuedStop: ReturnType<PluginServicesHandle["stop"]> | undefined;
      const borrowed: PluginServiceSessionWorkContextV1[] = [];
      let loaded: Awaited<ReturnType<typeof loadGatewayPlugins>> | undefined;
      let phase: "foreground" | "recovery" = "foreground";
      let submits = 0;
      let preDispatchRefresh = false;
      const captureSpy =
        scenario === "queued-during-dispatch-refresh"
          ? interruptPendingResearchCapture(
              sessionKey,
              async () =>
                phase === "recovery" && (await lookup.entries())[0]?.value.state === "submitting",
            )
          : undefined;
      let polls = 0;
      let cancels = 0;
      let publications = 0;
      let completions = 0;
      const modelRequests: Array<{ model: string; authOwner: string; kind?: string }> = [];
      let searches = 0;
      let fetches = 0;
      let citationHeads = 0;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const write = stateWriter.registerPluginStateInWorker;
      const writeSpy = vi
        .spyOn(stateWriter, "registerPluginStateInWorker")
        .mockImplementation(async (input) => {
          await write(input);
          if (
            input.pluginId === "deep-research" &&
            input.namespace.startsWith("research-jobs-v1-")
          ) {
            const value: unknown = JSON.parse(input.valueJson);
            if (
              scenario === "queued-before-dispatch-refresh" &&
              phase === "recovery" &&
              !preDispatchRefresh &&
              value &&
              typeof value === "object" &&
              "state" in value &&
              value.state === "submitting"
            ) {
              preDispatchRefresh = true;
              sessionChanges.emitBatch([{ sessionKey, factsInvalidated: "category" }]);
              const current = borrowed.at(-1);
              assert.ok(current);
              expect(() => current.assertCurrent()).toThrow("refreshing");
            }
            if (value && typeof value === "object" && "publicationId" in value) {
              publications += 1;
            }
          }
        });
      const registerIfAbsent = stateWriter.registerPluginStateIfAbsentInWorker;
      const registerSpy = vi
        .spyOn(stateWriter, "registerPluginStateIfAbsentInWorker")
        .mockImplementation(async (input) => {
          const registered = await registerIfAbsent(input);
          if (
            registered &&
            queued &&
            phase === "foreground" &&
            !queuedStop &&
            input.pluginId === "deep-research" &&
            input.namespace.startsWith("research-jobs-v1-")
          ) {
            const value: unknown = JSON.parse(input.valueJson);
            if (
              value &&
              typeof value === "object" &&
              "state" in value &&
              value.state === "queued"
            ) {
              assert.ok(services);
              queuedStop = services.stop({ strict: true });
            }
          }
          return registered;
        });
      const dns = mockPinnedHostnameResolution();
      const external: string[] = [];
      const network = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const path = requestUrl(url);
        external.push(path);
        if (portable) {
          if (path.includes(":streamGenerateContent")) {
            completions += 1;
            const body =
              typeof init?.body === "string"
                ? init.body
                : url instanceof Request
                  ? await url.clone().text()
                  : "";
            const headers = new Headers(
              init?.headers ?? (url instanceof Request ? url.headers : undefined),
            );
            const model = new URL(path).pathname.match(/models\/([^/:]+):/)?.[1] ?? "unknown";
            const key = headers.get("x-goog-api-key");
            modelRequests.push({
              model,
              ...(native
                ? {
                    kind: body.includes("Plan research for the request below")
                      ? "plan"
                      : body.includes("Extract atomic findings")
                        ? "extract"
                        : body.includes("Independently audit each finding")
                          ? "audit"
                          : "unexpected",
                  }
                : {}),
              authOwner:
                key === "synthetic-recovery-key"
                  ? "research"
                  : key === "synthetic-wrong-agent-key"
                    ? "main"
                    : "unexpected",
            });
            if (!multiAgent) {
              expect(key).toBe("synthetic-recovery-key");
              expect(model).toBe("gemini-2.5-flash");
            }
            const output = body.includes("Plan research for the request below")
              ? { questions: ["River restoration recovery fixture"] }
              : body.includes("Extract atomic findings")
                ? {
                    findings: [
                      {
                        statement: "The river restoration was completed in 2025.",
                        evidence: [{ sourceId: "S1", quote: sourceText }],
                      },
                    ],
                    gaps: [],
                    queries: [],
                  }
                : {
                    verdicts: [
                      {
                        index: 0,
                        verdict: "supported",
                        reason: "The supplied passage states the completion date.",
                      },
                    ],
                    unanswered: [],
                  };
            return new Response(
              `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(output) }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: model })}\n\n`,
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }
          if (path.includes(":generateContent")) {
            searches += 1;
            return jsonResponse({
              candidates: [
                {
                  content: { parts: [{ text: "A report about river restoration." }] },
                  groundingMetadata: {
                    groundingChunks: [{ web: { uri: sourceUrl, title: "River report" } }],
                  },
                },
              ],
            });
          }
          if (path === sourceUrl) {
            const method = init?.method ?? (url instanceof Request ? url.method : "GET");
            if (method === "HEAD") {
              citationHeads += 1;
              return new Response(null, { status: 200 });
            }
            expect(method).toBe("GET");
            fetches += 1;
            return new Response(sourceText, {
              status: 200,
              headers: { "content-type": "text/plain" },
            });
          }
          throw new Error(`Unexpected portable provider URL: ${path}`);
        }
        const submit = init?.method === "POST" && !path.endsWith("/cancel");
        if (submit) {
          submits += 1;
          if (scenario === "queued-start-refresh" && phase === "recovery") {
            sessionChanges.emitBatch([{ sessionKey, factsInvalidated: "category" }]);
            const current = borrowed.at(-1);
            assert.ok(current);
            expect(() => current.assertCurrent()).toThrow("refreshing");
            expect(current.signal.aborted).toBe(true);
          }
          if (scenario === "ambiguous") {
            entered.resolve();
            await release.promise;
          }
          return jsonResponse({ id: "native-recovery-receipt", status: "in_progress" });
        }
        const cancel = path.endsWith("/cancel");
        if (cancel) {
          cancels += 1;
        } else {
          polls += 1;
        }
        if (phase === "foreground") {
          clock.setTime(clock.clock.now() + 2);
          return jsonResponse({ id: "native-recovery-receipt", status: "in_progress" });
        }
        entered.resolve();
        await release.promise;
        if (scenario === "cancel-late-completion" && cancel) {
          return jsonResponse({ error: { message: "Already complete" } }, 409);
        }
        return jsonResponse({
          id: "native-recovery-receipt",
          status: scenario === "pending-cancel" ? "cancelled" : "completed",
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: "Recovered provider report." }],
            },
          ],
        });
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
          resolveGatewayContext: context.resolveGatewayContext,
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
        assert.equal(
          registry.services.find((item) => item.pluginId === "deep-research")?.service.apiVersion,
          3,
          "Lifecycle proof must execute current source, never a retained build",
        );
        if (
          scenario === "public-context" ||
          scenario === "stop-before-wake-admission" ||
          scenario === "admission-snapshot" ||
          duplicate ||
          refresh ||
          queued
        ) {
          const createCapabilities = serviceAutomation.createPluginServiceAutomationCapabilities;
          capabilitySpy = vi
            .spyOn(serviceAutomation, "createPluginServiceAutomationCapabilities")
            .mockImplementation((options) => {
              const capabilities = createCapabilities(options);
              if (options.pluginId !== "deep-research") {
                return capabilities;
              }
              return {
                ...capabilities,
                sessionWork: {
                  ...capabilities.sessionWork,
                  admit: async (input) => {
                    const pendingAdmission = capabilities.sessionWork.admit(input);
                    if (scenario === "admission-snapshot") {
                      input.id = "caller-mutated-after-admit";
                    }
                    const accepted = await pendingAdmission;
                    if (duplicate && interruptedAdmissions++ < 2) {
                      expect(accepted.recoverable).toBe(true);
                      throw new Error("Interrupted after durable admission");
                    }
                    return accepted;
                  },
                  run: async (id, work) => {
                    if (stopBeforeAdmission && phase === "recovery") {
                      stopBeforeAdmission = false;
                      wakeAdmission.resolve(options.signal);
                      await releaseWakeAdmission.promise;
                    }
                    return capabilities.sessionWork.run(id, async (current) => {
                      borrowed.push(current);
                      if (scenario === "public-context") {
                        siblingResults = await probeUnadmittedRuntimeSiblings(context, sessionKey);
                      }
                      if (refresh && borrowed.length === 1) {
                        sessionChanges.emitBatch([{ sessionKey, factsInvalidated: "category" }]);
                        expect(
                          projection.sharingTargetState({ agentId, key: sessionKey }).status,
                        ).toBe("pending");
                        let interruption: unknown;
                        try {
                          current.assertCurrent();
                        } catch (error) {
                          interruption = error;
                        }
                        expect(interruption).toBeInstanceOf(Error);
                        await projection.prepareMembership();
                        expect(
                          projection.sharingTargetState({ agentId, key: sessionKey }).status,
                        ).toBe("ready");
                        expect(current.signal.aborted).toBe(true);
                        expect(() => current.assertCurrent()).toThrow("refreshing");
                        throw interruption;
                      }
                      return work(current);
                    });
                  },
                },
              };
            });
        }
        setActivePluginRegistry(registry);
        context.getGatewayMethodRegistry = () =>
          createGatewayMethodRegistry(
            [
              ...createCoreGatewayMethodDescriptors(toolsInvokeHandlers),
              ...registry.gatewayMethodDescriptors,
            ],
            registry,
          );
        const startServices = async () => {
          await startPluginServices({
            registry,
            config: cfg,
            scheduler,
            previous: services,
            throwOnStartError: true,
            onHandle: (handle) => {
              services = handle;
            },
          });
        };
        await startServices();
        expect(network).not.toHaveBeenCalled();
        const registration = registry.tools.find((item) => item.pluginId === "deep-research");
        assert.ok(registration);
        const created = registration.factory({
          config: cfg,
          agentId,
          sessionKey,
          sessionId,
          assertInvocationCurrent: () => {
            const current = projection.sharingTarget({ agentId, key: sessionKey });
            assert.equal(current?.entry.sessionId, sessionId);
            assert.equal(current?.entry.lifecycleRevision, entry.lifecycleRevision);
          },
        });
        assert.ok(created && !Array.isArray(created));
        const bound = bindPluginToolCallbacks(registration, registry, created);
        const executableTools = [bound];
        if (web) {
          const search = createWebSearchTool({ config: cfg });
          assert.ok(search);
          executableTools.push(search);
        }
        if (web || expired) {
          const fetch = createWebFetchTool({ config: cfg, agentSessionKey: sessionKey });
          assert.ok(fetch);
          executableTools.push(fetch);
        }
        const wrap = createCodingToolsGatewayCaller({
          options: { config: cfg, agentId, sessionKey },
          agentId,
          sessionKey,
          capabilityProfile: await prepareConversationCapabilityProfile({
            config: cfg,
            agentId,
            sessionKey,
            sessionId,
          }),
          tools: executableTools,
        });
        const tool = wrap(bound);
        const invoke = (
          id: string,
          args: unknown,
          onUpdate?: Parameters<typeof tool.execute>[3],
          source: { client: typeof client; caller: typeof caller; tool?: typeof tool } = {
            client,
            caller,
          },
        ) =>
          withPluginRuntimeGatewayRequestScope(
            {
              client: source.client,
              context,
              resolveGatewayContext: context.resolveGatewayContext,
              isWebchatConnect: () => false,
            },
            () =>
              withGatewayToolCallerIdentity(source.caller, () =>
                (source.tool ?? tool).execute(id, args, undefined, onUpdate),
              ),
          );
        let portableStop: ReturnType<PluginServicesHandle["stop"]> | undefined;
        const startArgs = {
          action: "start",
          idempotencyKey: "durable-recovery",
          request: portable
            ? {
                question: "When was the river restoration completed?",
                engine: "portable",
                sources: web
                  ? { web: true }
                  : {
                      web: false,
                      documents: [{ title: "River report", text: sourceText }],
                      ...(expired ? { urls: [sourceUrl] } : {}),
                    },
                budget: { durationMs: 60_000 },
              }
            : { engine: "google", question: "Research the river" },
        };
        if (duplicate) {
          assert.ok(secondary);
          await expect(invoke("orphan", startArgs)).rejects.toThrow(
            "Interrupted after durable admission",
          );
          await expect(invoke("same-source", startArgs)).rejects.toThrow(
            "Interrupted after durable admission",
          );
          expect(await lookup.entries()).toEqual([]);
          expect(submits).toBe(0);
          await expect(invoke("different-source", startArgs, undefined, secondary)).rejects.toThrow(
            "Session work ID belongs to a different accepted operation",
          );
          expect(await lookup.entries()).toEqual([]);
          expect(submits).toBe(0);
          secondary.close();
          secondary = undefined;
        }
        const pending = invoke("start", startArgs, (update) => {
          if (
            portable &&
            !portableStop &&
            update.content.some(
              (part) => part.type === "text" && part.text === "Gathering evidence (round 1)",
            )
          ) {
            assert.ok(services);
            portableStop = services.stop({ strict: true });
          }
        });
        if (portable && !queued) {
          const interruption = await pending.then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(interruption).toBeInstanceOf(Error);
          assert.ok(
            portableStop,
            `Portable execution must reach the controlled service stop: ${String(interruption)}`,
          );
          await portableStop;
          const job = (await lookup.entries())[0]?.value;
          assert.ok(job);
          expect(job).toMatchObject({ state: "running", recovery: "ready" });
          expect(completions).toBe(1);
          expect(searches).toBe(0);
          expect(citationHeads).toBe(0);
          expect(fetches).toBe(expired ? 1 : 0);
          if (expired) {
            assert.ok(job.deadlineAt);
            clock.setTime(job.deadlineAt + 1);
          }
        } else if (queued) {
          await expect(pending).rejects.toThrow();
          assert.ok(queuedStop);
          await queuedStop;
          expect((await lookup.entries())[0]?.value).toMatchObject({
            state: "queued",
            recovery: "ready",
          });
          expect(submits).toBe(0);
        } else if (scenario === "ambiguous") {
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw new Error("Start ended before remote acceptance");
            }),
          ]);
          await services?.stop({ strict: true });
          release.resolve();
          await expect(pending).rejects.toThrow();
        } else {
          const first = await pending;
          expect(first.details).toMatchObject({ state: "paused" });
          const jobs = await lookup.entries();
          const job = jobs[0]?.value;
          assert.ok(job);
          expect(job).toMatchObject({
            recovery: "ready",
            handle: { interactionId: "native-recovery-receipt" },
          });
          expect(job.nextWakeAt).toBeTypeOf("number");
          if (scenario === "pending-cancel" || scenario === "cancel-late-completion") {
            const cancelled = await invoke("cancel", { action: "cancel", jobId: job.id });
            expect(cancelled.details).toMatchObject({ state: "paused" });
            expect(cancels).toBe(1);
          }
          await services?.stop({ strict: true });
        }
        expect(submits).toBe(portable || queued ? 0 : 1);
        expect(publications).toBe(0);
        prepared.close();
        captured.release();
        phase = "recovery";
        const changedRole = scenario.startsWith("source-role-");
        if (changedRole) {
          setUserProfileRole(
            client.authenticatedUserProfile.profileId,
            scenario === "source-role-revoked" ? "denied" : "research-reassigned",
          );
        }
        if (native) {
          const updated = await patchSessionEntryCore({ agentId, sessionKey, storePath }, () => ({
            providerOverride: "anthropic",
            modelOverride: "claude-opus-4-6",
            agentRuntimeOverride: "claude-cli",
            agentRuntimeOverrideSource: "user",
            modelOverrideSource: "user",
            authProfileOverride: "anthropic:resumed",
            authProfileOverrideSource: "user",
          }));
          expect(updated).toMatchObject({ sessionId, lifecycleRevision: entry.lifecycleRevision });
          await projection.ensureMaterialized();
        }
        await startServices();
        let waking: Promise<unknown>;
        if (scenario.startsWith("portable-native-foreground")) {
          const currentCaptured = await prepareGatewayOperatorRunAuthority({
            client,
            context,
            sourceAuthority: null,
          });
          assert.ok(currentCaptured);
          const currentPrepared = prepareSystemAgentRunAdmission(
            cfg,
            "research-resume-run",
            agentId,
            "research-recovery-test",
            undefined,
            currentCaptured.authority,
          );
          resumedAuthority = {
            close: () => {
              currentPrepared.close();
              currentCaptured.release();
            },
          };
          const currentAdmitted = await currentPrepared.admit("embedded");
          bindGatewayContextResolver(currentAdmitted, context.resolveGatewayContext);
          const currentCaller = createAdmittedGatewayToolCallerIdentity({
            admittedRunContext: currentAdmitted,
            agentId,
            sessionKey,
          });
          assert.ok(currentCaller);
          const deniedWrap = createCodingToolsGatewayCaller({
            options: { config: cfg, agentId, sessionKey },
            agentId,
            sessionKey,
            capabilityProfile: await prepareConversationCapabilityProfile({
              config: cfg,
              agentId,
              sessionKey,
              sessionId,
              runtimeToolAllowlist: ["deep_research", "web_fetch"],
            }),
            tools: executableTools.filter((item) => item.name !== "web_search"),
          });
          const jobId = (await lookup.entries())[0]?.value.id;
          assert.ok(jobId);
          waking = invoke("resume", { action: "resume", jobId }, undefined, {
            client,
            caller: currentCaller,
            ...(nativeDenied ? { tool: deniedWrap(bound) } : {}),
          });
        } else {
          waking = clock.advanceBy(6000);
        }
        if (scenario === "stop-before-wake-admission") {
          const signal = await Promise.race([
            wakeAdmission.promise,
            Promise.resolve(waking).then(() => {
              throw new Error("Wake ended before admission gate");
            }),
          ]);
          assert.ok(services);
          const stopping = services.stop({ strict: true });
          expect(signal.aborted).toBe(true);
          releaseWakeAdmission.resolve();
          await waking;
          await stopping;
          expect((await lookup.entries())[0]?.value).toMatchObject({
            state: "paused",
            recovery: "ready",
            handle: { interactionId: "native-recovery-receipt" },
          });
          expect(submits).toBe(1);
          expect(publications).toBe(0);
          await startServices();
          waking = clock.advanceBy(6000);
        }
        if (refresh || (queued && !portable)) {
          await waking;
          const deferred = (await lookup.entries())[0]?.value;
          expect(deferred).toMatchObject({ recovery: "ready", state: "paused" });
          if (queued && scenario !== "queued-start-refresh") {
            expect(preDispatchRefresh || captureSpy?.interrupted).toBe(true);
            expect(deferred?.handle).toBeUndefined();
            expect(submits).toBe(0);
            expect(polls).toBe(0);
          } else if (queued) {
            expect(deferred?.handle).toMatchObject({ interactionId: "native-recovery-receipt" });
            expect(submits).toBe(1);
            expect(polls).toBe(0);
          }
          expect(publications).toBe(0);
          assert.ok(deferred?.nextWakeAt);
          expect(deferred.nextWakeAt - clock.clock.now()).toBeGreaterThanOrEqual(5000);
          waking = clock.advanceBy(deferred.nextWakeAt - clock.clock.now());
        }
        if (!portable && scenario !== "ambiguous") {
          await Promise.race([
            entered.promise,
            Promise.resolve(waking).then(async () => {
              throw new Error(
                `Recovery wake ended before provider invocation: ${JSON.stringify(await lookup.entries())}`,
              );
            }),
          ]);
          const overlap = clock.advanceBy(6000);
          if (scenario === "reset-after-await") {
            await resetSessionEntryLifecycle({
              agentId,
              storePath,
              target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
              archivePreviousTranscript: false,
              buildNextEntry: () => ({
                ...entry,
                sessionId: "reset-generation",
                lifecycleRevision: "reset-lifecycle",
              }),
            });
            await projection.ensureMaterialized();
          }
          if (scenario === "delete-after-await") {
            await deleteSessionEntryLifecycle({
              agentId,
              storePath,
              target: { canonicalKey: sessionKey, storeKeys: [sessionKey] },
              archiveTranscript: false,
              expectedSessionId: sessionId,
            });
            await projection.ensureMaterialized();
          }
          if (scenario === "provider-reload-after-await") {
            const google = registry.plugins.find((item) => item.id === "google");
            assert.ok(google);
            const instance = getPluginInstance(google);
            assert.ok(instance);
            const disposing = instance.dispose(async () => {
              await services?.stop({ pluginIds: new Set([google.id]), strict: true });
            });
            release.resolve();
            await disposing;
          } else {
            release.resolve();
          }
          await overlap;
        }
        await waking;
        let nativeRequests: Array<{
          kind: string;
          model?: string;
          auth?: string;
          tools?: string[];
        }> = [];
        if (nativeDenied) {
          await expect(fs.stat(logPath)).rejects.toMatchObject({ code: "ENOENT" });
          expect(external).toHaveLength(1);
          expect(external[0]).toContain(":streamGenerateContent");
          expect(modelRequests).toEqual([
            { model: "gemini-2.5-flash", authOwner: "research", kind: "plan" },
          ]);
        } else if (native) {
          nativeRequests = (await fs.readFile(logPath, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          searches = nativeRequests.filter((request) => request.kind === "search").length;
          expect(nativeRequests.filter((request) => request.kind !== "permission")).toMatchObject([
            {
              kind: "search",
              model: "claude-opus-4-6",
              auth: "anthropic:resumed",
              tools: ["WebSearch"],
            },
          ]);
          expect(modelRequests).toEqual(
            ["plan", "extract", "audit"].map((kind) => ({
              model: "gemini-2.5-flash",
              authOwner: "research",
              kind,
            })),
          );
          expect(external.filter((url) => url.includes(":generateContent"))).toEqual([]);
          expect(external).toHaveLength(4);
          expect(
            nativeRequests
              .filter((request) => request.kind !== "permission")
              .map((request) => request.kind),
          ).toEqual(["search"]);
        }
        await expect.poll(async () => (await lookup.entries())[0]?.value.state).not.toBe("running");
        const final = (await lookup.entries())[0]?.value;
        assert.ok(final);
        expect(submits).toBe(portable ? 0 : 1);
        if (scenario === "public-context") {
          expect(siblingResults).toHaveLength(4);
          for (const result of siblingResults) {
            expect(result.status).toBe("rejected");
            if (result.status === "rejected") {
              expect(String(result.reason)).toContain("registered session-tool boundary");
            }
          }
          expect(borrowed).toHaveLength(1);
          const current = borrowed[0];
          assert.ok(current);
          expect(Object.keys(current).toSorted()).toEqual(["assertCurrent", "signal", "target"]);
          expect(Object.isFrozen(current)).toBe(true);
          expect(Object.isFrozen(current.target)).toBe(true);
          expect(Reflect.set(current, "assertCurrent", () => {})).toBe(false);
          expect(Reflect.set(current.target, "sessionKey", "agent:main:foreign-session")).toBe(
            false,
          );
          expect(() => current.assertCurrent()).toThrow();
        }
        if (scenario === "admission-snapshot") {
          expect(borrowed).toHaveLength(1);
        }
        if (portable) {
          if (multiAgent) {
            expect(modelRequests).toEqual(
              Array.from({ length: 3 }, () => ({
                model: "gemini-2.5-pro",
                authOwner: "research",
              })),
            );
          }
          expect(
            final.state,
            JSON.stringify({
              completions,
              searches,
              citationHeads,
              fetches,
              gaps: final.result?.gaps,
            }),
          ).toBe(expired || nativeDenied ? "partial" : "completed");
          expect(final.result).toMatchObject({
            engine: "portable",
            status: expired || nativeDenied ? "partial" : "completed",
          });
          if (native) {
            expect(final.result).toMatchObject({
              usage: {
                modelCalls: nativeDenied ? 1 : 3,
                searches: 1,
                fetches: nativeDenied ? 0 : 1,
              },
            });
          }
          expect(completions).toBe(expired || nativeDenied ? 1 : 3);
          expect(searches).toBe(web && !nativeDenied ? 1 : 0);
          expect(citationHeads).toBe(web && !native ? 1 : 0);
          expect(fetches).toBe((web && !nativeDenied) || expired ? 1 : 0);
          expect(publications).toBe(1);
          if (!expired && !nativeDenied) {
            expect(final.result?.report).toContain(sourceText);
          }
          if (native && !nativeDenied) {
            expect(final.result).toMatchObject({
              gaps: [],
              route: { model: "google/gemini-2.5-flash", runtime: "isolated-agent-runtime" },
              findings: [
                {
                  statement: sourceText,
                  support: "model-supported",
                  evidence: [{ sourceId: "S1", quote: sourceText }],
                },
              ],
              sources: [{ id: "S1", url: sourceUrl }],
            });
          }
          if (nativeDenied) {
            expect(final.result?.gaps).toEqual(
              expect.arrayContaining([expect.stringContaining("Search unavailable")]),
            );
          }
          await services?.stop({ strict: true });
          await startServices();
          await clock.advanceBy(60_000);
          expect((await lookup.entries())[0]?.value).toEqual(final);
          if (nativeDenied) {
            await expect(fs.stat(logPath)).rejects.toMatchObject({ code: "ENOENT" });
            expect(external).toHaveLength(1);
          } else if (native) {
            expect(
              (await fs.readFile(logPath, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line)),
            ).toEqual(nativeRequests);
            expect(external).toHaveLength(4);
          }
          expect(completions).toBe(expired || nativeDenied ? 1 : 3);
          expect(searches).toBe(web && !nativeDenied ? 1 : 0);
          expect(citationHeads).toBe(web && !native ? 1 : 0);
          expect(fetches).toBe((web && !nativeDenied) || expired ? 1 : 0);
          expect(publications).toBe(1);
        } else if (scenario === "ambiguous") {
          expect(final.state).toBe("indeterminate");
          expect(polls).toBe(0);
          expect(publications).toBe(0);
        } else if (
          scenario === "reset-after-await" ||
          scenario === "delete-after-await" ||
          scenario === "provider-reload-after-await"
        ) {
          expect(final.result).toBeUndefined();
          expect(publications).toBe(0);
        } else {
          expect(final.state).toBe(scenario === "pending-cancel" ? "cancelled" : "completed");
          expect(publications).toBe(1);
          expect(final.publicationId).toBe(final.id);
          await services?.stop({ strict: true });
          await startServices();
          await clock.advanceBy(60_000);
          expect(submits).toBe(1);
          expect(publications).toBe(1);
          expect((await lookup.entries())[0]?.value).toEqual(final);
        }
      } finally {
        releaseWakeAdmission.resolve();
        release.resolve();
        await services?.stop();
        await sdkResources.close();
        await scheduler.stop();
        capabilitySpy?.mockRestore();
        captureSpy?.mockRestore();
        loaded?.retireGatewayRuntimeBindings();
        secondary?.close();
        resumedAuthority?.close();
        prepared.close();
        captured.release();
        projection.dispose();
        if (loaded) {
          await disposePluginRegistryInstances(loaded.pluginRegistry);
        }
        if (portable) {
          await resetPreparedModelRuntimeSnapshotsForTest();
        }
        network.mockRestore();
        sourceLoader.mockRestore();
        writeSpy.mockRestore();
        registerSpy.mockRestore();
        dns.mockRestore();
        resetPluginRuntimeStateForTest();
        clearPluginLoaderCache();
      }
    });
  },
);
