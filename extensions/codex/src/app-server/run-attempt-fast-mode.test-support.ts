import { expect, it, vi } from "vitest";
import { readAttemptTerminal } from "./attempt-terminal.test-helper.js";
import { requireCodexThreadForkSettings } from "./client-fork-settings.js";
import { createModelFixture } from "./model-fixture.test-support.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import {
  createParams,
  createResumeHarness,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  threadStartResult,
} from "./run-attempt-test-harness.js";
import type { writeCodexAppServerBinding } from "./session-binding.test-helpers.js";
import { createCodexTestOAuthProfile } from "./test-support.js";

function fastModeModel(supported: boolean, id = "catalog-alias") {
  return {
    ...createModelFixture(id),
    model: "gpt-5.4-codex",
    displayName: "Test model",
    description: "Test model",
    serviceTiers: [
      { id: "priority", name: "Fast", description: "Fast" },
      ...(supported ? [{ id: "ultrafast", name: "Ultrafast", description: "Faster" }] : []),
    ],
  };
}

type FastModeFixtures = {
  createRunPaths: () => { sessionFile: string; workspaceDir: string };
  writeExistingBinding: (
    sessionFile: string,
    workspaceDir: string,
    overrides?: Partial<Parameters<typeof writeCodexAppServerBinding>[1]>,
  ) => Promise<void>;
  completeStartedRun: (
    run: Promise<unknown>,
    waitForMethod: ReturnType<typeof createStartedThreadHarness>["waitForMethod"],
    completeTurn: ReturnType<typeof createStartedThreadHarness>["completeTurn"],
    threadId?: string,
  ) => Promise<void>;
};

type ModeCase = {
  name: string;
  options: {
    supported?: boolean;
    fastMode?: true | "ultrafast";
    enableUltrafast?: boolean;
    nativeLimit?: number;
    fresh?: boolean;
    nativeOwned?: "metadata" | "omitted";
  };
  tier: "priority" | "ultrafast";
  limit: number | undefined;
};

