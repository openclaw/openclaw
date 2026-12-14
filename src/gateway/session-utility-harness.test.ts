import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { FailoverError } from "../agents/failover-error.js";
import type {
  AgentHarness,
  AgentHarnessIsolatedCompletionParamsV2,
} from "../agents/harness/types.js";
import * as nativeAuth from "../agents/isolated-completion-harness-auth.js";
import * as execution from "../agents/simple-completion-execution.js";
import * as runtime from "../agents/simple-completion-runtime.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import * as utilityCompletion from "../agents/utility-completion.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginMetadataSnapshot } from "../plugins/plugin-metadata-empty.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { sessionSharingTestContext } from "./server-methods/sessions-sharing.test-support.js";
import { createSessionActivitySummaries } from "./session-activity-summaries.js";
import { scope, seedRecapConversation, target } from "./session-activity-summaries.test-support.js";
import { defaultCompleteModel, defaultPrepareModel } from "./session-observer-model.js";
import {
  createHarness,
  resetSessionObserverEventSequence,
  startAndAddToolNotes,
} from "./session-observer.test-utils.js";

const runtimeMocks = vi.hoisted(() => ({
  acquire: vi.fn(),
  runEmbeddedAttempt: vi.fn(),
}));

vi.mock("../agents/prepared-model-runtime.js", () => ({
  acquireAgentRunPreparedModelRuntime: runtimeMocks.acquire,
}));
vi.mock("../agents/embedded-agent-runner/run/attempt.js", () => ({
  runEmbeddedAttempt: runtimeMocks.runEmbeddedAttempt,
}));

