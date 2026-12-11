import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createMockPluginRegistry,
  runInHarnessToolAuthorityForTest,
  useProviderToolSchemaRuntimeForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import { createCodexAppServerAgentHarness } from "../../harness.js";
import { resolveCodexAppServerHomeDir } from "./auth-start-options.js";
import { CodexAppServerClient } from "./client.js";
import {
  resolveCodexSupervisionAppServerRuntimeOptions,
  type CodexPluginConfig,
} from "./config.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { getCodexInferenceThread, ownCodexInferenceClient } from "./inference-routing.js";
import { createCodexAppServerModelCatalog } from "./model-catalog.js";
import { buildCodexRuntimeModelParams } from "./model-runtime.js";
import { buildCodexAppServerConnectionFingerprint } from "./plugin-app-cache-key.js";
import { isJsonObject, type CodexGetAccountResponse, type JsonObject } from "./protocol.js";
import {
  bindProductionHarnessHostCapabilitiesForTest,
  createParams,
  createRuntimeDynamicTool,
  getMockRuntimeIdentity,
  mockCall,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
  turnStartResult,
} from "./run-attempt-test-harness.js";
import {
  testCodexAppServerBindingStore,
  writeCodexAppServerBinding,
} from "./session-binding.test-helpers.js";
import * as sharedClientModule from "./shared-client.js";
import {
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";
import {
  createRequestClientHarness,
  createCodexTestModel,
  createCodexTestOAuthProfile,
  stubCodexInferenceTransportEnv,
} from "./test-support.js";
import { codexDynamicToolsFingerprint } from "./thread-fingerprints.js";

const agentHarnessRuntimeMocks = vi.hoisted(() => ({ forceModelToolsUnsupported: false }));

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>();
  return {
    ...actual,
    supportsModelTools: (...args: Parameters<typeof actual.supportsModelTools>) =>
      agentHarnessRuntimeMocks.forceModelToolsUnsupported
        ? false
        : actual.supportsModelTools(...args),
    materializeRequesterScopedMcpToolsForHarnessRun: async () => undefined,
  };
});

setupRunAttemptTestHooks();
// Load real provider schema policy once; cold plugin discovery is not part of the turn budget.
useProviderToolSchemaRuntimeForTest(["codex"]);

type Send = (message: unknown) => void;
type NativeReply = (request: JsonObject, send: Send) => unknown;
const completedTurn = (threadId: string, turn: JsonObject) => ({
  method: "turn/completed",
  params: { threadId, turn: { id: "turn-1", status: "completed", items: [], ...turn } },
});
function nativeClient(
  codexHome: string,
  replies: Record<string, NativeReply>,
  afterResponse?: (method: string, request: JsonObject, send: Send) => void,
) {
  const requests: Array<{ method: string; params: unknown }> = [];
  const handlers: Record<string, NativeReply> = {
    initialize: () => ({
      userAgent: `codex-cli/${getMockRuntimeIdentity().serverVersion}`,
      codexHome,
    }),
    "configRequirements/read": () => ({ requirements: null }),
    "thread/unsubscribe": () => ({ status: "unsubscribed" }),
    ...replies,
  };
  const harness = createRequestClientHarness((method, id, requestParams, send) => {
    requests.push({ method, params: requestParams });
    const request = isJsonObject(requestParams) ? requestParams : {};
    send({ id, result: handlers[method]?.(request, send) ?? {} });
    afterResponse?.(method, request, send);
  });
  return { ...harness, requests };
}

