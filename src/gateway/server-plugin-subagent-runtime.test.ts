import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import { FailoverError } from "../agents/failover-error.js";
import type { runIsolatedCompletion } from "../agents/isolated-completion.js";
import { refreshPreparedModelRuntimeSnapshots } from "../agents/prepared-model-runtime.js";
import {
  resolveCommandReplyExpectation,
  resolveReplyCompletion,
} from "../agents/reply-completion.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import {
  getOwnedSessionTranscriptWriterFence,
  withOwnedSessionTranscriptWrites,
} from "../config/sessions/transcript-write-context.js";
import {
  areDiagnosticsEnabledForProcess,
  getInternalDiagnosticEventSequence,
  onInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
} from "../infra/diagnostic-events.js";
import {
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimePluginScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { withPluginSubagentRequesterContext } from "../plugins/runtime/subagent-requester-context.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import * as commandQueue from "../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../process/command-queue.test-support.js";
import { CommandLane } from "../process/lanes.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { createKernelFixture, closeKernelFixture } from "./server-kernel.fixture-test-support.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";
import * as inProcessDispatch from "./server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import {
  createGatewaySubagentRuntime,
  resolvePluginSubagentOverridePolicies,
} from "./server-plugin-subagent-runtime.js";
import { createParentTranscriptWriteContext } from "./server-plugin-transcript.test-support.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";
const isolated = vi.hoisted(() => vi.fn<typeof runIsolatedCompletion>());
const normalizeProviderModelIdWithRuntime = vi.hoisted(() =>
  vi.fn<(params: { provider: string; context: { modelId: string } }) => string | undefined>(
    () => undefined,
  ),
);
vi.mock("../agents/isolated-completion.js", () => ({ runIsolatedCompletion: isolated }));
vi.mock("../agents/provider-model-normalization.runtime.js", () => ({
  normalizeProviderModelIdWithRuntime,
}));
const PLUGIN_ID = "test-completion";
type CompleteParams = Parameters<PluginRuntime["subagent"]["complete"]>[0];
let config: OpenClawConfig;
let context: GatewayRequestContext | undefined;
let lifetime: AbortController;
function createRuntime() {
  return createGatewaySubagentRuntime(
    () => context,
    resolvePluginSubagentOverridePolicies(config),
    lifetime.signal,
  );
}
function complete(runtime: PluginRuntime["subagent"], params: Partial<CompleteParams> = {}) {
  return withPluginRuntimePluginScope({ pluginId: PLUGIN_ID }, () =>
    runtime.complete({ agentId: "research", message: "Review these notes", ...params }),
  );
}
function completeScoped(
  client: GatewayRequestOptions["client"],
  params: Partial<CompleteParams> = {},
) {
  const runtime = createRuntime();
  return withPluginRuntimeGatewayRequestScope(
    { pluginId: PLUGIN_ID, client, isWebchatConnect: () => false },
    () => runtime.complete({ agentId: "research", message: "Review these notes", ...params }),
  );
}
const operatorProfile = {
  profileId: "completion-operator",
  displayName: "Completion operator",
  hasAvatar: false,
  updatedAt: 1,
};
function restrictOperatorAgents() {
  config.gateway = gatewayWithRole("limited", {
    agents: ["main"],
    scopes: ["operator.write"],
    sessions: { others: "none" },
  });
}
function blockSubagentSlots(count: number) {
  const gate = createDeferred();
  const work = Array.from({ length: count }, () =>
    commandQueue.enqueueCommandInLane(CommandLane.Subagent, () => gate.promise),
  );
  return { release: () => gate.resolve(), settled: () => Promise.all(work) };
}

beforeEach(() => {
  resetCommandQueueStateForTest();
  commandQueue.setCommandLaneConcurrency(CommandLane.Subagent, 3);
  normalizeProviderModelIdWithRuntime.mockReset().mockImplementation(() => undefined);
  isolated.mockReset().mockImplementation(async (params) => ({
    text: `${params.agentId}:${params.provider}/${params.model}`,
    provider: params.provider,
    model: params.model,
    owner: { kind: "harness", id: "test-runtime" },
  }));
  config = {
    agents: {
      defaults: { model: "test-provider/global-model" },
      entries: {
        main: { model: "test-provider/main-model" },
        research: { model: "test-provider/research-model@research-profile" },
      },
    },
  };
  setRuntimeConfigSnapshot(config);
  context = { getRuntimeConfig: () => config } as GatewayRequestContext;
  lifetime = new AbortController();
});