describe("utility completion with an unavailable implicit harness", () => {
  let state: OpenClawTestState;
  let config: OpenClawConfig;
  let dispose: (() => void | Promise<void>) | undefined;
  const completionPrompt = {
    systemPrompt: "Return a short reply.",
    prompt: "Check the fix.",
    timeoutMs: 1000,
  };
  const prepare = () =>
    defaultPrepareModel({ cfg: config, agentId: "main", useUtilityModel: true });
  const runtimeSnapshot = (pluginRegistry = createEmptyPluginRegistry()) => ({
    config,
    agentDir: state.agentDir(),
    workspaceDir: state.workspaceDir,
    metadataSnapshot: createEmptyPluginMetadataSnapshot(state.workspaceDir),
    pluginRegistry,
  });
  const useAdmittedHarness = (
    harness: Pick<AgentHarness, "runIsolatedCompletionV2" | "authBootstrap">,
  ) => {
    config.agents!.entries!.main!.models!["utility-fixture/small"] = {
      agentRuntime: { id: "admitted-utility" },
    };
    const registry = createEmptyPluginRegistry();
    registry.agentHarnesses.push({
      pluginId: "utility-fixture",
      source: "fixture",
      harness: {
        id: "admitted-utility",
        label: "Admitted utility fixture",
        supports: () => ({ supported: true }),
        runAttempt: async () => {
          throw new Error("The utility fixture only supports isolated completion");
        },
        ...harness,
      },
    });
    const release = vi.fn(async () => {});
    const snapshot = runtimeSnapshot(registry);
    runtimeMocks.acquire.mockResolvedValue({
      snapshot,
      run: <T>(run: () => T): T => run(),
      [Symbol.asyncDispose]: release,
    });
    return { snapshot, release };
  };
  const useFallbacks = () => {
    config.agents!.defaults!.utilityModel = {
      primary: "openai/gpt-5.4-mini",
      fallbacks: ["openai/utility-backup"],
    };
    config.agents!.entries!.main!.model = {
      primary: "openai/gpt-5.4",
      fallbacks: ["openai/main-backup"],
    };
  };
  const transportReply = (text: string) =>
    vi
      .spyOn(execution, "completeWithPreparedSimpleCompletionModel")
      .mockResolvedValue(
        makeAssistantMessageFixture({ stopReason: "stop", content: [{ type: "text", text }] }),
      );
  beforeEach(async () => {
    vi.spyOn(utilityCompletion, "hasAvailableUtilityCompletionAuth").mockResolvedValue(true);
    dispose = undefined;
    state = await createOpenClawTestState({ scenario: "minimal" });
    config = {
      agents: {
        defaults: { utilityModel: "openai/gpt-5.4-mini", workspace: state.workspaceDir },
        entries: {
          main: {
            model: "openai/gpt-5.4",
            models: { "openai/gpt-5.4": { agentRuntime: { id: "openclaw" } } },
          },
        },
      },
      plugins: { entries: { codex: { enabled: false } } },
    };
    setRuntimeConfigSnapshot(config);
    runtimeMocks.acquire.mockReset().mockResolvedValue({
      snapshot: runtimeSnapshot(),
      run: <T>(run: () => T): T => run(),
      [Symbol.asyncDispose]: async () => {},
    });
    runtimeMocks.runEmbeddedAttempt.mockReset();
    vi.spyOn(runtime, "prepareSimpleCompletionModel").mockImplementation(
      async ({ provider, modelId: id }) => ({
        model: makeProviderModelFixture({
          provider,
          id,
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          reasoning: true,
        }),
        auth: { apiKey: "synthetic-utility-key", mode: "api-key", source: "test" },
      }),
    );
  });

  afterEach(async () => {
    try {
      await dispose?.();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      resetSessionObserverEventSequence();
      await state.cleanup();
    }
  });

  it.for([false, true])(
    "publishes the observer digest without inheriting session harness state: fallback=%s",
    async (fallback, { signal }) => {
      const transport = transportReply('{"headline":"Checking the fix","health":"on-track"}');
      if (fallback) {
        useFallbacks();
        transport.mockRejectedValueOnce(
          new FailoverError("Fixture server unavailable", { reason: "server_error" }),
        );
      }
      vi.useFakeTimers();
      const observer = createHarness({
        config,
        prepareModel: vi.fn(defaultPrepareModel),
        completeModel: vi.fn(defaultCompleteModel),
        readSession: vi.fn(() => ({
          sessionId: "session-id",
          updatedAt: 0,
          agentHarnessId: "openclaw",
        })),
      });
      dispose = () => observer.observer.disposeAsync();
      const published = createDeferred();
      observer.broadcastToConnIds.mockImplementationOnce(() => published.resolve());
      await startAndAddToolNotes(observer.observer);
      await vi.advanceTimersByTimeAsync(12_000);
      await withinTest(published.promise, signal);

      expect(observer.broadcastToConnIds).toHaveBeenCalledWith(
        "session.observer",
        expect.objectContaining({ headline: "Checking the fix", health: "on-track" }),
        expect.any(Set),
        expect.anything(),
      );
      expect(transport.mock.calls[0]?.[0].context.tools).toEqual([]);
      expect(runtimeMocks.runEmbeddedAttempt).not.toHaveBeenCalled();
      expect(transport.mock.calls.map(([request]) => request.model.id)).toEqual(
        fallback ? ["gpt-5.4-mini", "utility-backup"] : ["gpt-5.4-mini"],
      );
    },
  );

  it("admits the utility harness from its run-owned registry before validating registration", async () => {
    config.agents!.defaults!.utilityModel = {
      primary: "utility-fixture/small",
      fallbacks: ["utility-fixture/backup"],
    };
    const dispatch = vi.fn(async () => ({
      assistant: makeAssistantMessageFixture({
        stopReason: "stop",
        provider: "utility-fixture",
        model: "small",
        content: [{ type: "text", text: "The admitted utility harness answered." }],
      }),
    }));
    const { snapshot, release } = useAdmittedHarness({ runIsolatedCompletionV2: dispatch });
    const builtInTransport = vi
      .spyOn(execution, "completeWithPreparedSimpleCompletionModel")
      .mockRejectedValue(new Error("Unexpected built-in utility completion"));
    const prepared = await prepare();

    await expect(
      withPluginRuntimeGenerationScope(
        {
          metadataSnapshot: snapshot.metadataSnapshot,
          pluginRegistry: createEmptyPluginRegistry(),
        },
        () => defaultCompleteModel({ ...prepared, ...completionPrompt }),
      ),
    ).resolves.toMatchObject({
      text: "The admitted utility harness answered.",
      owner: { kind: "harness", id: "admitted-utility" },
    });
    expect(release).toHaveBeenCalledOnce();
    expect(builtInTransport).not.toHaveBeenCalled();
    expect(runtimeMocks.runEmbeddedAttempt).not.toHaveBeenCalled();
  });

  it.each(["unrestricted", "model allowlist", "no principal"] as const)(
    "binds unrelayed native inference to the admitted activity recap: %s",
    async (admission) => {
      const ref = "utility-fixture/small";
      config.agents!.defaults!.utilityModel = ref;
      if (admission === "model allowlist") {
        config.gateway = {
          roles: {
            default: "member",
            definitions: {
              member: {
                agents: "*",
                sessions: { others: "none" },
                scopes: ["operator.read", "operator.write"],
                modelPolicy: { allow: [ref] },
              },
            },
          },
        };
      }
      const route = {
        provider: "utility-fixture",
        modelId: "small",
        api: "openai-chatgpt-responses",
        baseUrl: "https://subscription.invalid",
        authRequirement: "subscription",
        requestTransportOverrides: "none",
      } as const;
      vi.spyOn(nativeAuth, "prepareIsolatedHarnessAuth").mockResolvedValue({
        model: makeProviderModelFixture({ ...route, id: route.modelId }),
        store: { version: 1, profiles: {} },
        attempts: [
          {
            kind: "implicit",
            plan: {
              providerForAuth: route.provider,
              authProfileProviderForAuth: route.provider,
              harnessAuthProvider: route.provider,
              modelRoute: route,
            },
          },
        ],
      });
      vi.spyOn(execution, "completeWithPreparedSimpleCompletionModel").mockRejectedValue(
        new Error("Unexpected built-in transport for the native recap."),
      );
      const wireStart = vi.fn();
      const dispatch = vi.fn(async (request: AgentHarnessIsolatedCompletionParamsV2) => {
        if (!request.assertNativeInferenceAllowedWithoutRelay) {
          throw new Error("No admission for this synthetic receiver.");
        }
        request.assertNativeInferenceAllowedWithoutRelay();
        wireStart();
        return {
          assistant: makeAssistantMessageFixture({
            stopReason: "stop",
            api: route.api,
            provider: route.provider,
            model: route.modelId,
            content: [{ type: "text", text: "Irrigation checked." }],
          }),
        };
      });
      useAdmittedHarness({ authBootstrap: "harness", runIsolatedCompletionV2: dispatch });
      setRuntimeConfigSnapshot(config);
      const profile = await ensureCanonicalUserProfileForEmail("recap-owner@example.test");
      await seedRecapConversation(scope, "Checked irrigation.", {
        createdActor:
          admission === "no principal"
            ? { type: "system" }
            : { type: "human", source: "profile", id: profile.id },
      });
      const context = sessionSharingTestContext(vi.fn(), config);
      const service = createSessionActivitySummaries({
        getConfig: () => config,
        scheduler: createTestGatewayScheduler(),
        resolveGatewayContext: () => context,
        onChanged: () => {},
      });
      dispose = () => service.dispose();
      const work = new AsyncWorkScope();
      await work.track(() => service.ensure(target, loadSessionEntryReadOnly(scope)));
      await work.drain();

      expect(dispatch).toHaveBeenCalledTimes(1);
      const [request] = dispatch.mock.calls[0]!;
      expect(request).toMatchObject({
        modelId: "small",
        authorization: { owner: "harness", plan: { modelRoute: route } },
        streamParamsMode: "preferred",
        streamParams: { maxTokens: 240 },
      });
      const recap = loadSessionEntryReadOnly(scope)?.activitySummary;
      if (admission === "unrestricted") {
        expect(wireStart).toHaveBeenCalledOnce();
        expect(recap?.text).toBe("Irrigation checked.");
        expect(request.assertNativeInferenceAllowedWithoutRelay).toThrow();
      } else {
        expect(request.assertNativeInferenceAllowedWithoutRelay).toBeUndefined();
        expect(wireStart).not.toHaveBeenCalled();
        expect(recap).toBeUndefined();
      }
    },
  );

  it.each(["model policy", "request override"])(
    "rejects an unavailable explicit Codex %s before preparing credentials",
    async (source) => {
      if (source === "model policy") {
        config.agents!.entries!.main!.models!["openai/gpt-5.4-mini"] = {
          agentRuntime: { id: "codex" },
        };
      }
      const prepared = await prepare();
      await expect(
        defaultCompleteModel({
          ...prepared,
          ...completionPrompt,
          ...(source === "request override" ? { agentHarnessRuntimeOverride: "codex" } : {}),
        }),
      ).rejects.toThrow('Agent harness runtime "codex" is unavailable');
      expect(runtime.prepareSimpleCompletionModel).not.toHaveBeenCalled();
      expect(runtimeMocks.runEmbeddedAttempt).not.toHaveBeenCalled();
    },
  );
});