describe("Codex native configuration", () => {
  it.each(["missing", "disabled"])(
    "refuses required-root execution before connection when host tools are %s",
    async (state) => {
      const params = createParams(path.join(tempDir, "session.jsonl"), tempDir);
      params.requireWorkspaceOnly = true;
      params.sessionRoot = tempDir;
      if (state === "missing") {
        Reflect.deleteProperty(params, "hostCapabilities");
      } else {
        params.disableTools = true;
      }
      const clientFactory = vi.fn();

      await expect(runCodexAppServerAttempt(params, { clientFactory })).rejects.toThrow(
        "requires an enabled host-mediated tool surface",
      );
      expect(clientFactory).not.toHaveBeenCalled();
    },
  );

  it.each([
    "allowed",
    "missing-account",
    "api-key-account",
    "missing-capability",
    "different-program",
    "missing-metadata",
    "empty-metadata",
    "revoked-account",
    "replaced-account",
    "replaced-catalog",
  ] as const)(
    "checks explicit Blue access at the real native turn/start boundary (%s)",
    async (outcome) => {
      const params = createParams(path.join(tempDir, "access-boundary.jsonl"), tempDir, {
        provider: "openai",
      });
      params.agentDir = path.join(tempDir, "agent");
      params.authProfileId = "openai:access-boundary";
      params.authProfileStore.profiles[params.authProfileId] = {
        ...createCodexTestOAuthProfile("synthetic-access-account"),
        expires: Date.now() + 60 * 60 * 1_000,
      };
      params.modelId = "synthetic-access-model";
      params.model = { ...params.model, id: params.modelId };
      params.cyberAccessProgram = "daybreak_blue";
      const repaired = [
        "allowed",
        "api-key-account",
        "missing-capability",
        "different-program",
        "empty-metadata",
      ].includes(outcome);
      const expectedProgram =
        outcome === "missing-capability" || outcome === "empty-metadata"
          ? "standard"
          : ["different-program"].includes(outcome)
            ? "daybreakRed"
            : "daybreakBlue";
      params.thinkLevel = "high";
      params.fastMode = true;
      setCodexTestToolFactory(params, () => []);
      const previousToolsUnsupported = agentHarnessRuntimeMocks.forceModelToolsUnsupported;
      agentHarnessRuntimeMocks.forceModelToolsUnsupported = true;
      const native = {
        ...threadStartResult("thread-access", { cwd: tempDir }),
        model: params.modelId,
      };
      let account: CodexGetAccountResponse["account"] = {
        type: "chatgpt",
        email: "first-account@example.test",
        planType: "team",
      };
      let catalogMutation: Promise<unknown> | undefined;
      let accessAccountRead = false;
      let prepared = false;
      let revisionBeforeEffect: number | undefined;
      const transport = nativeClient(resolveCodexAppServerHomeDir(params.agentDir), {
        "config/read": () => ({ config: {}, origins: {}, layers: [] }),
        "account/login/start": () => ({ type: "chatgptAuthTokens" }),
        "account/read": () => {
          // Startup can inspect the bridged account. Only the explicit Access
          // check follows thread preparation, so these controls reach that owner.
          if (prepared) {
            accessAccountRead = true;
            if (outcome === "missing-account") {
              account = null;
            } else if (outcome === "api-key-account") {
              account = { type: "apiKey" };
            }
          }
          return { account, requiresOpenaiAuth: true };
        },
        "model/list": () => ({
          data: [
            {
              id: params.modelId,
              model: params.modelId,
              displayName: "Synthetic Access model",
              description: "Synthetic Access model",
              hidden: false,
              isDefault: true,
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [],
              ...(outcome === "missing-metadata"
                ? {}
                : {
                    availableAccessPrograms: {
                      cyber:
                        outcome === "empty-metadata"
                          ? []
                          : outcome === "missing-capability"
                            ? ["standard"]
                            : outcome === "different-program"
                              ? ["standard", "daybreakRed"]
                              : ["standard", "daybreakBlue"],
                    },
                  }),
            },
          ],
          nextCursor: null,
        }),
        "thread/start": () => {
          prepared = true;
          return native;
        },
        "thread/read": () => ({ thread: native.thread }),
        "thread/backgroundTerminals/list": () => ({ data: [], nextCursor: null }),
        "turn/start": () => turnStartResult("turn-access"),
      });
      // Only process startup and the daemon's external stdio I/O are fixtures.
      // Keep the production client, catalog decoder, admission and physical writer.
      vi.spyOn(CodexAppServerClient, "start").mockResolvedValue(transport.client);
      ownCodexInferenceClient(transport.client);
      params.onAgentEvent = (event) => {
        if (event.stream !== "codex_app_server.lifecycle" || event.data.phase !== "turn_starting") {
          return;
        }
        // This observer runs after account/catalog preparation and immediately
        // before turn/start enters its awaited native-policy admission.
        revisionBeforeEffect = transport.client.getModelCatalogRevision();
        if (outcome === "revoked-account" || outcome === "replaced-account") {
          account =
            outcome === "revoked-account"
              ? null
              : { type: "chatgpt", email: "replacement-account@example.test", planType: "plus" };
          transport.send({
            method: "account/updated",
            params: {
              authMode: outcome === "revoked-account" ? null : "chatgpt",
              planType: outcome === "revoked-account" ? null : "plus",
            },
          });
        } else if (outcome === "replaced-catalog") {
          // A real config mutation invalidates the physical client's catalog
          // generation before its synthetic daemon response is consumed.
          catalogMutation = transport.client.request("config/value/write", {
            keyPath: "model_catalog_json",
            value: "synthetic-replacement-catalog.json",
            mergeStrategy: "replace",
          });
        }
      };
      const abortController = new AbortController();
      params.abortSignal = abortController.signal;
      // Cold preparation is not part of this test's logical execution deadline.
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const run = runCodexAppServerAttempt(params);
      try {
        if (repaired) {
          await run.waitForTurnAccepted();
          transport.send(
            completedTurn("thread-access", {
              id: "turn-access",
              items: [{ type: "agentMessage", id: "answer", text: "Synthetic Blue reply" }],
            }),
          );
          await expect(run).resolves.toMatchObject({
            terminal: { kind: "ok" },
            assistantTexts: ["Synthetic Blue reply"],
            cyberAccessProgramFallback:
              expectedProgram === "daybreakBlue"
                ? undefined
                : {
                    previous: "daybreak_blue",
                    program: expectedProgram === "daybreakRed" ? "daybreak_red" : "standard",
                  },
            cyberAccessProgram:
              expectedProgram === "daybreakBlue"
                ? "daybreak_blue"
                : expectedProgram === "daybreakRed"
                  ? "daybreak_red"
                  : "standard",
          });
        } else {
          await expect(run).rejects.toThrow(
            outcome === "missing-account"
              ? "requires an authenticated OpenAI account"
              : outcome === "missing-metadata"
                ? "not advertised for the current account and model"
                : "Codex account changed while preparing the access program",
          );
        }
        await catalogMutation;
        expect(accessAccountRead).toBe(true);
        const turns = transport.writes
          .map((line) => JSON.parse(line) as { method: string; params: unknown })
          .filter(({ method }) => method === "turn/start");
        if (repaired) {
          expect(turns).toEqual([
            {
              id: expect.any(Number),
              method: "turn/start",
              params: expect.objectContaining({
                model: "synthetic-access-model",
                cyberAccessProgram: expectedProgram,
                effort: "high",
                serviceTier: "priority",
              }),
            },
          ]);
        } else {
          expect(turns).toEqual([]);
        }
        const lateChange =
          outcome === "revoked-account" ||
          outcome === "replaced-account" ||
          outcome === "replaced-catalog";
        expect(revisionBeforeEffect !== undefined).toBe(repaired || lateChange);
        if (lateChange) {
          expect(transport.client.getModelCatalogRevision()).toBeGreaterThan(revisionBeforeEffect!);
        }
      } finally {
        abortController.abort("test_cleanup");
        await run.catch(() => undefined);
        await transport.client.closeAndWait();
        agentHarnessRuntimeMocks.forceModelToolsUnsupported = previousToolsUnsupported;
      }
    },
  );

  it("retains admitted model authority during a same-model Access retry", async () => {
    stubCodexInferenceTransportEnv();
    const catalogModel = "catalog-primary";
    const runtimeModel = "native-primary";
    const operatorSource = {
      profileId: "restricted-retry-fixture",
      scopes: ["operator.write"],
      modelPolicy: {
        models: [{ provider: "openai", model: catalogModel }],
        allows: (ref: { provider: string; model: string }) =>
          ref.provider === "openai" && ref.model === catalogModel,
      },
    };
    const params = createParams(path.join(tempDir, "session.jsonl"), tempDir, {
      provider: "openai",
    });
    params.agentDir = path.join(tempDir, "agent");
    params.authProfileId = "openai:retry-policy";
    params.authProfileStore.profiles[params.authProfileId] = {
      ...createCodexTestOAuthProfile("synthetic-account"),
      expires: Date.now() + 60 * 60 * 1_000,
    };
    params.modelId = catalogModel;
    params.model = {
      ...params.model,
      id: catalogModel,
      params: buildCodexRuntimeModelParams(catalogModel, runtimeModel),
    };
    setCodexTestToolFactory(params, () => []);
    agentHarnessRuntimeMocks.forceModelToolsUnsupported = true;
    await attachSqliteSessionTarget(
      params,
      path.join(tempDir, "retry-model-policy.sqlite"),
      params.sessionId,
    );
    const closeHost = await bindProductionHarnessHostCapabilitiesForTest(params, operatorSource);
    const abortController = new AbortController();
    params.abortSignal = abortController.signal;
    const primaryStarted = createDeferred<void>();
    const retryStarted = createDeferred<void>();
    const turnModels: unknown[] = [];
    let nativeResponse = threadStartResult("thread-policy", { cwd: tempDir });
    const startThread: NativeReply = (request, send) => {
      if (typeof request.model !== "string") {
        throw new Error("Expected the selected native model in the thread request");
      }
      nativeResponse = { ...nativeResponse, model: request.model };
      send({
        method: "thread/status/changed",
        params: { threadId: "thread-policy", status: { type: "notLoaded" } },
      });
      return nativeResponse;
    };
    const transport = nativeClient(
      resolveCodexAppServerHomeDir(params.agentDir),
      {
        "config/read": () => ({ config: {}, origins: {}, layers: [] }),
        "account/login/start": () => ({ type: "chatgptAuthTokens" }),
        "account/read": () => ({
          account: { type: "chatgpt", email: "synthetic@example.test", planType: "team" },
          requiresOpenaiAuth: true,
        }),
        "model/list": () => ({
          data: [
            {
              id: runtimeModel,
              model: runtimeModel,
              displayName: "Fixture",
              description: "Fixture",
              hidden: false,
              isDefault: true,
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [],
              availableAccessPrograms: { cyber: ["standard", "daybreakBlue"] },
            },
          ],
          nextCursor: null,
        }),
        "thread/read": () => ({ thread: nativeResponse.thread }),
        "thread/start": startThread,
        "thread/resume": startThread,
        "turn/start": (request) => {
          turnModels.push(request.model);
          return turnStartResult(`turn-${turnModels.length}`);
        },
        "thread/backgroundTerminals/list": () => ({ data: [], nextCursor: null }),
      },
      (method, request, send) => {
        if (method === "turn/start") {
          (turnModels.length === 1 ? primaryStarted : retryStarted).resolve();
        } else if (method === "turn/interrupt") {
          assert(request.turnId !== undefined, "interrupt must carry a turn id");
          send(
            completedTurn("thread-policy", {
              id: request.turnId,
              status: "interrupted",
            }),
          );
        }
      },
    );
    // The controlled stdio fixture represents the managed process returned by startup.
    ownCodexInferenceClient(transport.client);
    vi.spyOn(CodexAppServerClient, "start").mockResolvedValue(transport.client);
    const harness = createCodexAppServerAgentHarness({
      bindingStore: testCodexAppServerBindingStore,
      pluginConfig: {
        appServer: {
          command: process.execPath,
          args: ["app-server"],
          homeScope: "agent",
          cyberFailover: { mode: "auto" },
        },
      },
    });
    assert(
      typeof harness.runAttempt === "function",
      "Registered Codex harness must support run attempts",
    );
    // Model policy owns this proof; cold preparation must not spend its logical clock.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const runAttempt = harness.runAttempt.bind(harness);
    const run = runInHarnessToolAuthorityForTest(params, "codex", runAttempt);
    const settled = run.then(
      () => false,
      () => false,
    );
    try {
      await Promise.race([primaryStarted.promise, run]);
      expect(turnModels).toEqual([runtimeModel]);
      expect(getCodexInferenceThread(transport.client, "thread-policy")).toBeDefined();
      const error = { message: "Synthetic provider refusal", codexErrorInfo: "cyberPolicy" };
      transport.send({
        method: "error",
        params: { threadId: "thread-policy", turnId: "turn-1", error, willRetry: false },
      });
      transport.send(completedTurn("thread-policy", { status: "failed", error }));
      const retried = await Promise.race([retryStarted.promise.then(() => true), settled]);
      if (retried) {
        transport.send(
          completedTurn("thread-policy", {
            id: "turn-2",
            items: [{ type: "agentMessage", id: "retry-answer", text: "Synthetic retry reply" }],
          }),
        );
      }
      expect(retried).toBe(true);
      expect(turnModels).toEqual([runtimeModel, runtimeModel]);
      expect(
        transport.requests
          .filter(({ method }) => method === "turn/start")
          .map(({ params: request }) =>
            isJsonObject(request) ? request.cyberAccessProgram : undefined,
          ),
      ).toEqual([undefined, "daybreakBlue"]);
      await expect(run).resolves.toMatchObject({ terminal: { kind: "ok" } });
      expect(params).toMatchObject({ modelId: catalogModel, model: { id: catalogModel } });
      const transcript = await readTranscriptMessagesByIdentity(params);
      expect(transcript.filter((message) => message.role === "user")).toHaveLength(1);
    } finally {
      abortController.abort("test_cleanup");
      await run.catch(() => undefined);
      closeHost();
      await harness.dispose?.();
      await transport.client.closeAndWait();
    }
  });

  it.each<{
    transport: "stdio" | "websocket" | "unix";
    hasAnswer: boolean;
    nativeProvider: string;
    configuredProvider?: string;
    modelPolicyAction?: "deny";
    access?:
      | "standard-to-red"
      | "permitted-standard"
      | "no-permitted-choice"
      | "changed-account"
      | "preserve-blue"
      | "provider-standard";
  }>([
    { transport: "stdio", hasAnswer: false, nativeProvider: "openai" },
    { transport: "websocket", hasAnswer: false, nativeProvider: "openai" },
    { transport: "unix", hasAnswer: true, nativeProvider: "copilot", configuredProvider: "openai" },
    // Earlier releases recorded disabled search for custom native providers.
    { transport: "stdio", hasAnswer: true, nativeProvider: "copilot" },
    { transport: "stdio", hasAnswer: true, nativeProvider: "openai", modelPolicyAction: "deny" },
    { transport: "unix", hasAnswer: true, nativeProvider: "openai", access: "standard-to-red" },
    { transport: "unix", hasAnswer: true, nativeProvider: "openai", access: "permitted-standard" },
    { transport: "unix", hasAnswer: true, nativeProvider: "openai", access: "no-permitted-choice" },
    { transport: "unix", hasAnswer: true, nativeProvider: "openai", access: "changed-account" },
    { transport: "unix", hasAnswer: true, nativeProvider: "openai", access: "preserve-blue" },
    { transport: "unix", hasAnswer: true, nativeProvider: "copilot", access: "provider-standard" },
  ])(
    "preserves supervised native model and transport/home guards over $transport (answer: $hasAnswer, provider: $nativeProvider, configured: $configuredProvider, model policy: $modelPolicyAction, access: $access)",
    async ({
      transport,
      hasAnswer,
      nativeProvider,
      configuredProvider = nativeProvider,
      modelPolicyAction,
      access,
    }) => {
      const nativeSearchEnabled =
        nativeProvider === "copilot" || configuredProvider !== nativeProvider;
      const runtimeSelection = { provider: nativeProvider, model: "synthetic-native-model" };
      const expectedAccess =
        access === "standard-to-red"
          ? "daybreak_red"
          : access === "preserve-blue"
            ? "daybreak_blue"
            : "standard";
      const approvalsReviewer =
        nativeProvider === "openai" && configuredProvider === nativeProvider
          ? "auto_review"
          : "user";
      const sessionFile = path.join(tempDir, "session.jsonl");
      const workspaceDir = path.join(tempDir, "workspace");
      const agentDir = path.join(tempDir, "agent");
      const beforePromptBuild = vi.fn(() => undefined);
      initializeGlobalHookRunner(
        createMockPluginRegistry([{ hookName: "before_prompt_build", handler: beforePromptBuild }]),
      );
      const codexHome = path.join(tempDir, "review-codex-home");
      vi.stubEnv("CODEX_HOME", codexHome);
      const rolloutPath = path.join(codexHome, "sessions", "thread-existing.jsonl");
      await fs.mkdir(path.dirname(rolloutPath), { recursive: true });
      await fs.writeFile(
        rolloutPath,
        JSON.stringify({
          type: "session_meta",
          payload: { id: "thread-existing", model_provider: nativeProvider },
        }) + "\n",
      );
      const pluginConfig = {
        appServer: {
          mode: "guardian",
          command: process.execPath,
          args: ["app-server"],
          transport,
          ...(transport === "websocket" ? { url: "ws://127.0.0.1:8123" } : {}),
          ...(transport === "unix" ? { url: "unix:///tmp/synthetic-codex.sock" } : {}),
        },
        supervision: { enabled: true },
      } satisfies CodexPluginConfig;
      await writeCodexAppServerBinding(sessionFile, {
        threadId: "thread-existing",
        cwd: workspaceDir,
        historyCoveredThrough: new Date().toISOString(),
        webSearchThreadConfigFingerprint: JSON.stringify({
          "features.standalone_web_search": false,
          web_search: nativeSearchEnabled && transport === "unix" ? "cached" : "disabled",
        }),
        connectionScope: "supervision",
        supervisionSourceThreadId: "thread-existing",
        model: "gpt-5.5",
        modelProvider: nativeProvider,
        preserveNativeModel: true,
        conversationSourceTransferComplete: true,
        dynamicToolsFingerprint: codexDynamicToolsFingerprint([]),
        rolloutPath,
        appServerRuntimeFingerprint: buildCodexAppServerConnectionFingerprint(
          resolveCodexSupervisionAppServerRuntimeOptions({ pluginConfig }),
          agentDir,
        ),
      });
      const nativeResponse = {
        ...threadStartResult("thread-existing", { cwd: workspaceDir }),
        model: runtimeSelection.model,
        modelProvider: nativeProvider,
        approvalsReviewer,
        serviceTier: "priority",
      };
      const turnStarted = createDeferred<void>();
      let warmedCatalog = false;
      const harness = nativeClient(codexHome, {
        "account/read": () => ({
          account: {
            type: "chatgpt",
            email:
              access === "changed-account" && warmedCatalog
                ? "replacement@example.test"
                : "synthetic@example.test",
            planType: "team",
          },
          requiresOpenaiAuth: true,
        }),
        "model/list": () => ({
          data: [
            {
              id: "synthetic-catalog-alias",
              model: runtimeSelection.model,
              displayName: "Synthetic native model",
              description: "Synthetic native model",
              hidden: false,
              isDefault: true,
              defaultReasoningEffort: "medium",
              supportedReasoningEfforts: [],
              availableAccessPrograms: {
                cyber:
                  access === "preserve-blue"
                    ? ["standard", "daybreakBlue"]
                    : access === "permitted-standard"
                      ? ["standard", "daybreakRed"]
                      : ["daybreakRed"],
              },
            },
          ],
          nextCursor: null,
        }),
        "config/read": () => ({ config: { model_provider: configuredProvider }, origins: {} }),
        "modelProvider/capabilities/read": () => ({ webSearch: true }),
        "thread/read": () => ({ thread: { ...nativeResponse.thread, path: rolloutPath } }),
        "thread/resume": (_request, send) => {
          // Native resume tears down an idle, unsubscribed thread before applying overrides.
          // A successful response alone cannot prove that its configuration changed.
          send({
            method: "thread/status/changed",
            params: { threadId: "thread-existing", status: { type: "notLoaded" } },
          });
          return nativeResponse;
        },
        "turn/start": () => {
          turnStarted.resolve();
          return turnStartResult();
        },
      });
      const { requests } = harness;
      const start = vi.spyOn(CodexAppServerClient, "start").mockResolvedValue(harness.client);
      const catalog = createCodexAppServerModelCatalog("codex");
      const clientFactory = vi.fn(
        async (
          ...args: Parameters<typeof sharedClientModule.getLeasedSharedCodexAppServerClient>
        ) => {
          const client = await sharedClientModule.getLeasedSharedCodexAppServerClient(...args);
          if (access && !warmedCatalog) {
            await catalog.load(
              { config: {}, agentId: "main", agentDir, workspaceDir },
              { appServer: { ...pluginConfig.appServer, homeScope: "user" } },
            );
            warmedCatalog = true;
          }
          return client;
        },
      );

      // This test owns review-policy projection, not requester-scoped MCP discovery.
      agentHarnessRuntimeMocks.forceModelToolsUnsupported = !nativeSearchEnabled;
      const params = createParams(sessionFile, workspaceDir);
      setCodexTestToolFactory(params, () =>
        nativeSearchEnabled ? [createRuntimeDynamicTool("web_search")] : [],
      );
      const modelRevocation = new AbortController();
      const releaseModelExecution = vi.fn();
      const bindModelExecution = vi.fn<
        NonNullable<typeof params.hostCapabilities.bindModelExecution>
      >((model) => {
        expect(model).toEqual({ ...runtimeSelection, cyberAccessProgram: expectedAccess });
        if (modelPolicyAction === "deny") {
          throw new Error("operator role cannot use this model");
        }
        return {
          signal: modelRevocation.signal,
          assertCurrent: () => modelRevocation.signal.throwIfAborted(),
          release: releaseModelExecution,
        };
      });
      params.hostCapabilities = {
        ...params.hostCapabilities,
        bindModelExecution,
        ...(access
          ? {
              cyberAccessPrograms:
                access === "standard-to-red"
                  ? (["standard", "daybreak_red"] as const)
                  : (["standard", "daybreak_blue"] as const),
            }
          : {}),
      };
      if (access) {
        params.cyberAccessProgram =
          access === "permitted-standard" ||
          access === "preserve-blue" ||
          access === "provider-standard"
            ? "daybreak_blue"
            : "standard";
      }
      params.registerPluginRuntimeRefreshConsumer = vi.fn();
      params.agentDir = agentDir;
      params.provider = "anthropic";
      params.modelId = "claude-opus-4-6";
      params.model = createCodexTestModel("anthropic");
      params.fastMode = true;
      setCodexTestModelSupportsTools(params, nativeSearchEnabled);
      params.config = {
        ...params.config,
        tools: {
          ...params.config?.tools,
          exec: { mode: configuredProvider === nativeProvider ? "auto" : "ask" },
          ...(nativeSearchEnabled ? { web: { search: { enabled: true } } } : {}),
        },
      };
      if (nativeSearchEnabled) {
        params.preparedWebSearchPolicy = {
          allowed: true,
          persistentAllowed: true,
        };
      }
      // Keep the existing attempt budget on the clock owned by this protocol fixture.
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const run = runCodexAppServerAttempt(params, {
        pluginConfig,
        clientFactory,
      });
      try {
        if (transport === "websocket") {
          await expect(run).rejects.toThrow(
            "original verified local binding and selected native connection",
          );
          expect(
            requests.some(({ method }) => method === "thread/resume" || method === "turn/start"),
          ).toBe(false);
          return;
        }
        if (access === "no-permitted-choice") {
          await expect(run).rejects.toThrow("supports Daybreak Red only");
          expect(requests.some(({ method }) => method === "turn/start")).toBe(false);
          return;
        }
        if (modelPolicyAction === "deny") {
          await expect(run).rejects.toThrow("operator role cannot use this model");
          expect(bindModelExecution).toHaveBeenCalledOnce();
          expect(requests.some(({ method }) => method === "turn/start")).toBe(false);
          return;
        }
        await Promise.race([
          turnStarted.promise,
          run.then((result) => {
            throw new Error("Codex attempt ended before turn/start", { cause: result });
          }),
        ]);
        harness.send(
          completedTurn("thread-existing", {
            items: hasAnswer
              ? [{ type: "agentMessage", id: "native-answer", text: "native answer" }]
              : [],
          }),
        );
        const result = await run;
        expect(bindModelExecution).toHaveBeenCalledOnce();
        expect(releaseModelExecution).toHaveBeenCalledOnce();
        expect(result.terminal).toEqual({ kind: "ok" });
        if (access) {
          expect(result.assistantTexts).toEqual(["native answer"]);
          expect(result.cyberAccessProgram).toBe(expectedAccess);
          expect(requests.filter(({ method }) => method === "model/list")).toHaveLength(1);
          expect(requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
            cyberAccessProgram:
              access === "standard-to-red"
                ? "daybreakRed"
                : access === "preserve-blue"
                  ? "daybreakBlue"
                  : "standard",
          });
        }
        expect(params.registerPluginRuntimeRefreshConsumer).not.toHaveBeenCalled();
        expect(beforePromptBuild).toHaveBeenCalled();
        for (let index = 0; index < beforePromptBuild.mock.calls.length; index += 1) {
          const context = mockCall(beforePromptBuild, "before_prompt_build", index)[1];
          expect(context).not.toHaveProperty("modelProviderId");
          expect(context).not.toHaveProperty("modelId");
        }
        expect(result.runtimeModelSelection).toEqual(runtimeSelection);
        if (hasAnswer) {
          expect(result.currentAttemptAssistant).toMatchObject(runtimeSelection);
        }
        expect(requests.filter(({ method }) => method === "turn/start")).toHaveLength(1);
      } finally {
        catalog.dispose();
        start.mockRestore();
        await harness.client.closeAndWait();
      }
      expect(clientFactory).toHaveBeenCalledWith(
        expect.objectContaining({
          authProfileId: null,
          startOptions: expect.objectContaining({ homeScope: "user" }),
        }),
      );
      const requestParams = (method: string) =>
        requests.find((request) => request.method === method)?.params;
      for (const method of ["thread/resume", "turn/start"]) {
        const nativeParams = requestParams(method);
        expect(nativeParams).not.toHaveProperty("model");
        expect(nativeParams).not.toHaveProperty("modelProvider");
        expect(nativeParams).toMatchObject({ approvalsReviewer, serviceTier: "priority" });
      }
      if (nativeSearchEnabled) {
        expect(requestParams("thread/resume")).toMatchObject({
          config: { web_search: transport === "unix" ? "cached" : "disabled" },
        });
        expect(requests.some(({ method }) => method === "thread/start")).toBe(false);
      }
    },
  );
});
