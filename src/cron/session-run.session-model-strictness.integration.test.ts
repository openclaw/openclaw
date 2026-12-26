import fs from "node:fs/promises";
import { getAiTransportHost } from "@openclaw/ai";
import { cleanupSessionResources } from "@openclaw/ai/internal/runtime";
import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isCompactionSummaryRequest } from "../../test/helpers/compaction-summary-request.js";
import { installPrivateUpdateHandoffStore } from "../../test/helpers/private-update-handoff-store.js";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { disposeAllSessionMcpRuntimes } from "../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agents/agent-bundle-mcp-manager.test-support.js";
import { providerResponse } from "../agents/embedded-agent-runner.wire.test-support.js";
import * as environment from "../agents/harness/execution-environment.js";
import * as harnessSelection from "../agents/harness/selection.js";
import { modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { checkpointText } from "../agents/sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../agents/tool-fs-policy.js";
import { createDefaultDeps } from "../cli/deps.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import "../llm/ai-transport-host.js";
import { diffConfigPaths } from "../gateway/config-diff.js";
import { buildGatewayReloadPlan } from "../gateway/config-reload-plan.js";
import { refreshSessionPatchQueuedSelection } from "../gateway/server-methods/sessions-patch-model-selection.js";
import { createHotReloadHandlerTestParams } from "../gateway/server-reload-handlers.config.test-support.js";
import { createGatewayReloadHandlers } from "../gateway/server-reload-hot.js";
import { registerInternalHook, unregisterInternalHook } from "../hooks/internal-hooks.js";
import * as globalHooks from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import {
  requireActivePluginChannelRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  captureSessionTarget,
  closeSessionControllerAdmission,
} from "../sessions/session-controller.lifecycle.js";
import { resetSessionControllerStateForTest } from "../sessions/session-lifecycle-admission.test-support.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import { createCronAgentWatchdog } from "./service/agent-watchdog.js";
import { runCronSessionTurn } from "./session-run.js";
import type { CronStoredJob } from "./types.js";

const admission = vi.hoisted(() => ({
  beforeOperation: undefined as (() => () => void) | undefined,
  beforeTargetPreparation: undefined as
    | ((assertCurrent: (() => void) | undefined) => void | Promise<void>)
    | undefined,
  onEnqueued: undefined as ((sessionKey: string) => void) | undefined,
  whileQueuedAdmissionWaits: undefined as ((sessionKey: string) => Promise<void>) | undefined,
}));

vi.mock("../auto-reply/reply/queue/enqueue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auto-reply/reply/queue/enqueue.js")>();
  return {
    ...actual,
    enqueueFollowupRun: (...args: Parameters<typeof actual.enqueueFollowupRun>) => {
      const enqueued = actual.enqueueFollowupRun(...args);
      if (enqueued) {
        admission.onEnqueued?.(args[0]);
      }
      return enqueued;
    },
  };
});

vi.mock("../auto-reply/reply/reply-turn-admission.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../auto-reply/reply/reply-turn-admission.js")>();
  return {
    ...actual,
    admitReplyTurn: async (...args: Parameters<typeof actual.admitReplyTurn>) => {
      const write = args[0].captureRunSelection ? admission.whileQueuedAdmissionWaits : undefined;
      if (write) {
        admission.whileQueuedAdmissionWaits = undefined;
        await write(args[0].sessionKey);
      }
      return await actual.admitReplyTurn(...args);
    },
  };
});

vi.mock("../sessions/session-controller.js", async (original) => {
  const actual = await original<typeof import("../sessions/session-controller.js")>();
  return {
    ...actual,
    createReplyOperation: (...args: Parameters<typeof actual.createReplyOperation>) => {
      const block = admission.beforeOperation;
      admission.beforeOperation = undefined;
      const release = block?.();
      try {
        return actual.createReplyOperation(...args);
      } finally {
        release?.();
      }
    },
  };
});