export function registerCodexFastModeTests({
  createRunPaths,
  writeExistingBinding,
  completeStartedRun,
}: FastModeFixtures) {
  it.each([true, false])(
    "reuses native preflight tier facts with the same route and Auto active=%s",
    async (activeAtDispatch) => {
      const { sessionFile, workspaceDir } = createRunPaths();
      const harness = createStartedThreadHarness(async (method) =>
        method === "model/list" ? { data: [fastModeModel(true)] } : undefined,
      );
      const params = createParams(sessionFile, workspaceDir);
      let active = true;
      params.fastMode = () => active;
      params.onAgentEvent = (event) => {
        if (event.stream === "codex_app_server.lifecycle" && event.data.phase === "thread_ready") {
          active = activeAtDispatch;
        }
      };
      const run = runCodexAppServerAttempt(params);
      await run.waitForTurnAccepted();
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
      expect(harness.requests.filter(({ method }) => method === "model/list")).toHaveLength(1);
      expect(harness.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
        serviceTier: activeAtDispatch ? "priority" : null,
      });
    },
  );

  it("uses shared Fast priority when auto activates after resume", async () => {
    const { sessionFile, workspaceDir } = createRunPaths();
    await writeExistingBinding(sessionFile, workspaceDir, { model: "gpt-5.2" });
    const { requests, waitForMethod, completeTurn } = createResumeHarness();
    const params = createParams(sessionFile, workspaceDir);
    let fastMode = false;
    params.fastMode = () => fastMode;
    params.onAgentEvent = (event) => {
      if (event.stream === "codex_app_server.lifecycle" && event.data.phase === "thread_ready") {
        fastMode = true;
      }
    };
    const run = runCodexAppServerAttempt(params, {
      pluginConfig: { appServer: { serviceTier: "ultrafast" } },
    });
    await completeStartedRun(run, waitForMethod, completeTurn, "thread-existing");
    expect(requests.find((request) => request.method === "thread/resume")?.params).toMatchObject({
      serviceTier: null,
    });
    expect(requests.find((request) => request.method === "turn/start")?.params).toMatchObject({
      serviceTier: "priority",
    });
  });
  it.each<ModeCase>([
    {
      name: "disabled switch",
      options: { enableUltrafast: false },
      tier: "priority",
      limit: undefined,
    },
    { name: "fresh capped limit", options: { fresh: true }, tier: "ultrafast", limit: 260_000 },
    { name: "smaller limit", options: { nativeLimit: 120_000 }, tier: "ultrafast", limit: 120_000 },
    { name: "zero limit", options: { nativeLimit: 0 }, tier: "ultrafast", limit: 0 },
    { name: "negative limit", options: { nativeLimit: -1 }, tier: "ultrafast", limit: -1 },
    {
      name: "missing limit",
      options: { nativeLimit: undefined },
      tier: "ultrafast",
      limit: 260_000,
    },
    {
      name: "unsupported model",
      options: { supported: false },
      tier: "priority",
      limit: undefined,
    },
    {
      name: "changed native model",
      options: { nativeOwned: "metadata" },
      tier: "ultrafast",
      limit: 260_000,
    },
    {
      name: "omitted native model",
      options: { nativeOwned: "omitted" },
      tier: "priority",
      limit: undefined,
    },
    {
      name: "Fast with flex baseline",
      options: { fastMode: true },
      tier: "priority",
      limit: undefined,
    },
  ])(
    "requires explicit Ultrafast for $name at the actual turn boundary",
    async ({ options, tier, limit }) => {
      const { supported, fastMode, enableUltrafast, nativeLimit, fresh, nativeOwned } = {
        supported: true,
        fastMode: "ultrafast" as const,
        enableUltrafast: true,
        nativeLimit: 700_000,
        fresh: false,
        nativeOwned: false,
        ...options,
      };
      const { sessionFile, workspaceDir } = createRunPaths();
      if (!fresh) {
        await writeExistingBinding(sessionFile, workspaceDir, {
          model: nativeOwned ? "previous-native-model" : "gpt-5.2",
          ...(nativeOwned ? { preserveNativeModel: true } : {}),
        });
      }
      const requestImpl = async (method: string) => {
        if (nativeOwned && method === "thread/resume") {
          return {
            ...threadStartResult("thread-existing"),
            model: nativeOwned === "metadata" ? "gpt-5.4-codex" : "previous-native-model",
          };
        }
        if (method === "config/read") {
          return {
            config: {
              model_auto_compact_token_limit: nativeLimit,
              model_auto_compact_token_limit_scope: "body_after_prefix",
            },
            origins: {},
            layers: [],
          };
        }
        if (method === "model/list") {
          return {
            data: [fastModeModel(supported)],
            nextCursor: null,
          };
        }
        return undefined;
      };
      const persistedThread = threadStartResult("thread-existing");
      const harness = fresh
        ? createStartedThreadHarness(requestImpl)
        : createResumeHarness(
            "thread-existing",
            requestImpl,
            nativeOwned === "metadata"
              ? {
                  ...persistedThread,
                  thread: { ...persistedThread.thread, model: "gpt-5.4-codex" },
                }
              : undefined,
          );
      const params = createParams(sessionFile, workspaceDir);
      params.fastMode = fastMode;
      const onAgentEvent = vi.fn();
      params.onAgentEvent = onAgentEvent;
      const run = runCodexAppServerAttempt(params, {
        pluginConfig: {
          appServer: {
            enableUltrafast,
            ...(fastMode === true ? { serviceTier: "flex" as const } : {}),
          },
        },
      });
      await Promise.race([run, harness.waitForMethod(fresh ? "thread/start" : "thread/resume")]);
      const threadRequest = harness.requests.find(
        (request) => request.method === (fresh ? "thread/start" : "thread/resume"),
      )?.params as { config?: Record<string, unknown> };
      expect(threadRequest.config?.model_auto_compact_token_limit).toBe(limit);
      expect(threadRequest.config?.model_auto_compact_token_limit_scope).toBe(
        limit === undefined ? undefined : "total",
      );
      await completeStartedRun(
        run,
        harness.waitForMethod,
        harness.completeTurn,
        fresh ? "thread-1" : "thread-existing",
      );
      expect(
        harness.requests.find((request) => request.method === "turn/start")?.params,
      ).toMatchObject({
        serviceTier: tier,
      });
      if (fastMode === true) {
        expect(threadRequest).toMatchObject({ serviceTier: "priority" });
        expect(onAgentEvent).toHaveBeenCalledWith({
          stream: "codex_app_server.lifecycle",
          data: expect.objectContaining({ phase: "turn_starting", serviceTier: "priority" }),
        });
      }
      expect(harness.requests.filter((request) => request.method === "model/list")).toHaveLength(
        1 + (fresh ? 0 : 1),
      );
    },
  );

  it.each([
    ["revoked Ultrafast", "ultrafast", undefined, "priority", false],
    ["unsupported priority baseline", undefined, "priority", "priority", false],
    ["unsupported default baseline", undefined, undefined, undefined, false],
    ["ChatGPT sign-in", "ultrafast", undefined, "ultrafast", true],
  ] as const)(
    "reselects the tier for %s after an explicit Ultrafast warm turn",
    async (_name, fastMode, baseline, expected, oauth) => {
      const { sessionFile, workspaceDir } = createRunPaths();
      await writeExistingBinding(sessionFile, workspaceDir, {
        model: "gpt-5.2",
        ...(oauth ? { modelProvider: undefined, authProfileId: "openai:work" } : {}),
      });
      let catalogSupported = true;
      const harness = createResumeHarness("thread-existing", async (method) => {
        if (method === "model/list") {
          return {
            data: [fastModeModel(catalogSupported, oauth ? "gpt-5.4-codex" : undefined)],
          };
        }
        return undefined;
      });
      for (let turn = 0; turn < 2; turn += 1) {
        catalogSupported = turn === 0 || oauth;
        const params = createParams(sessionFile, workspaceDir, oauth ? { provider: "openai" } : {});
        params.fastMode = turn === 0 ? "ultrafast" : fastMode;
        if (oauth) {
          params.authProfileId = "openai:work";
          params.authProfileStore = {
            version: 1,
            profiles: { "openai:work": createCodexTestOAuthProfile("account-work") },
          };
        }
        const run = runCodexAppServerAttempt(params, {
          pluginConfig: { appServer: { serviceTier: baseline } },
        });
        await run.waitForTurnAccepted();
        await harness.completeTurn({ threadId: "thread-existing", turnId: "turn-1" });
        await run;
      }
      expect(
        harness.requests
          .filter((request) => request.method === "turn/start")
          .map((request) => (request.params as { serviceTier?: string | null }).serviceTier),
      ).toEqual(["ultrafast", expected]);
      if (oauth) {
        expect(harness.requests.filter(({ method }) => method === "thread/resume")).toHaveLength(1);
        return;
      }
      const resumeConfigs = harness.requests
        .filter((request) => request.method === "thread/resume")
        .map((request) => (request.params as { config: Record<string, unknown> }).config);
      expect(resumeConfigs.map((config) => config.model_auto_compact_token_limit)).toEqual([
        260_000,
        undefined,
      ]);
      expect(harness.requests.filter((request) => request.method === "model/list")).toHaveLength(
        fastMode === "ultrafast" ? 3 : 2,
      );
    },
  );

  it.each(["catalog", "provider"] as const)(
    "reaches Standard and reports the whole native speed drop after %s rejection",
    async (failure) => {
      const { sessionFile, workspaceDir } = createRunPaths();
      const tiers: Array<string | null | undefined> = [];
      const harness = createStartedThreadHarness(async (method, request) => {
        if (method === "model/list") {
          return {
            data: [
              {
                ...fastModeModel(true),
                serviceTiers: failure === "catalog" ? [] : fastModeModel(true).serviceTiers,
              },
            ],
          };
        }
        if (method === "turn/start") {
          const fields = request as { serviceTier?: string | null; serviceTierForTurn?: string };
          const tier =
            fields.serviceTierForTurn === "default"
              ? null
              : (fields.serviceTierForTurn ?? fields.serviceTier);
          tiers.push(tier);
          if (tier) {
            throw new CodexAppServerRpcError(
              { code: -32602, message: `serviceTier ${tier} is not supported` },
              "turn/start",
            );
          }
        }
        return undefined;
      });
      const params = createParams(sessionFile, workspaceDir);
      params.fastMode = "ultrafast";
      const onSpeedFallback = vi.fn();
      params.onSpeedFallback = onSpeedFallback;
      const run = runCodexAppServerAttempt(params);
      await run.waitForTurnAccepted();
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
      expect(tiers).toEqual(failure === "catalog" ? [null] : ["ultrafast", "priority", null]);
      expect(onSpeedFallback).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ requested: "ultrafast", selected: "standard" }),
      );
    },
  );

  it.each(["priority", "default"] as const)(
    "keeps a native %s retry local to its turn",
    async (selected) => {
      const { sessionFile, workspaceDir } = createRunPaths();
      const requests: Array<{ serviceTier?: string | null; serviceTierForTurn?: string }> = [];
      const harness = createStartedThreadHarness(async (method, request) => {
        if (method === "model/list") {
          return { data: [fastModeModel(true)] };
        }
        if (method === "turn/start") {
          const fields = request as { serviceTier?: string | null; serviceTierForTurn?: string };
          requests.push({ ...fields });
          const tier = fields.serviceTierForTurn ?? fields.serviceTier ?? "default";
          if (tier !== selected) {
            throw new CodexAppServerRpcError(
              { code: -32602, message: `serviceTier ${tier} is not supported` },
              "turn/start",
            );
          }
        }
        return undefined;
      });
      const params = createParams(sessionFile, workspaceDir);
      params.fastMode = "ultrafast";
      const run = runCodexAppServerAttempt(params);
      await run.waitForTurnAccepted();
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
      await run;
      expect(requests.map(({ serviceTier }) => serviceTier)).toEqual(
        selected === "priority"
          ? ["ultrafast", "ultrafast"]
          : ["ultrafast", "ultrafast", "ultrafast"],
      );
      expect(requests.map(({ serviceTierForTurn }) => serviceTierForTurn)).toEqual(
        selected === "priority" ? [undefined, "priority"] : [undefined, "priority", "default"],
      );
      expect(requireCodexThreadForkSettings(harness.client, "thread-1").turn.serviceTier).toBe(
        "ultrafast",
      );
    },
  );

  it("binds an accepted native turn before awaiting its speed notice", async () => {
    const { sessionFile, workspaceDir } = createRunPaths();
    const harness = createStartedThreadHarness(async (method) =>
      method === "model/list" ? { data: [fastModeModel(false)] } : undefined,
    );
    const entered = Promise.withResolvers<void>();
    const recorded = Promise.withResolvers<void>();
    let accepted = false;
    let acceptedAtNotice = false;
    const params = createParams(sessionFile, workspaceDir);
    params.fastMode = "ultrafast";
    params.onExecutionPhase = ({ phase }) => {
      accepted ||= phase === "turn_accepted";
    };
    params.onSpeedFallback = async () => {
      acceptedAtNotice = accepted;
      entered.resolve();
      await recorded.promise;
    };
    const run = runCodexAppServerAttempt(params);
    await entered.promise;
    try {
      expect(acceptedAtNotice).toBe(true);
      await run.waitForTurnAccepted();
      for (let index = 0; index < 300; index += 1) {
        await harness.notify({
          method: "item/agentMessage/delta",
          params: { threadId: "thread-1", turnId: "turn-1", itemId: "message-1", delta: "x" },
        });
      }
      await harness.completeTurn({ threadId: "thread-1", turnId: "turn-1" });
    } finally {
      recorded.resolve();
    }
    expect(readAttemptTerminal(await run).promptError).toBeNull();
  });

  it("surfaces a native tier rejection after acceptance without replaying the turn", async () => {
    const { sessionFile, workspaceDir } = createRunPaths();
    const harness = createStartedThreadHarness(async (method) =>
      method === "model/list" ? { data: [fastModeModel(true)] } : undefined,
    );
    const params = createParams(sessionFile, workspaceDir);
    params.fastMode = "ultrafast";
    params.onSpeedFallback = vi.fn();
    const run = runCodexAppServerAttempt(params);
    await run.waitForTurnAccepted();
    const error = {
      message: "400 service_tier ultrafast is not supported for this model",
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } },
    };
    await harness.notify({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "failed", items: [], error },
      },
    });
    const result = await run;
    expect(readAttemptTerminal(result).promptError).toMatchObject({
      message: error.message,
      status: 400,
    });
    expect(readAttemptTerminal(result).promptErrorSource).toBe("prompt");
    expect(harness.requests.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    expect(params.onSpeedFallback).not.toHaveBeenCalled();
  });
}