afterEach(() => {
  lifetime.abort();
  resetCommandQueueStateForTest();
  resetConfigRuntimeState();
  vi.restoreAllMocks();
});

describe("plugin wake reply policy", () => {
  const wake = { deliver: false, replyExpectation: "optional" } as const;
  const top = "agent:main:main";
  it.each([
    [{ ...wake, deliver: true }, undefined],
    [{ replyExpectation: "optional" }, "optional"],
    [{ ...wake, completionDelivery: "current-requester" }, undefined],
  ] as const)("forwards the reply expectation for %j", async (request, expected) => {
    const dispatch = vi
      .spyOn(inProcessDispatch, "dispatchGatewayMethodInProcess")
      .mockResolvedValue({ runId: "wake" });
    await withPluginSubagentRequesterContext(
      { sessionKey: "agent:main:requester", origin: { channel: "webchat", to: "requester" } },
      () => createRuntime().run({ sessionKey: top, message: "Check for updates", ...request }),
    );
    const [, wire, options] = dispatch.mock.calls[0]!;
    expect(wire.replyExpectation).toBe(expected);
    expect(options).not.toHaveProperty("replyExpectation");
  });

  const child = "agent:main:subagent:worker";
  it.each([
    [child, undefined, {}, "missing"],
    [child, { spawnDepth: 0 }, { lane: "subagent" }, "missing"],
    [child, { spawnDepth: 0 }, { inputProvenance: { kind: "external_user" } }, "silent"],
    ["agent:main:dashboard:worker", { spawnedBy: top }, {}, "missing"],
  ] as const)("settles %s with %j and %j", (sessionKey, sessionEntry, opts, silent) => {
    const expectation = resolveCommandReplyExpectation({
      cfg: config,
      sessionKey,
      sessionEntry,
      opts: { ...opts, replyExpectation: "allow-authored-silence" },
    });
    expect(
      ["NO_REPLY\n", "Updated.", ""].map((rawText) => {
        const { disposition } = prepareAgentRunTerminalReply({ rawText }).terminalReply;
        return resolveReplyCompletion(
          expectation ?? "required",
          disposition === "visible" ? "ready" : disposition,
        ).outcome;
      }),
    ).toEqual([silent, "ready", "missing"]);
  });
});