vi.mock(
  "../agents/embedded-agent-runner/run/attempt-transcript-lifecycle-prepare.js",
  async (original) => {
    const actual =
      await original<
        typeof import("../agents/embedded-agent-runner/run/attempt-transcript-lifecycle-prepare.js")
      >();
    return {
      ...actual,
      prepareEmbeddedAttemptTranscriptLifecycle: async (
        ...args: Parameters<typeof actual.prepareEmbeddedAttemptTranscriptLifecycle>
      ) => {
        await admission.beforeTargetPreparation?.(
          args[0].attempt.preparedSessionTarget?.assertCurrent,
        );
        return actual.prepareEmbeddedAttemptTranscriptLifecycle(...args);
      },
    };
  },
);

await Promise.all([
  import("../auto-reply/dispatch.js"),
  import("../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

const providerUrls = {
  pinned: "http://127.0.0.1:11434/v1",
  primary: "http://127.0.0.1:11435/v1",
  fallback: "http://127.0.0.1:11436/v1",
  jobfallback: "http://127.0.0.1:11437/v1",
} as const;

const namedSessionKey = "agent:main:scheduled-pin";

function completedResponse(model: string, text = "answered"): Response {
  return providerResponse({
    api: "openai-responses",
    model,
    id: "resp_synthetic",
    messageId: "msg_synthetic",
    text,
    calls: [],
  }).response;
}

function stubProvider(baseUrl: string, model: string) {
  return {
    api: "openai-responses" as const,
    baseUrl,
    agentRuntime: { id: "openclaw" },
    models: [modelDefinition(model, { reasoning: false, contextWindow: 128_000, maxTokens: 1024 })],
  };
}

beforeEach(bindSessionMcpRuntimeTestScheduler);

afterEach(async () => {
  admission.beforeOperation = undefined;
  admission.beforeTargetPreparation = undefined;
  admission.onEnqueued = undefined;
  admission.whileQueuedAdmissionWaits = undefined;
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  resetSessionControllerStateForTest();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

describe("stored session model selections in scheduled session turns", () => {
  const invalidApiKeyMessage =
    "The model provider rejected your API key. Check or replace the key OpenClaw uses.";

  const userSelection = { modelOverrideSource: "user" } as const;
  const pinned = { provider: "pinned", model: "model-x" };
  const primary = { provider: "primary", model: "model-a" };
  const a = ["primary/model-a"];
  const policyCases = [
    ["unrelated", "ok", a, 1, 0],
    ["logging-only", "ok", a, 1, 0],
    ["unrelated-mcp", "ok", a, 1, 0],
    ["unrelated-mcp-hook", "ok", a, 1, 1],
    ["unrelated-model-provider", "ok", a, 1, 0],
    ["provider-setup-sequence", "ok", a, 1, 0],
    ["selected-model-denied", "error", [], 1, 0],
    ["policy", "ok", a, 2, 0],
    ["in-place-policy", "ok", a, 2, 0],
    ["other-agent", "ok", a, 1, 0],
    ["unrelated-auth", "ok", a, 1, 0],
    ["provider-auth", "ok", a, 2, 0],
    ["unrelated-auth-hook", "ok", a, 1, 1],
    ["provider-auth-hook", "ok", a, 1, 1],
    ["fallback-auth", "ok", ["primary/model-a", "fallback/model-b"], 2, 0],
    ["agent-policy", "ok", a, 2, 0],
    ["channel-defaults", "ok", a, 2, 0],
    ["bootstrap-effect", "ok", a, 1, 1],
    ["hook-effect", "ok", a, 1, 1],
    ["model-hook-effect", "ok", a, 1, 1],
    ["revoked", "error", [], 1, 0],
    ["cancelled", "error", [], 1, 0],
    ["unknown-effect", "ok", a, 1, 0],
    ["text-only", "error", [], 1, 0],
  ] as const;
  const workspaceCases = [
    ["default", undefined, ["fallback/model-b"]],
    ["shared", ["pinned/model-x", "fallback/model-b"], ["fallback/model-b"]],
    ["none", undefined, []],
    ["empty", [], []],
    ["locked", undefined, []],
    ["abort", undefined, []],
    ["compatible", undefined, ["primary/model-a"]],
    ["selected", ["fallback/model-b"], ["fallback/model-b"]],
  ] as const;
  async function runWithFailingPinnedModel(params: {
    workspace?: (typeof workspaceCases)[number][0];
    reload?: (typeof policyCases)[number][0];
    preflightCompactionWatchdog?: true;
    storedSelection?: Pick<SessionEntry, "modelOverrideSource">;
    target?: "main" | "session";
    payload?: { model?: string; fallbacks?: string[] };
    payloadKind?: "systemEvent";
    storedPin?: { provider: string; model: string } | null;
    defaultPrimary?: string;
    modelAllow?: string[];
    retargetWhileAdmitting?: { pin: { provider: string; model: string } | null; blocked?: boolean };
  }) {
    return await withOpenClawTestState({ label: "cron-session-turn-model" }, async (state) => {
      installPrivateUpdateHandoffStore(state.root);
      const requests: string[] = [];
      const controller = new AbortController();
      const { workspace } = params;
      const host = "fixture-host";
      let hostPreflights = 0;
      const dispatch = state.statePath("host-dispatch");
      if (workspace) {
        await state.writeJson("host/openclaw.plugin.json", {
          id: host,
          activation: { onAgentHarnesses: [host] },
          configSchema: { type: "object" },
        });
        await state.writeText(
          "host/index.js",
          `module.exports = { id: "fixture-host", register(api) {
          api.registerAgentHarness({ id: "fixture-host", label: "Fixture", executionEnvironment: "host-only",
            supports: () => ({ supported: true }), async runAttempt() {
              await require("node:fs/promises").writeFile(${JSON.stringify(dispatch)}, "dispatched");
              throw new Error("Unexpected host dispatch");
            } });
        } };`,
        );
        const validate = environment.assertAgentHarnessExecutionEnvironment;
        vi.spyOn(environment, "assertAgentHarnessExecutionEnvironment").mockImplementation(
          async (harness, run) => {
            if (harness.id === host) {
              hostPreflights++;
              if (workspace === "abort") {
                controller.abort();
              }
            }
            return validate(harness, run);
          },
        );
      }
      const timeouts: string[] = [];
      let summaryRequests = 0;
      const watchdog = params.preflightCompactionWatchdog
        ? createCronAgentWatchdog({
            deferUntilRunner: true,
            jobTimeoutMs: 180_000,
            triggerTimeout: (reason) => {
              timeouts.push(reason);
              controller.abort(new Error(reason));
            },
          })
        : undefined;
      let revoked = false;
      let preparations = 0;
      let publications = 0;
      const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
      const effectPath = `${state.workspaceDir}/hook-effects.txt`;
      const effect = () => fs.appendFile(effectPath, "effect\n").then(() => undefined);
      using _ = {
        [Symbol.dispose]: () => unregisterInternalHook("agent:bootstrap", effect),
      };
      if (params.reload === "hook-effect" || params.reload === "model-hook-effect") {
        const hookName =
          params.reload === "hook-effect" ? "before_agent_reply" : "before_model_resolve";
        const registry = createMockPluginRegistry([{ hookName, handler: effect }]);
        setActivePluginRegistry(registry);
        globalHooks.initializeGlobalHookRunner(registry);
        if (params.reload === "hook-effect") {
          const hooks = globalHooks.ensureGlobalHookRunner();
          vi.spyOn(hooks, "hasHooks").mockImplementation((name) => name === "before_agent_reply");
          vi.spyOn(hooks, "runBeforeAgentReply").mockImplementation(effect);
        }
      }
      if (params.reload === "bootstrap-effect" || params.reload?.endsWith("-hook")) {
        registerInternalHook("agent:bootstrap", effect);
      }
      admission.beforeTargetPreparation = async (assertCurrent) => {
        preparations++;
        if (preparations !== 1 || !params.reload || params.reload === "unknown-effect") {
          return;
        }
        if (params.reload === "text-only") {
          throw new Error("Session event configuration changed; retry under the current policy");
        }
        if (hotReloadConfigs.length) {
          const handlers = createGatewayReloadHandlers(
            createHotReloadHandlerTestParams({
              scheduler: createTestGatewayScheduler(),
              deps: createDefaultDeps(),
              getPluginRegistry: requireActivePluginChannelRegistry,
              requestRecoveryRestart,
            }),
          );
          try {
            let previous = cfg;
            for (const config of hotReloadConfigs) {
              expect(
                await handlers.applyHotReload(
                  buildGatewayReloadPlan(diffConfigPaths(previous, config)),
                  config,
                  {
                    sourceConfig: config,
                    isCurrent: () => true,
                    publish: async (commit) => {
                      setRuntimeConfigSnapshot(config);
                      await commit();
                    },
                  },
                ),
              ).toBe("applied");
              publications++;
              expectDefined(assertCurrent, "prepared scheduled target")();
              previous = config;
            }
          } finally {
            handlers.stopRestartRetries();
          }
          return;
        }
        if (params.reload === "in-place-policy") {
          cfg.tools = next.tools;
          setRuntimeConfigSnapshot(cfg);
        } else {
          setRuntimeConfigSnapshot(next);
        }
        revoked = params.reload === "revoked";
        if (params.reload === "cancelled") {
          controller.abort();
        }
      };
      const activeTurn = params.retargetWhileAdmitting && {
        pin: params.retargetWhileAdmitting.pin,
        started: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
      };
      const providerFetch: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        if (request.method !== "POST" || !request.url.endsWith("/responses")) {
          throw new Error(`Unexpected external I/O in scheduled session fixture: ${request.url}`);
        }
        const raw = await request.text();
        const body = JSON.parse(raw) as { model?: string };
        const summary = isCompactionSummaryRequest(raw);
        if (params.preflightCompactionWatchdog && summary) {
          summaryRequests++;
          await vi.advanceTimersByTimeAsync(60_001);
        }
        const route = Object.entries(providerUrls).find(([, url]) =>
          request.url.startsWith(url),
        )?.[0];
        requests.push(`${route ?? "unknown"}/${body.model}`);
        if (params.reload === "unknown-effect") {
          setRuntimeConfigSnapshot(next);
        }
        if (activeTurn && requests.length === 1) {
          activeTurn.started.resolve();
          await activeTurn.release.promise;
        }
        if (route === "pinned" || (params.reload === "fallback-auth" && route === "primary")) {
          return Response.json(
            {
              error: {
                message: "Incorrect API key provided.",
                type: "invalid_request_error",
                code: "invalid_api_key",
              },
            },
            { status: 401 },
          );
        }
        return completedResponse(body.model ?? "unknown", summary ? checkpointText() : undefined);
      };
      vi.spyOn(globalThis, "fetch").mockImplementation(providerFetch);
      vi.spyOn(getAiTransportHost(), "buildModelFetch").mockReturnValue(providerFetch);
      const routeParams = { agentRuntime: { id: "openclaw" }, params: { transport: "sse" } };
      const modelAllow =
        params.modelAllow ??
        (params.reload === "provider-setup-sequence" || params.reload === "selected-model-denied"
          ? ["primary/model-a"]
          : undefined);
      const cfg: OpenClawConfig = {
        agents: {
          entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
          defaults: {
            model: {
              primary: params.defaultPrimary ?? "primary/model-a",
              fallbacks: workspace === "none" ? undefined : ["fallback/model-b"],
            },
            ...(modelAllow ? { modelPolicy: { allow: modelAllow } } : {}),
            ...(params.preflightCompactionWatchdog
              ? { compaction: { keepRecentTokens: 2_000, memoryFlush: { enabled: false } } }
              : {}),
            models: Object.fromEntries(
              ["pinned/model-x", "primary/model-a", "fallback/model-b", "jobfallback/model-c"].map(
                (ref) => [
                  ref,
                  workspace &&
                  workspace !== "compatible" &&
                  (ref === "pinned/model-x" || ref === "primary/model-a")
                    ? { agentRuntime: { id: host } }
                    : routeParams,
                ],
              ),
            ),
          },
        },
        models: {
          mode: "replace",
          providers: {
            pinned: stubProvider(providerUrls.pinned, "model-x"),
            primary: stubProvider(providerUrls.primary, "model-a"),
            fallback: stubProvider(providerUrls.fallback, "model-b"),
            jobfallback: stubProvider(providerUrls.jobfallback, "model-c"),
            ...(params.reload === "unrelated-model-provider"
              ? { other: stubProvider("http://127.0.0.1:11438/v1", "model-other") }
              : {}),
          },
        },
        plugins: {
          allow: workspace ? ["openai", host] : ["openai"],
          slots: { memory: "none" },
          ...(workspace
            ? {
                load: { paths: [state.statePath("host/index.js")] },
                entries: { [host]: { enabled: true } },
              }
            : {}),
        },
        skills: { load: { watch: false } },
        tools: workspace ? { fs: { workspaceOnly: true } } : { deny: ["*"] },
        channels: { discord: { enabled: true, guilds: {} }, slack: { enabled: true } },
      };
      const next: OpenClawConfig = { ...cfg };
      const hotReloadConfigs: OpenClawConfig[] = [];
      if (params.reload === "logging-only") {
        hotReloadConfigs.push({ ...cfg, logging: { level: "debug" } });
      } else if (params.reload?.startsWith("unrelated-mcp")) {
        hotReloadConfigs.push({
          ...cfg,
          mcp: { servers: { sentry: { command: "unused-synthetic-server", enabled: false } } },
        });
      } else if (params.reload === "unrelated-model-provider") {
        hotReloadConfigs.push({
          ...cfg,
          models: {
            ...cfg.models,
            providers: {
              ...cfg.models?.providers,
              other: stubProvider("http://127.0.0.1:11439/v1", "model-other"),
            },
          },
        });
      } else if (
        params.reload === "provider-setup-sequence" ||
        params.reload === "selected-model-denied"
      ) {
        for (const email of [undefined, "first@example.test", "second@example.test"]) {
          hotReloadConfigs.push({
            ...cfg,
            auth: { profiles: { "other:manual": { provider: "other", mode: "api_key", email } } },
          });
        }
        hotReloadConfigs.push({
          ...hotReloadConfigs[2],
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              modelPolicy: {
                allow:
                  params.reload === "selected-model-denied"
                    ? ["other/model"]
                    : ["primary/model-a", "other/model"],
              },
            },
          },
        });
      }
      if (params.reload === "unrelated") {
        next.channels = {
          discord: {
            enabled: true,
            guilds: { synthetic: { channels: { other: { users: ["synthetic"] } } } },
          },
          slack: { enabled: true },
        };
      } else if (params.reload?.includes("auth")) {
        const provider = params.reload.startsWith("unrelated")
          ? "unrelated-provider"
          : params.reload === "fallback-auth"
            ? "fallback"
            : "primary";
        next.auth = { profiles: { [`${provider}:manual`]: { provider, mode: "api_key" } } };
      } else if (params.reload === "other-agent") {
        next.agents = {
          ...cfg.agents,
          entries: { ...cfg.agents?.entries, other: { tools: { deny: ["write"] } } },
        };
      } else if (params.reload === "agent-policy") {
        next.agents = {
          ...cfg.agents,
          entries: { main: { ...cfg.agents?.entries?.main, cwd: state.workspaceDir } },
        };
      } else if (params.reload === "channel-defaults") {
        next.channels = { ...cfg.channels, defaults: { groupPolicy: "disabled" } };
      } else {
        next.tools = { deny: ["write"] };
      }
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const sessionKey =
        params.target === "main"
          ? resolveAgentMainSessionKey({ cfg, agentId: "main" })
          : namedSessionKey;
      const stored: CronStoredJob = makeCronJob({
        id: "session-turn-model",
        agentId: "main",
        sessionTarget: params.target === "main" ? "main" : `session:${sessionKey}`,
        wakeMode: "now",
        delivery: { mode: "none" },
        payload:
          params.payloadKind === "systemEvent"
            ? { kind: "systemEvent", text: "Reply." }
            : { kind: "agentTurn", message: "Reply.", ...params.payload },
      });
      const conversation = {
        sessionId: "pinned-conversation",
        updatedAt: Date.now(),
        sessionStartedAt: Date.now(),
        ...(params.preflightCompactionWatchdog
          ? {
              totalTokens: 125_000,
              totalTokensFresh: true,
              totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
            }
          : {}),
      };
      using sessionResources = {
        [Symbol.dispose]: () => cleanupSessionResources(conversation.sessionId),
      };
      void sessionResources;
      const entryFor = (
        pin: { provider: string; model: string } | null,
        selection: Pick<SessionEntry, "modelOverrideSource"> = userSelection,
      ): SessionEntry => ({
        ...conversation,
        ...(pin ? { providerOverride: pin.provider, modelOverride: pin.model, ...selection } : {}),
      });
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        entryFor(
          params.storedPin === undefined ? pinned : params.storedPin,
          params.storedSelection,
        ),
      );
      if (params.preflightCompactionWatchdog) {
        const seed = await SessionManager.openAsync(
          {
            agentId: "main",
            sessionKey,
            sessionId: conversation.sessionId,
            storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: "main" }),
          },
          state.workspaceDir,
        );
        const triggerTokens = resolveCompactionThreshold({
          contextWindowTokens: 128_000,
          reserveTokensFloor: 0,
        });
        const detail = "Background detail. ";
        const detailRepeat = Math.ceil(((triggerTokens + 4_000) * 4) / 12 / detail.length);
        for (let turn = 0; turn < 12; turn++) {
          await seed.appendMessageAsync({
            role: "user",
            content: `Earlier question ${turn}. ${detail.repeat(detailRepeat)}`,
            timestamp: turn + 1,
          });
          await seed.appendMessageAsync(
            makeAssistantMessageFixture({
              provider: "primary",
              api: "openai-responses",
              model: "model-a",
              content: [{ type: "text", text: `Earlier answer ${turn}.` }],
            }),
          );
        }
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
        expectDefined(watchdog, "scheduled setup watchdog").start();
      }
      const activeJob: CronStoredJob = { ...stored, id: "active-turn", name: "Active turn" };
      const runTurn = (scheduled: CronStoredJob) =>
        runCronSessionTurn({
          occurrence: TEST_SCHEDULED_OCCURRENCE,
          cfg,
          agentId: "main",
          sessionKey,
          job: scheduled,
          text: "Reply.",
          admissionSource: "operator-schedule",
          deliveryAttemptFence: null,
          abortSignal: controller.signal,
          onExecutionStarted: watchdog?.noteRunnerStarted,
          onExecutionPhase: watchdog?.notePhase,
          onLaneWait: (info) =>
            info?.waiting === false ? watchdog?.noteLaneAdmitted() : watchdog?.noteLaneWait(),
          assertCurrent() {
            if (revoked) {
              throw new Error("Scheduled source revoked");
            }
          },
        });
      if (!activeTurn) {
        return {
          result: await runTurn(stored).finally(() => {
            watchdog?.dispose();
            if (params.preflightCompactionWatchdog) {
              vi.useRealTimers();
            }
          }),
          hostPreflights,
          dispatched:
            workspace && (await fs.stat(dispatch, { throwIfNoEntry: false })) !== undefined,
          saved: workspace
            ? await readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey })
            : undefined,
          timeouts,
          summaryRequests,
          requests,
          preparations,
          publications,
          recoveryRequests: requestRecoveryRestart.mock.calls.length,
          hookEffects: await fs.readFile(effectPath, "utf8").catch(() => undefined),
        };
      }
      admission.whileQueuedAdmissionWaits = async (admittedSessionKey) => {
        expect(admittedSessionKey).toBe(sessionKey);
        const { pin } = activeTurn;
        const entry = entryFor(pin);
        await replaceSessionEntry({ agentId: "main", sessionKey }, entry);
        refreshSessionPatchQueuedSelection({
          cfg,
          entry,
          patch: { key: sessionKey, model: pin ? `${pin.provider}/${pin.model}` : null },
          target: captureSessionTarget({
            sessionKey,
            storeScope: resolveSessionStorePathCore(cfg.session?.store, { agentId: "main" }),
            agentId: "main",
          }),
          agentId: "main",
        });
        if (params.retargetWhileAdmitting?.blocked) {
          admission.beforeOperation = () =>
            closeSessionControllerAdmission({
              agentId: "main",
              scope: resolveSessionStorePathCore(cfg.session?.store, { agentId: "main" }),
              identities: [sessionKey, conversation.sessionId],
              reason: new Error("Lifecycle publication before operation acquisition"),
            });
        }
      };
      const queued = Promise.withResolvers<void>();
      admission.onEnqueued = (queuedSessionKey) => {
        if (queuedSessionKey === sessionKey) {
          queued.resolve();
        }
      };
      const activeResult = runTurn(activeJob);
      let pending: ReturnType<typeof runTurn> | undefined;
      try {
        await awaitGateBeforeSettlement(activeTurn.started.promise, activeResult, "active turn");
        pending = runTurn(stored);
        await awaitGateBeforeSettlement(queued.promise, pending, "scheduled turn");
      } finally {
        activeTurn.release.resolve();
        await Promise.allSettled([activeResult, pending]);
      }
      expect((await activeResult).status).toBe("ok");
      const result = await pending;
      return { result, requests, summaryRequests, timeouts };
    });
  }

  it.each(workspaceCases)("workspace-only preflight: %s", async (workspace, fallbacks, calls) => {
    const attempts = vi.spyOn(harnessSelection, "runAgentHarnessAttempt");
    const selected = workspace === "locked" || workspace === "selected";
    const turn = await runWithFailingPinnedModel({
      workspace,
      storedPin: selected ? pinned : null,
      payload: fallbacks ? { fallbacks: [...fallbacks] } : undefined,
    });
    expect(turn.hostPreflights, turn.result.error).toBe(workspace === "compatible" ? 0 : 1);
    expect(turn.dispatched).toBe(false);
    expect(turn.requests, turn.result.error).toEqual(calls);
    expect(
      attempts.mock.calls.map(([run]) => ({
        model: `${run.provider}/${run.modelId}`,
        workspaceOnly: resolveEffectiveToolFsWorkspaceOnly({
          cfg: run.config,
          agentId: run.agentId,
        }),
      })),
    ).toEqual(calls.map((model) => ({ model, workspaceOnly: true })));
    expect(turn.result.status, turn.result.error).toBe(calls.length ? "ok" : "error");
    if (!calls.length && workspace !== "abort") {
      expect(turn.result.error).toContain("workspace-only file access");
    }
    if (selected) {
      expect(turn.saved).toMatchObject({
        providerOverride: pinned.provider,
        modelOverride: pinned.model,
        ...userSelection,
      });
    }
  });

  it("lets scheduled preflight compaction finish beyond the setup watchdog", async () => {
    const { result, summaryRequests, timeouts, requests } = await runWithFailingPinnedModel({
      storedPin: null,
      preflightCompactionWatchdog: true,
    });
    expect(summaryRequests).toBe(1);
    expect(requests).toEqual(["primary/model-a", "primary/model-a"]);
    expect(timeouts).toEqual([]);
    expect(result).toMatchObject({ status: "ok", executionStarted: true });
  });

  it.each([
    ["user", "session", undefined, userSelection],
    ["legacy", "session", undefined, {}],
    ["user", "main", undefined, userSelection],
    ["legacy", "main", undefined, {}],
    ["user", "main", "systemEvent", userSelection],
    ["legacy", "main", "systemEvent", {}],
  ] as const)(
    "reports a failed %s selection in a %s/%s turn without fallback",
    async (_name, target, payloadKind, storedSelection) => {
      const { result, requests } = await runWithFailingPinnedModel({
        storedSelection,
        target,
        payloadKind,
      });
      expect(requests).toEqual(["pinned/model-x"]);
      expect(result?.status).toBe("error");
      expect(result?.error).toBe(invalidApiKeyMessage);
    },
  );

  it.each([
    ["automatic selection", { storedSelection: { modelOverrideSource: "auto" } }],
    [
      "unpinned main system-event",
      {
        storedPin: null,
        defaultPrimary: "pinned/model-x",
        target: "main",
        payloadKind: "systemEvent",
      },
    ],
    ["explicit job fallbacks", { payload: { fallbacks: ["jobfallback/model-c"] } }],
    ["explicit job model", { payload: { model: "pinned/model-x" } }],
    [
      "disallowed user selection",
      {
        storedPin: primary,
        defaultPrimary: "pinned/model-x",
        modelAllow: ["pinned/*", "fallback/*"],
      },
    ],
  ] satisfies Array<[string, Parameters<typeof runWithFailingPinnedModel>[0]]>)(
    "keeps falling back for %s",
    async (_name, selection) => {
      const { result, requests } = await runWithFailingPinnedModel(selection);
      const fallback =
        "payload" in selection && "fallbacks" in selection.payload
          ? "jobfallback/model-c"
          : "fallback/model-b";
      expect(requests).toEqual(["pinned/model-x", fallback]);
      expect(result.status, result.error).toBe("ok");
    },
  );

  it.each(policyCases)(
    "settles a scheduled occurrence across %s target preparation once",
    async (reload, status, calls, attempts, effects) => {
      const { result, requests, preparations, publications, recoveryRequests, hookEffects } =
        await runWithFailingPinnedModel({
          storedPin: null,
          payload: { fallbacks: reload === "fallback-auth" ? ["fallback/model-b"] : [] },
          reload,
        });
      expect(hookEffects).toBe(effects ? "effect\n" : undefined);
      if (reload === "provider-setup-sequence" || reload === "selected-model-denied") {
        expect(publications).toBe(4);
      } else if (
        reload === "logging-only" ||
        reload === "unrelated-model-provider" ||
        reload.startsWith("unrelated-mcp")
      ) {
        expect(publications).toBe(1);
      }
      expect(recoveryRequests).toBe(0);
      if (reload === "selected-model-denied") {
        expect(result?.error).toContain("is not allowed by agents.defaults.modelPolicy.allow");
      }
      expect(result?.status, result?.error).toBe(status);
      expect(requests).toEqual(calls);
      expect(preparations).toBe(attempts);
    },
  );

  describe("when the session model changes while a queued turn waits for admission", () => {
    it("falls back once the user pin is cleared", async () => {
      const { result, requests } = await runWithFailingPinnedModel({
        storedPin: primary,
        defaultPrimary: "pinned/model-x",
        retargetWhileAdmitting: { pin: null },
      });
      expect(requests).toEqual(["primary/model-a", "pinned/model-x", "fallback/model-b"]);
      expect(result.status, result.error).toBe("ok");
    });

    it.each([
      { target: "session", payloadKind: undefined, blocked: false },
      { target: "session", payloadKind: undefined, blocked: true },
      { target: "main", payloadKind: "systemEvent", blocked: false },
    ] as const)(
      "keeps a queued $target/$payloadKind turn strict after pinning (admission blocked: $blocked)",
      async ({ target, payloadKind, blocked }) => {
        const { result, requests } = await runWithFailingPinnedModel({
          storedSelection: {},
          storedPin: null,
          target,
          payloadKind,
          retargetWhileAdmitting: { pin: pinned, blocked },
        });
        expect(requests).toEqual(["primary/model-a", "pinned/model-x"]);
        expect(result?.status).toBe("error");
        expect(result?.error).toBe(invalidApiKeyMessage);
      },
    );
  });
});
