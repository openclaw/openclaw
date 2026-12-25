import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { recordModelFallbackStop } from "../agents/model-fallback-stop.js";
import * as builtIn from "../agents/model-profiles/built-in.js";
import { createDecisionTool } from "../agents/tools/decision-tool.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { clearSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { decisionBatchV1ToV2 } from "./compatibility.js";
import { unavailable } from "./contract.test-support.js";
import type { DecisionProviderV1 } from "./provider-types.js";
import {
  evaluateDecision,
  evaluateDecisionInRegistry,
  evaluateDecisionV2InRegistry,
} from "./runtime.js";
import { answer, batch, config, options, registered } from "./runtime.test-support.js";

afterEach(() => {
  resetPluginRuntimeStateForTest();
  clearRuntimeConfigSnapshot();
});

describe("registered decision consumer admission", () => {
  function withChatProfile() {
    const cfg = {
      agents: { defaults: { ...config.agents?.defaults, modelProfile: "openclaw/gpt-5" } },
    };
    setRuntimeConfigSnapshot(cfg);
    const dispatch = vi.fn(async () => answer);
    const { api, registry } = registered(dispatch);
    const resolve = vi.spyOn(builtIn, "resolveBuiltInModelProfile");
    onTestFinished(() => resolve.mockRestore());
    return { cfg, dispatch, api, registry, resolve };
  }

  it.each([1, 2] as const)(
    "preserves the V%d SDK profile error at either priority and skips only opted-in assistance",
    async (version) => {
      const { cfg, dispatch, api, registry, resolve } = withChatProfile();
      const v2 = decisionBatchV1ToV2(batch)!;
      for (const request of [options(), { ...options(), priority: "optional" as const }]) {
        const pending =
          version === 1
            ? api.runtime.decisions.evaluate(batch, request)
            : api.runtime.decisions.evaluateV2(v2, request);
        await expect(pending).rejects.toMatchObject({ issues: ["openclaw/gpt-5:mismatch:task"] });
        await expect(pending).rejects.toBe(resolve.mock.results.at(-1)?.value);
      }
      const preparation = { onProfileRejection: "unavailable" } as const;
      const pending =
        version === 1
          ? evaluateDecision(batch, options(), preparation)
          : evaluateDecisionV2InRegistry(
              v2,
              options(),
              registry,
              cfg,
              undefined,
              undefined,
              undefined,
              preparation,
            );
      await expect(pending).resolves.toEqual(unavailable("unsupported-input"));
      expect(resolve).toHaveBeenCalledTimes(3);
      expect(dispatch).not.toHaveBeenCalled();
      expect(registry.decisionProviders[0]!.host.inspect(cfg)).toMatchObject({
        activeRequests: 0,
        successCount: 0,
        callable: true,
        reasons: { "unsupported-input": 1 },
      });
    },
  );

  it.each(["cancel", "authority", "selection"] as const)(
    "checks %s before skipping a rejected assistance profile",
    async (change) => {
      const { cfg, dispatch, registry, resolve } = withChatProfile();
      const controller = new AbortController();
      const failure = new Error("caller stopped");
      let revoked = false;
      resolve.mockImplementationOnce(() => {
        if (change === "cancel") {
          controller.abort(failure);
        } else if (change === "authority") {
          revoked = true;
        } else {
          setRuntimeConfigSnapshot({
            agents: { defaults: { decisionModel: "fixture/replacement-v1" } },
          });
        }
        throw new Error("profile rejected");
      });
      const pending = evaluateDecision(
        batch,
        {
          ...options(),
          signal: controller.signal,
          assertCurrent() {
            if (revoked) {
              throw failure;
            }
          },
        },
        { onProfileRejection: "unavailable" },
      );
      if (change === "selection") {
        await expect(pending).resolves.toEqual(unavailable("retiring"));
      } else {
        await expect(pending).rejects.toBe(failure);
      }
      expect(registry.decisionProviders[0]!.host.inspect(cfg).reasons).toEqual(
        change === "selection" ? { retiring: 1 } : {},
      );
      expect(resolve).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("preserves a state preparation failure even when it also stops model fallback", async () => {
    const { dispatch, resolve } = withChatProfile();
    const failure = new Error("evidence unavailable");
    recordModelFallbackStop(failure);
    await expect(
      evaluateDecision(batch, options(), {
        onProfileRejection: "unavailable",
        prepareState: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(resolve).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(["unchanged", "secrets-cleared", "selection-changed"] as const)(
    "checks host authority before an explicit V1 tool dispatch (%s)",
    async (change) => {
      setRuntimeConfigSnapshot(config);
      const release = createDeferredCore();
      const dispatch = vi.fn(async () => answer);
      const host = registered(async (_batch, context) => {
        await release.promise;
        if (context.isAdmissible?.() === false) {
          return unavailable("transport");
        }
        return dispatch();
      });
      const tool = createDecisionTool("main", { config });
      expect(tool).not.toBeNull();
      const pending = tool!.execute("admission", {
        contractVersion: 2,
        state: { type: "text", text: "synthetic" },
        questions: batch.questions,
      });
      try {
        await Promise.race([host.started, pending]);
        expect(dispatch).not.toHaveBeenCalled();
        if (change === "secrets-cleared") {
          clearSecretsRuntimeSnapshot();
          setRuntimeConfigSnapshot(config);
        } else if (change === "selection-changed") {
          setRuntimeConfigSnapshot({
            agents: { defaults: { decisionModel: "fixture/replacement-v1" } },
          });
        }
        release.resolve();
        await expect(pending).resolves.toMatchObject({
          details: change === "unchanged" ? { status: "ok" } : unavailable("retiring"),
        });
        expect(dispatch).toHaveBeenCalledTimes(change === "unchanged" ? 1 : 0);
        expect(host.registry.decisionProviders[0]!.host.inspect(config).activeRequests).toBe(0);
      } finally {
        release.resolve();
        await Promise.allSettled([pending]);
      }
    },
  );

  it("rejects an invalid priority before provider dispatch", async () => {
    const call = vi.fn(async () => answer);
    const host = registered(call);
    const requestOptions = options();
    Reflect.set(requestOptions, "priority", "urgent");
    await expect(host.run(requestOptions)).rejects.toThrow("Invalid decision contract");
    expect(call).not.toHaveBeenCalled();
  });

  it("keeps revoked admission closed across provider cleanup without poisoning health", async () => {
    let current = true;
    const call = vi.fn<DecisionProviderV1["evaluate"]>(async (_batch, context) => {
      current = false;
      expect(context.isAdmissible?.()).toBe(false);
      current = true;
      await Promise.resolve();
      expect(context.isAdmissible?.()).toBe(false);
      return unavailable("transport");
    });
    const host = registered(call);
    for (let i = 0; i < 3; i++) {
      expect(
        await evaluateDecisionInRegistry(
          batch,
          options(),
          host.registry,
          config,
          undefined,
          () => current,
        ),
      ).toEqual(unavailable("disabled"));
    }
    expect(host.registry.decisionProviders[0]?.host.inspect(config)).toMatchObject({
      activeRequests: 0,
      successCount: 0,
      callable: true,
      reasons: { disabled: 3 },
    });
    call.mockResolvedValueOnce(answer);
    expect(await host.run()).toMatchObject({ status: "ok" });
    expect(call).toHaveBeenCalledTimes(4);
  });

  it.each(["authority", "cancel"] as const)(
    "preserves %s rejection through provider error sanitization",
    async (kind) => {
      const failure = new Error("consumer authority closed");
      const cancelled = new Error("caller cancelled");
      const controller = new AbortController();
      let throwing = false;
      let current = true;
      const host = registered(async (_batch, context) => {
        throwing = true;
        expect(() => context.isAdmissible?.()).toThrow(failure);
        throwing = false;
        current = false;
        if (kind === "cancel") {
          controller.abort(cancelled);
        }
        await Promise.resolve();
        return unavailable("transport");
      });
      const pending = evaluateDecisionInRegistry(
        batch,
        { ...options(), signal: controller.signal },
        host.registry,
        config,
        undefined,
        () => {
          if (throwing) {
            throw failure;
          }
          return current;
        },
      );
      await expect(pending).rejects.toBe(kind === "cancel" ? cancelled : failure);
      expect(host.registry.decisionProviders[0]?.host.inspect(config)).toMatchObject({
        activeRequests: 0,
        successCount: 0,
        callable: true,
      });
    },
  );
});