it.each(["independent", "early", "late", "direct"])(
  "settles a dashboard wake through the in-process Gateway (%s)",
  { timeout: 90_000 },
  async (timing) => {
    const fixture = await createKernelFixture("plugin-wake-lane");
    const release = createDeferred();
    const paused = createDeferred();
    let completions = 0;
    const provider = createServer((req, res) => {
      if (req.url !== "/v1/responses") {
        res.writeHead(404).end();
        return;
      }
      completions++;
      if (timing !== "independent" && completions === 1) {
        writeToolCall(res, "sessions_yield", { waitFor: "message" });
        return;
      }
      const reply = () =>
        writeOpenAiResponsesText(res, {
          text: "NO_REPLY",
          responseId: randomUUID(),
          messageId: randomUUID(),
        });
      if (timing === "late") {
        release.resolve();
        void paused.promise.then(reply);
      } else {
        reply();
      }
    });
    let kernel: Awaited<ReturnType<typeof fixture.open>> | undefined;
    try {
      const model = buildMockOpenAiResponsesProvider((await listenLoopback(provider)) + "/v1");
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            workspace: fixture.state.workspaceDir,
            skipBootstrap: true,
            model: { primary: model.modelRef },
            models: { [model.modelRef]: { agentRuntime: { id: "openclaw" } } },
          },
        },
        models: {
          providers: {
            [model.providerId]: { ...model.config, request: { allowPrivateNetwork: true } },
          },
        },
      };
      await fixture.configure(cfg);
      kernel = await fixture.open();
      await refreshPreparedModelRuntimeSnapshots(kernel.gatewayRequestContext.getRuntimeConfig(), {
        gatewayLifecycle: true,
        catalogMode: "static",
        allowGatewaySubagentBinding: true,
      });
      kernel.kernel.setDispatchReady(true);
      await kernel.kernel.unlockStartupMethods();
      kernel.kernel.markSidecarsReady();
      const resolveGatewayContext = kernel.resolvePluginGatewayContext;
      const runtime = createGatewaySubagentRuntime(resolveGatewayContext);
      const wait = (runId: string) => runtime.waitForRun({ runId, timeoutMs: 30_000 });
      const sessionKey = `agent:main:dashboard:background-check-${timing}`;
      if (timing !== "independent") {
        const requester = `agent:main:dashboard:requester-${timing}`;
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: requester },
          { sessionId: randomUUID(), updatedAt: Date.now() },
        );
        const observer =
          await import("../agents/subagents/registry/subagent-registry-completion-runtime.js");
        const observe = observer.prepareSubagentTerminalObservation;
        vi.spyOn(observer, "prepareSubagentTerminalObservation").mockImplementation(
          async (input) => {
            if (!input.yielded) {
              return observe(input);
            }
            await release.promise;
            const result = await observe(input);
            paused.resolve();
            return result;
          },
        );
        const initial = await withPluginSubagentRequesterContext(
          { sessionKey: requester, origin: { channel: "webchat", to: "requester" } },
          () =>
            runtime.run({ sessionKey, message: "Wait", completionDelivery: "current-requester" }),
        );
        await expect(wait(initial.runId)).resolves.toMatchObject({ yielded: true });
        if (timing !== "late") {
          release.resolve();
          await paused.promise;
        }
      }
      const wake = {
        sessionKey,
        message: "Check for updates",
        deliver: false,
        replyExpectation: "optional",
      } as const;
      const { runId } =
        timing === "direct"
          ? await inProcessDispatch.dispatchGatewayMethodInProcess<{ runId: string }>(
              "agent",
              { ...wake, idempotencyKey: randomUUID() },
              { operatorRoleActor: { kind: "system" }, resolveGatewayContext },
            )
          : await runtime.run({ ...wake, lane: "subagent" });
      const result = await wait(runId);
      if (timing === "independent") {
        expect(result).toMatchObject({ status: "ok", terminalReply: { disposition: "silent" } });
        expect(completions).toBe(1);
      } else {
        expect(result.status).toBe("error");
        expect(result.error).toContain("No answer was returned");
      }
    } finally {
      release.resolve();
      await closeKernelFixture(kernel, fixture.state, () => closeHttpServer(provider));
    }
  },
);

