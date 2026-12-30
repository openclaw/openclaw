import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { withClaimingHookAdmission } from "../../plugins/hook-claim-admission.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { createTestOperatorAuthority } from "../admitted-run-context.test-support.js";
import { FailoverError } from "../failover-error.js";
import { resetFallbackSkipCacheForTest } from "../fallback-skip-cache.test-support.js";
import { resetStickySessionFallbacksForTest } from "../model-fallback-sticky.test-support.js";
import {
  prepareCandidateModelProfile,
  prepareProvisionalModelProfile,
} from "../model-profile-selection.js";
import { prepareOperatorModelPolicy } from "../operator-model-policy.js";
import { createModelFallbackConfig } from "../test-helpers/model-fallback-config-fixture.js";
import { runEmbeddedAgentEntry } from "./run-entry.js";
import { createDirectHarness, makeResult } from "./run-entry.test-support.js";

vi.mock("../auth-profiles/source-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/source-check.js")>()),
  hasAnyAuthProfileStoreSourceAsync: async () => false,
}));

afterEach(() => {
  resetGlobalHookRunner();
  resetPluginRuntimeStateForTest();
  resetFallbackSkipCacheForTest();
});

it.each([false, true])(
  "checks a hook redirect before loading the target's thinking catalog (allowed alias %s)",
  async (allowed) => {
    await withOpenClawTestState({ label: "hook-catalog-policy" }, async (state) => {
      const cfg = createModelFallbackConfig("fixture/primary", []);
      cfg.agents = {
        ...cfg.agents,
        defaults: {
          ...cfg.agents?.defaults,
          models: {
            "fixture/primary": {},
            "other/actual": { alias: "pick" },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const runId = "hook-catalog-policy";
      const authority = createTestOperatorAuthority({
        profileId: "model-reader",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({
          cfg,
          policy: {
            sourceAgent: "main",
            allow: allowed ? ["fixture/primary", "other/actual"] : ["fixture/primary"],
          },
          manifestPlugins: [],
        }),
      });
      const admission = prepareSystemAgentRunAdmission(
        cfg,
        runId,
        "main",
        "routing-test",
        undefined,
        authority,
      );
      const registry = createEmptyPluginRegistry();
      registry.typedHooks.push({
        pluginId: "local-routing",
        hookName: "before_model_resolve",
        source: "test",
        handler: () => ({ modelOverride: "pick" }),
      });
      setActivePluginRegistry(registry);
      initializeGlobalHookRunner(registry);
      const loadCatalog = vi.fn(async () => []);
      const attempt = vi.fn(async (provider: string, model: string) =>
        makeResult({ provider, model }),
      );
      try {
        const result = runEmbeddedAgentEntry({
          preparedRunAdmission: admission,
          selection: { cfg, provider: "fixture", model: "primary", agentDir: state.agentDir() },
          thinking: { loadCatalog },
          modelResolve: { prompt: "Synthetic catalog routing" },
          identity: { runId, agentId: "main", sessionId: runId },
          harness: createDirectHarness(state.workspaceDir, "openclaw"),
          behavior: { kind: "maintenance" },
          sessionOverride: { kind: "preserve" },
          runCandidate: attempt,
        });
        if (allowed) {
          await result;
          expect(loadCatalog.mock.calls).toEqual([["other", "actual", "openclaw"]]);
          expect(attempt).toHaveBeenCalledOnce();
        } else {
          await expect(result).rejects.toThrow("Your operator role cannot use this model");
          expect(loadCatalog).not.toHaveBeenCalled();
          expect(attempt).not.toHaveBeenCalled();
        }
      } finally {
        admission.close();
      }
    });
  },
);

it("stops a late routing result when the logical run closes before admission", async () => {
  await withOpenClawTestState({ label: "hook-closed-preparation" }, async (state) => {
    const cfg = createModelFallbackConfig("fixture/primary", ["fixture/backup"]);
    setRuntimeConfigSnapshot(cfg);
    const runId = "hook-closed-preparation";
    const admission = prepareSystemAgentRunAdmission(cfg, runId, "main", "routing-test");
    const entered = createDeferred();
    const release = createDeferred();
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "local-routing",
      hookName: "before_model_resolve",
      source: "test",
      handler: async () => {
        entered.resolve();
        await release.promise;
        return { modelOverride: "late-model" };
      },
    });
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
    const attempt = vi.fn(async (provider: string, model: string) =>
      makeResult({ provider, model }),
    );
    const pending = runEmbeddedAgentEntry({
      preparedRunAdmission: admission,
      selection: { cfg, provider: "fixture", model: "primary", agentDir: state.agentDir() },
      modelResolve: { prompt: "Synthetic canceled request" },
      identity: { runId, agentId: "main", sessionId: runId },
      harness: createDirectHarness(state.workspaceDir, "openclaw"),
      behavior: { kind: "maintenance" },
      sessionOverride: { kind: "preserve" },
      runCandidate: attempt,
    });
    try {
      await awaitGateBeforeSettlement(entered.promise, pending, "routing did not start");
      admission.close();
      release.resolve();
      await expect(pending).rejects.toMatchObject({ name: "AgentHarnessPreflightError" });
      expect(attempt).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
      admission.close();
    }
  });
});

it.each<[string, string[] | undefined, string[], boolean, boolean]>([
  ["empty", [], ["local"], false, false],
  ["local-only", ["fixture/local-backup"], ["local", "local-backup"], true, false],
  ["null", null as unknown as string[], ["local"], false, false],
  ["bare string", "fixture/local-backup" as unknown as string[], ["local"], false, false],
  ["omitted", undefined, ["primary", "configured-backup"], true, false],
  ["locked", ["fixture/local-backup"], ["primary"], false, true],
  ["refresh", ["fixture/local-backup"], ["local"], false, false],
])(
  "uses the %s hook fallback chain at the logical run boundary",
  async (name, fallbacksOverride, expected, succeeds, locked) => {
    await withOpenClawTestState({ label: "hook-fallback-chain" }, async (state) => {
      const cfg = createModelFallbackConfig("fixture/primary", ["fixture/configured-backup"]);
      setRuntimeConfigSnapshot(cfg);
      const dispatchOrder: string[] = [];
      const hook = vi.fn(() => {
        dispatchOrder.push("hook");
        return {
          providerOverride: "fixture",
          modelOverride: "local",
          fallbacksOverride,
        };
      });
      const registry = createEmptyPluginRegistry();
      registry.typedHooks.push({
        pluginId: "local-routing",
        hookName: "before_model_resolve",
        source: "test",
        handler: hook,
      });
      setActivePluginRegistry(registry);
      initializeGlobalHookRunner(registry);
      const attempts: Array<{ model: string; final: boolean | undefined }> = [];
      const capture = createDeferred();
      const captureAwaited = createDeferred();
      const result = runEmbeddedAgentEntry({
        selection: {
          cfg,
          provider: "fixture",
          model: "primary",
          agentDir: state.agentDir(),
          ...(locked ? { fallbacksOverride: [] } : {}),
          firstModelOnly: name === "refresh",
        },
        modelResolve: {
          prompt: "Synthetic local-only request",
          context: withClaimingHookAdmission(
            {},
            { prepare: async () => void dispatchOrder.push("adopt") },
          ),
          modelSelectionLocked: locked,
          awaitSessionDiffBaseline: () => {
            captureAwaited.resolve();
            return capture.promise;
          },
        },
        identity: { runId: `hook-${name}`, agentId: "main", sessionId: name },
        harness: createDirectHarness(state.workspaceDir, "openclaw"),
        behavior: { kind: "maintenance" },
        sessionOverride: { kind: "preserve" },
        runCandidate: async (provider, model, options) => {
          attempts.push({ model, final: options.isFinalFallbackAttempt });
          if (attempts.length === 1) {
            throw new FailoverError("Synthetic local endpoint unavailable", { reason: "timeout" });
          }
          return makeResult({ provider, model });
        },
      });
      if (!locked) {
        try {
          await awaitGateBeforeSettlement(
            captureAwaited.promise,
            result,
            "model selection ran without awaiting capture",
          );
          expect(hook).not.toHaveBeenCalled();
        } finally {
          capture.resolve();
        }
      }
      if (succeeds) {
        expect((await result).result.payloads).toEqual([{ text: "recovered" }]);
      } else {
        await expect(result).rejects.toThrow("Synthetic local endpoint unavailable");
      }
      expect(dispatchOrder).toEqual(locked ? [] : ["adopt", "hook"]);
      expect(attempts).toEqual(
        expected.map((model, index) => ({
          model,
          final: index === expected.length - 1,
        })),
      );
      expect(hook).toHaveBeenCalledTimes(locked ? 0 : 1);
    });
  },
);

it.each([undefined, [] as string[]])(
  "retries the hook-resolved model with Blue Access without changing models (%j)",
  async (fallbacksOverride) => {
    await withOpenClawTestState({ label: "hook-cyber-access" }, async (state) => {
      const cfg = createModelFallbackConfig("openai/primary", []);
      setRuntimeConfigSnapshot(cfg);
      const hook = vi.fn(() => ({
        providerOverride: "openai",
        modelOverride: "hook-selected",
        fallbacksOverride,
      }));
      const registry = createEmptyPluginRegistry();
      registry.typedHooks.push({
        pluginId: "local-routing",
        hookName: "before_model_resolve",
        source: "test",
        handler: hook,
      });
      setActivePluginRegistry(registry);
      initializeGlobalHookRunner(registry);
      const attempts: Array<{ model: string; access?: string }> = [];
      const result = await runEmbeddedAgentEntry({
        selection: { cfg, provider: "openai", model: "primary", agentDir: state.agentDir() },
        modelResolve: { prompt: "Synthetic cyber request" },
        identity: { runId: "hook-cyber-access", agentId: "main", sessionId: "hook-cyber" },
        harness: createDirectHarness(state.workspaceDir, "openclaw"),
        behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
        sessionOverride: { kind: "preserve" },
        runCandidate: async (provider, model, options) => {
          const selected = options.resolvedModelSelection;
          const physical = {
            provider: selected?.provider ?? provider,
            model: selected?.modelId ?? model,
          };
          attempts.push({ model: physical.model, access: options.cyberAccessProgram });
          const attemptResult = makeResult(physical);
          if (!options.cyberAccessProgram) {
            attemptResult.payloads = [{ text: "policy refusal", isError: true }];
            Object.assign(attemptResult.meta.agentMeta!, {
              agentHarnessId: "openclaw",
              providerRefusal: { provider: "openai", category: "cyber" },
            });
          }
          return attemptResult;
        },
      });
      expect(attempts).toEqual([
        { model: "hook-selected", access: undefined },
        { model: "hook-selected", access: "daybreak_blue" },
      ]);
      expect(result.result.meta.agentMeta?.model).toBe("hook-selected");
      expect(hook).toHaveBeenCalledOnce();
    });
  },
);

it.each([
  ["fixture", "alternate", "xhigh", "high", "xhigh"],
  ["alternate", "primary", "off", "low", "off"],
  ["alternate", "alternate", undefined, "low", "medium"],
  ["fixture", "primary", "xhigh", "high", "high"],
] as const)(
  "plans %s/%s from the original %s pin after a model hook",
  async (provider, modelId, pin, admitted, expected) => {
    await withOpenClawTestState({ label: "hook-effort" }, async (state) => {
      const cfg = createModelFallbackConfig("fixture/primary", ["fixture/backup"]);
      cfg.agents = {
        defaults: {
          ...cfg.agents?.defaults,
          models: {
            "fixture/primary": { params: { thinking: "low" } },
            "alternate/alternate": { params: { thinking: "medium" } },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const registry = createEmptyPluginRegistry();
      registry.typedHooks.push({
        pluginId: "local-routing",
        hookName: "before_model_resolve",
        source: "test",
        handler: () => ({ providerOverride: provider, modelOverride: modelId }),
      });
      setActivePluginRegistry(registry);
      initializeGlobalHookRunner(registry);
      const primary = { provider: "fixture", model: "primary" };
      const thinking = {
        pinnedLevel: pin,
        selected: { ...primary, level: admitted, explicit: true },
        catalog: [
          {
            provider: "fixture",
            id: "primary",
            reasoning: true,
            compat: { thinkingLevels: ["low", "high"] },
          },
          {
            provider,
            id: modelId,
            reasoning: true,
            compat: { thinkingLevels: ["off", "medium", "xhigh"] },
          },
          {
            provider: "fixture",
            id: "backup",
            reasoning: true,
            compat: { thinkingLevels: ["off", "high"] },
          },
        ],
      };
      const attempts: unknown[] = [];
      await runEmbeddedAgentEntry({
        selection: { cfg, ...primary, agentDir: state.agentDir() },
        thinking,
        modelResolve: { prompt: "Synthetic effort routing" },
        identity: { runId: "hook-effort", agentId: "main", sessionId: "hook-effort" },
        harness: createDirectHarness(state.workspaceDir, "openclaw"),
        behavior: { kind: "maintenance" },
        sessionOverride: { kind: "preserve" },
        runCandidate: async (candidateProvider, model, { plan, resolvedModelSelection }) => {
          attempts.push([
            candidateProvider,
            model,
            resolvedModelSelection?.modelId,
            plan.thinkLevel,
          ]);
          if (attempts.length === 1) {
            throw new FailoverError("Synthetic endpoint unavailable", { reason: "timeout" });
          }
          return makeResult({ provider: candidateProvider, model });
        },
      });
      expect(attempts).toEqual([
        ["fixture", "primary", modelId, expected],
        ["fixture", "backup", undefined, pin === "off" ? "off" : "high"],
      ]);
      expect(thinking.pinnedLevel).toBe(pin);
    });
  },
);

it.each([false, true])(
  "validates the profile after a route hook (override=%s)",
  async (override) => {
    await withOpenClawTestState({ label: "hook-profile-selection" }, async (state) => {
      const cfg = createModelFallbackConfig("anthropic/claude-opus-4-1", []);
      cfg.agents = {
        ...cfg.agents,
        defaults: { ...cfg.agents?.defaults, modelProfile: "openclaw/openai-gpt-5" },
      };
      setRuntimeConfigSnapshot(cfg);
      const selection = { provider: "anthropic", modelId: "claude-opus-4-1", runtime: "openclaw" };
      expect(prepareProvisionalModelProfile({ ...selection, config: cfg })).toBeUndefined();
      const registry = createEmptyPluginRegistry();
      const hook = vi.fn(() =>
        override ? { providerOverride: "openai", modelOverride: "gpt-5.4" } : {},
      );
      registry.typedHooks.push({
        pluginId: "profile-routing",
        hookName: "before_model_resolve",
        source: "test",
        handler: hook,
      });
      setActivePluginRegistry(registry);
      initializeGlobalHookRunner(registry);
      const result = runEmbeddedAgentEntry({
        selection: {
          cfg,
          provider: selection.provider,
          model: selection.modelId,
          agentDir: state.agentDir(),
        },
        modelResolve: { prompt: "Synthetic profile routing" },
        identity: {
          runId: "hook-profile-selection",
          agentId: "main",
          sessionId: "hook-profile-selection",
        },
        harness: createDirectHarness(state.workspaceDir, "openclaw"),
        behavior: { kind: "maintenance" },
        sessionOverride: { kind: "preserve" },
        runCandidate: async (provider, model, options) => {
          const resolved = options.resolvedModelSelection ?? { provider, modelId: model };
          const profile = prepareCandidateModelProfile({
            config: cfg,
            provider: resolved.provider,
            modelId: resolved.modelId,
            runtime: "openclaw",
          });
          expect(profile.modelProfile.resolved.profileId).toBe("openclaw/openai-gpt-5");
          return makeResult({ provider: resolved.provider, model: resolved.modelId });
        },
      });
      if (override) {
        await expect(result).resolves.toMatchObject({
          result: { meta: { agentMeta: { provider: "openai", model: "gpt-5.4" } } },
        });
      } else {
        await expect(result).rejects.toThrow("Explicit profile does not apply");
      }
      expect(hook).toHaveBeenCalledOnce();
    });
  },
);

it("keeps the session's refusal fallback when a hook-rerouted turn fails", async () => {
  await withOpenClawTestState({ label: "hook-sticky-refusal" }, async (state) => {
    const cfg = createModelFallbackConfig("fixture/primary", ["fixture/backup"]);
    setRuntimeConfigSnapshot(cfg);
    let reroute = false;
    const registry = createEmptyPluginRegistry();
    registry.typedHooks.push({
      pluginId: "local-routing",
      hookName: "before_model_resolve",
      source: "test",
      handler: () =>
        reroute
          ? { providerOverride: "fixture", modelOverride: "local", fallbacksOverride: [] }
          : undefined,
    });
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);
    const models: string[][] = [];
    const turn = async (runId: string) => {
      const attempted: string[] = [];
      models.push(attempted);
      return runEmbeddedAgentEntry({
        selection: { cfg, provider: "fixture", model: "primary", agentDir: state.agentDir() },
        modelResolve: { prompt: "Synthetic request" },
        identity: { runId, agentId: "main", sessionId: "hook-sticky-session" },
        harness: createDirectHarness(state.workspaceDir, "openclaw"),
        behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
        sessionOverride: { kind: "preserve" },
        runCandidate: async (provider, model) => {
          attempted.push(model);
          const result = makeResult({ provider, model });
          if (model === "primary" || model === "local") {
            result.payloads = [{ text: "policy refusal", isError: true }];
            result.meta.error = {
              kind: "incomplete_turn",
              message: "provider refusal",
              fallbackSafe: false,
            };
            result.meta.agentMeta = {
              sessionId: "hook-sticky-session",
              provider,
              model,
              agentHarnessId: "openclaw",
              providerRefusal: { provider, category: "bio" },
            };
          }
          return result;
        },
      });
    };
    try {
      await turn("sticky-1");
      reroute = true;
      await turn("sticky-hook").catch(() => undefined);
      reroute = false;
      await turn("sticky-3");
      expect(models).toEqual([["primary", "backup"], ["local"], ["backup"]]);
    } finally {
      resetStickySessionFallbacksForTest();
    }
  });
});