describe("plugin background completions", () => {
  it("isolates completion from its caller transcript writer", async () => {
    isolated.mockImplementationOnce(async (params) => {
      expect(getOwnedSessionTranscriptWriterFence()).toBeUndefined();
      return {
        text: "Independent completion",
        provider: params.provider,
        model: params.model,
        owner: { kind: "harness", id: "test-runtime" },
      };
    });
    await withOwnedSessionTranscriptWrites(createParentTranscriptWriteContext(), async () => {
      await expect(complete(createRuntime())).resolves.toEqual({
        text: "Independent completion",
      });
      expect(getOwnedSessionTranscriptWriterFence()).toMatchObject({
        expectedWriterRunId: "parent-run",
      });
    });
  });

  it("queues plugin completions behind the configured subagent cap", async () => {
    commandQueue.setCommandLaneConcurrency(CommandLane.Subagent, 1);
    const slot = createDeferred();
    const active = commandQueue.enqueueCommandInLane(CommandLane.Subagent, () => slot.promise);
    const background = "background:core:completion-test";
    commandQueue.publishLaneConfiguration({
      lanes: { [background]: 3 },
      groups: { "background-work": { budget: 3, members: [background] } },
    });
    const backgroundWork = Promise.all(
      Array.from({ length: 3 }, () =>
        commandQueue.enqueueCommandInLane(background, () => slot.promise, {
          priority: "background",
        }),
      ),
    );
    const enqueued = createDeferred();
    const diagnosticsEnabled = areDiagnosticsEnabledForProcess();
    const cursor = getInternalDiagnosticEventSequence();
    let count = 0;
    setDiagnosticsEnabledForProcess(true);
    const stopObserving = onInternalDiagnosticEvent((event) => {
      if (event.type === "queue.lane.enqueue" && event.seq > cursor && ++count === 2) {
        enqueued.resolve();
      }
    });
    const controller = new AbortController();
    const runtime = createRuntime();
    const first = complete(runtime, { signal: controller.signal });
    const second = withPluginRuntimePluginScope({ pluginId: "other-plugin" }, () =>
      runtime.complete({ agentId: "research", message: "Review", signal: controller.signal }),
    );
    try {
      await awaitGateBeforeSettlement(enqueued.promise, Promise.all([first, second]), "not queued");
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent)).toMatchObject({
        activeCount: 1,
        queuedCount: 2,
        maxConcurrent: 1,
      });
      expect(isolated).not.toHaveBeenCalled();
    } finally {
      stopObserving();
      setDiagnosticsEnabledForProcess(diagnosticsEnabled);
      controller.abort(new Error("completion cancelled"));
      slot.resolve();
      await Promise.all([
        expect(first).rejects.toThrow("completion cancelled"),
        expect(second).rejects.toThrow("completion cancelled"),
        active,
        backgroundWork,
      ]);
    }
  });

  it.each([
    {
      name: "untrusted plugin",
      subagent: undefined,
      model: "test-provider/override",
    },
    {
      name: "auth profile outside allowlist",
      subagent: { allowModelOverride: true, allowedModels: ["test-provider/override"] },
      model: "test-provider/override@other-profile",
    },
    {
      name: "invalid allowlist",
      subagent: { allowModelOverride: true, allowedModels: ["not-a-model-ref"] },
      model: "test-provider/override",
    },
  ])("applies existing subagent override policy for $name", async ({ subagent, model }) => {
    config.plugins = { entries: { [PLUGIN_ID]: { subagent } } };
    await expect(complete(createRuntime(), { model })).rejects.toThrow(
      /not trusted|not allowlisted|none of the entries/u,
    );
    expect(isolated).not.toHaveBeenCalled();
  });

  it.each(["operator.write", "operator.admin"])(
    "retains request-scoped %s model override authority",
    async (scope) => {
      const result = completeScoped(createSyntheticPluginRuntimeClient({ scopes: [scope] }), {
        model: "test-provider/override",
      });
      if (scope === "operator.admin") {
        await expect(result).resolves.toEqual({ text: "research:test-provider/override" });
      } else {
        await expect(result).rejects.toThrow("override is not authorized");
        expect(isolated).not.toHaveBeenCalled();
      }
    },
  );

  it("requires write scope even when using the agent's default model", async () => {
    await expect(
      completeScoped(createSyntheticPluginRuntimeClient({ scopes: ["operator.read"] })),
    ).rejects.toThrow("missing scope: operator.write");
    expect(isolated).not.toHaveBeenCalled();
  });

  it("keeps operator agent ceilings while admitting genuine background work", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      restrictOperatorAgents();
      const profile = ensureProfileForEmail("completion-ceiling@example.com");
      const client = createSyntheticPluginRuntimeClient({
        scopes: ["operator.write"],
        authenticatedUserProfile: { ...operatorProfile, profileId: profile.id },
      });
      await expect(completeScoped(client)).rejects.toThrow(
        'OpenClaw did not start a session with agent "research"',
      );
      expect(isolated).not.toHaveBeenCalled();
      await expect(completeScoped(client, { agentId: "main" })).resolves.toEqual({
        text: "main:test-provider/main-model",
      });
      await expect(complete(createRuntime())).resolves.toEqual({
        text: "research:test-provider/research-model",
      });
    });
  });

  it.each([true, false])(
    "preserves the original tool source through isolated model selection (allowed=%s)",
    async (allowed) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        config.gateway = gatewayWithRole("limited", {
          sessions: { others: "none" },
          agents: ["research"],
          scopes: ["operator.write"],
          modelPolicy: {
            sourceAgent: "research",
            allow: allowed ? ["test-provider/research-model"] : [],
          },
        });
        const profile = ensureProfileForEmail("completion-model-policy@example.com");
        const source = await prepareGatewayOperatorRunAuthority({
          client: createSyntheticPluginRuntimeClient({
            scopes: ["operator.write"],
            authenticatedUserProfile: { ...operatorProfile, profileId: profile.id },
          }),
          context: { getRuntimeConfig: () => config },
        });
        if (!source) {
          throw new Error("missing operator source");
        }
        try {
          const result = withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: "agent:main:completion-source",
              operatorAuthority: source.authority,
            },
            () => complete(createRuntime()),
          );
          if (allowed) {
            await expect(result).resolves.toEqual({
              text: "research:test-provider/research-model",
            });
            expect(isolated.mock.calls[0]?.[0].operatorAuthority).toBe(source.authority);
          } else {
            await expect(result).rejects.toThrow("operator role cannot use this model");
            expect(isolated).not.toHaveBeenCalled();
          }
        } finally {
          source.release();
        }
      });
    },
  );

  it("snapshots the authorized agent and credentials before queued request mutation", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      restrictOperatorAgents();
      const profile = ensureProfileForEmail("completion-mutation@example.com");
      config.agents!.entries!.main!.model = "test-provider/main-model@main-profile";
      const blockers = blockSubagentSlots(3);
      const queued = createDeferred();
      const enqueue = commandQueue.enqueueCommandInLane;
      vi.spyOn(commandQueue, "enqueueCommandInLane").mockImplementation((lane, task, options) =>
        enqueue(lane, task, {
          ...options,
          onQueued: () => {
            options?.onQueued?.();
            if (lane === "subagent") {
              queued.resolve();
            }
          },
        }),
      );
      const runtime = createRuntime();
      const request = { agentId: "main", message: "Review these notes" };
      const result = withPluginRuntimeGatewayRequestScope(
        {
          pluginId: PLUGIN_ID,
          client: createSyntheticPluginRuntimeClient({
            scopes: ["operator.write"],
            authenticatedUserProfile: { ...operatorProfile, profileId: profile.id },
          }),
          isWebchatConnect: () => false,
        },
        () => runtime.complete(request),
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await awaitGateBeforeSettlement(
        queued.promise,
        result,
        "Completion settled before its queue admission",
      );
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(1);
      request.agentId = "research";
      blockers.release();
      await blockers.settled();
      await expect(result).resolves.toEqual({ value: { text: "main:test-provider/main-model" } });
      expect(isolated).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "main",
          model: "main-model",
          authProfileId: "main-profile",
        }),
      );
    });
  });

  it.each(["runtime retirement", "binding replacement"])(
    "rechecks the host after profile verification awaits during %s",
    async (reason) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const profile = {
          ...operatorProfile,
          profileId: ensureProfileForEmail("verification-completion@example.test").id,
        };
        const entered = createDeferred();
        const verification = createDeferred();
        const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
        client.authenticatedGitHubIdentitySync = async () => {
          entered.resolve();
          await verification.promise;
          client.authenticatedUserProfile = profile;
          return { profileId: profile.profileId, updatedAt: Date.now() };
        };
        const result = completeScoped(client, { agentId: "main" });
        const rejected = expect(result).rejects.toThrow(
          /retired|current gateway instance binding/u,
        );
        await entered.promise;
        if (reason === "runtime retirement") {
          lifetime.abort(new Error("runtime retired"));
        } else {
          context = { getRuntimeConfig: () => config } as GatewayRequestContext;
        }
        verification.resolve();
        await rejected;
        expect(isolated).not.toHaveBeenCalled();
      });
    },
  );

  it.each(["queued", "running"])(
    "rejects %s work after inherited operator tool authority closes",
    async (phase) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const profile = {
          ...operatorProfile,
          profileId: ensureProfileForEmail("inherited-completion@example.test").id,
        };
        const blockers = blockSubagentSlots(phase === "queued" ? 3 : 0);
        const started = createDeferred();
        const cleanup = createDeferred();
        let runningSignal: AbortSignal | undefined;
        if (phase === "running") {
          isolated.mockImplementationOnce(async (params) => {
            runningSignal = params.abortSignal;
            started.resolve();
            await cleanup.promise;
            return {
              text: "late output",
              provider: params.provider,
              model: params.model,
              owner: { kind: "harness", id: "test-runtime" },
            };
          });
        }
        let rejected: Promise<void> | undefined;
        await inProcessDispatch.withOperatorToolGatewayAuthority(
          { authenticatedUserProfile: profile, scopes: ["operator.write"] },
          async () => {
            const result = complete(createRuntime());
            rejected = expect(result).rejects.toThrow("operator tool invocation authority expired");
            if (phase === "queued") {
              await vi.waitFor(() =>
                expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(
                  1,
                ),
              );
            } else {
              await started.promise;
            }
          },
        );
        if (phase === "running") {
          expect(runningSignal?.aborted).toBe(true);
        }
        blockers.release();
        cleanup.resolve();
        await rejected;
        await blockers.settled();
        expect(isolated).toHaveBeenCalledTimes(phase === "queued" ? 0 : 1);
      });
    },
  );

  it("revalidates the captured Gateway before inference after isolated preparation", async () => {
    const preparing = createDeferred();
    const finishPreparation = createDeferred();
    const inference = vi.fn();
    isolated.mockImplementationOnce(async (params) => {
      preparing.resolve();
      await finishPreparation.promise;
      params.assertCurrent?.();
      inference();
      return {
        text: "must not be generated",
        provider: params.provider,
        model: params.model,
        owner: { kind: "harness", id: "test-runtime" },
      };
    });
    const result = complete(createRuntime());
    const rejected = expect(result).rejects.toThrow("current gateway instance binding");
    await preparing.promise;
    context = { getRuntimeConfig: () => config } as GatewayRequestContext;
    finishPreparation.resolve();
    await rejected;
    expect(inference).not.toHaveBeenCalled();
  });

  it.each(["caller cancellation", "runtime retirement", "binding replacement"])(
    "never starts queued inference after %s",
    async (reason) => {
      const blockers = blockSubagentSlots(3);
      const controller = new AbortController();
      const result = complete(createRuntime(), { signal: controller.signal });
      const rejected = expect(result).rejects.toThrow(
        /cancelled|retired|current gateway instance binding/u,
      );
      await vi.waitFor(() =>
        expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(1),
      );
      if (reason === "caller cancellation") {
        controller.abort(new Error("caller cancelled"));
      } else if (reason === "runtime retirement") {
        lifetime.abort(new Error("runtime retired"));
      } else {
        context = {} as GatewayRequestContext;
      }
      blockers.release();
      await Promise.all([rejected, blockers.settled()]);
      expect(isolated).not.toHaveBeenCalled();
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent)).toMatchObject({
        activeCount: 0,
        queuedCount: 0,
      });
    },
  );

  it.each(["caller cancellation", "timeout"])(
    "holds capacity through cleanup after %s and rejects late output",
    async (reason) => {
      const blockers = blockSubagentSlots(2);
      const started = createDeferred();
      const aborted = createDeferred();
      const cleanup = createDeferred();
      let runningSignal: AbortSignal | undefined;
      isolated.mockImplementationOnce(async (params) => {
        runningSignal = params.abortSignal;
        runningSignal?.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await cleanup.promise;
        return {
          text: "late output",
          provider: params.provider,
          model: params.model,
          owner: { kind: "harness", id: "test-runtime" },
        };
      });
      const controller = new AbortController();
      const runtime = createRuntime();
      const first = complete(runtime, {
        signal: controller.signal,
        ...(reason === "timeout" ? { timeoutMs: 10 } : {}),
      });
      await started.promise;
      const second = complete(runtime);
      await vi.waitFor(() =>
        expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent).queuedCount).toBe(1),
      );
      const rejected =
        reason === "timeout"
          ? expect(first).rejects.toMatchObject({ name: "TimeoutError" })
          : expect(first).rejects.toThrow("caller cancelled");
      if (reason === "caller cancellation") {
        controller.abort(new Error("caller cancelled"));
      }
      await aborted.promise;
      expect(runningSignal?.aborted).toBe(true);
      expect(isolated).toHaveBeenCalledOnce();
      expect(commandQueue.getCommandLaneSnapshot(CommandLane.Subagent)).toMatchObject({
        activeCount: 3,
        queuedCount: 1,
      });
      cleanup.resolve();
      await rejected;
      await expect(second).resolves.toEqual({ text: "research:test-provider/research-model" });
      expect(isolated).toHaveBeenCalledTimes(2);
      blockers.release();
      await blockers.settled();
    },
  );

  function configureResearchFallbacks() {
    config.agents = {
      defaults: { model: "test-provider/global-model" },
      entries: {
        main: { model: "test-provider/main-model" },
        research: {
          model: {
            primary: "test-provider/research-model@research-profile",
            fallbacks: ["fallback-provider/fallback-model"],
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
  }

  it("fails over default plugin completions to the agent's configured model.fallbacks", async () => {
    configureResearchFallbacks();
    isolated.mockRejectedValueOnce(
      new FailoverError(
        "ExpiredTokenException: The security token included in the request is expired",
        {
          reason: "auth",
          provider: "test-provider",
          model: "research-model",
        },
      ),
    );
    isolated.mockResolvedValueOnce({
      text: "fallback-ok",
      provider: "fallback-provider",
      model: "fallback-model",
      owner: { kind: "harness", id: "test-runtime" },
    });
    await expect(complete(createRuntime())).resolves.toEqual({ text: "fallback-ok" });
    expect(isolated).toHaveBeenCalledTimes(2);
    expect(isolated.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        provider: "test-provider",
        model: "research-model",
        authProfileId: "research-profile",
      }),
    );
    expect(isolated.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        provider: "fallback-provider",
        model: "fallback-model",
        authProfileId: undefined,
      }),
    );
    expect(isolated.mock.calls[0]?.[0].abortSignal).toBe(isolated.mock.calls[1]?.[0].abortSignal);
  });

  it("keeps explicit plugin completion overrides on a single candidate", async () => {
    configureResearchFallbacks();
    config.plugins = {
      entries: {
        [PLUGIN_ID]: {
          subagent: { allowModelOverride: true, allowedModels: ["test-provider/override"] },
        },
      },
    };
    isolated.mockRejectedValueOnce(
      new FailoverError(
        "ExpiredTokenException: The security token included in the request is expired",
        {
          reason: "auth",
          provider: "test-provider",
          model: "override",
        },
      ),
    );
    await expect(complete(createRuntime(), { model: "test-provider/override" })).rejects.toThrow(
      /ExpiredTokenException|failover/i,
    );
    expect(isolated).toHaveBeenCalledOnce();
    expect(isolated.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        provider: "test-provider",
        model: "override",
      }),
    );
  });

  it.each([
    {
      name: "default selection",
      model: undefined as string | undefined,
      allowOverride: false,
    },
    {
      name: "explicit override",
      model: "alias-chain/latest@work",
      allowOverride: true,
    },
  ])(
    "preserves the resolved $name and its pinned profile through chained aliases",
    async ({ model, allowOverride }) => {
      normalizeProviderModelIdWithRuntime.mockImplementation(
        ({ provider, context: modelContext }) => {
          if (provider !== "alias-chain") {
            return undefined;
          }
          if (modelContext.modelId === "latest") {
            return "release";
          }
          if (modelContext.modelId === "release") {
            return "stable";
          }
          return undefined;
        },
      );
      config.agents = {
        defaults: { model: "test-provider/global-model" },
        entries: {
          main: { model: "test-provider/main-model" },
          research: {
            model: {
              primary: "alias-chain/latest@work",
              fallbacks: ["fallback-provider/fallback-model"],
            },
          },
        },
      };
      if (allowOverride) {
        config.plugins = {
          entries: {
            [PLUGIN_ID]: { subagent: { allowModelOverride: true } },
          },
        };
      }
      setRuntimeConfigSnapshot(config);

      await expect(complete(createRuntime(), model ? { model } : {})).resolves.toEqual({
        text: "research:alias-chain/release",
      });
      expect(isolated).toHaveBeenCalledOnce();
      expect(isolated.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          provider: "alias-chain",
          model: "release",
          authProfileId: "work",
        }),
      );
    },
  );
});
