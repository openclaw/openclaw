import { AsyncLocalStorage } from "node:async_hooks";
import {
  createPluginRegistryFixture,
  registerTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import type * as CompletionRuntime from "../../agents/simple-completion-runtime.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { ZERO_USAGE_FIXTURE } from "../../agents/test-helpers/usage-fixtures.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import {
  addSessionMember,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  captureGatewayDeviceRevocation,
  retainGatewayDeviceRevocation,
} from "../../gateway/device-revocation.js";
import {
  createCoreGatewayMethodDescriptors,
  createGatewayMethodRegistry,
} from "../../gateway/methods/registry.js";
import { captureAmbientGatewayOperatorAuthority } from "../../gateway/operator-invocation-authority.js";
import { prepareGatewayOperatorRunAuthority } from "../../gateway/operator-run-authority.js";
import { runWithOperatorToolGatewayAuthority } from "../../gateway/operator-tool-gateway-authority.js";
import {
  runWithPluginSessionWorkAuthority,
  type PluginSessionWorkAuthority,
} from "../../gateway/plugin-session-work-authority.js";
import { handleGatewayRequest } from "../../gateway/server-methods.js";
import { handleChatAbortRequest } from "../../gateway/server-methods/chat-abort-handler.js";
import { handleChatSend } from "../../gateway/server-methods/chat-send-handler.js";
import {
  createChatAbortContext,
  invokeChatAbortHandler,
} from "../../gateway/server-methods/chat.abort.test-helpers.js";
import { pluginHostHookHandlers } from "../../gateway/server-methods/plugin-host-hooks.js";
import { readGatewayRequestMutationAuthority } from "../../gateway/server-methods/session-mutation-guards.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import { SessionMutationFactsUnavailableError } from "../../gateway/session-sharing-incognito.js";
import { roleClient, rolePolicyConfig } from "../../gateway/session-sharing.test-utils.js";
import { captureExecRequestOwners, withExecRequestTurn } from "../../infra/exec-request-context.js";
import {
  AsyncWorkScope,
  getAsyncWorkSignal,
  trackAsyncWork,
} from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as lazyRuntime from "../../shared/lazy-runtime.js";
import * as profileReader from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { disposePluginRegistryInstances } from "../runtime.js";
import { createPluginRecord } from "../status.test-fixtures.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "./gateway-request-scope.js";
import { createRuntimeLlmFacade } from "./runtime-llm-facade.js";
import { createRuntimeLlm } from "./runtime-llm.runtime.js";
import type {
  LlmCompleteParams,
  LlmIsolatedAgentRuntimeCompleteParams,
} from "./runtime-llm.types.js";
import { withSessionActionModelScope } from "./session-action-model-scope.js";

const mocks = vi.hoisted(() => ({
  acquire: vi.fn<typeof CompletionRuntime.acquireSimpleCompletionModelForAgent>(),
  complete: vi.fn<typeof CompletionRuntime.completeWithPreparedSimpleCompletionModel>(),
  select: vi.fn<typeof CompletionRuntime.resolveSimpleCompletionSelectionForAgent>(),
  isolated: vi.fn<typeof import("../../agents/isolated-completion.js").runIsolatedCompletion>(),
}));

vi.mock("../../agents/simple-completion-runtime.js", () => ({
  acquireSimpleCompletionModelForAgent: mocks.acquire,
  completeWithPreparedSimpleCompletionModel: mocks.complete,
  resolveSimpleCompletionSelectionForAgent: mocks.select,
}));
vi.mock("../../agents/isolated-completion.js", () => ({ runIsolatedCompletion: mocks.isolated }));

const cfg: OpenClawConfig = {
  agents: { entries: { main: {} }, defaults: { model: "test-provider/allowed" } },
};
const selection = { provider: "test-provider", modelId: "allowed", agentDir: "/tmp/model-policy" };
const operatorSource = {
  canonicalIdentity: null,
  profileId: "model-reader",
  scopes: ["operator.write"],
};
const preparePolicy = (allow = ["test-provider/allowed"]) =>
  prepareOperatorModelPolicy({ cfg, policy: { sourceAgent: "main", allow }, manifestPlugins: [] });

function preparedModel(modelId = "allowed", selectedId = "allowed") {
  return {
    async [Symbol.asyncDispose]() {},
    selection: { ...selection, modelId: selectedId },
    model: makeProviderModelFixture({
      provider: "test-provider",
      id: modelId,
      api: "openai-completions" as const,
      baseUrl: "https://fixture.invalid/v1",
    }),
    auth: { apiKey: "synthetic-test-key", source: "fixture", mode: "api-key" as const },
  };
}

function isolatedAnswer() {
  return {
    text: "Allowed answer.",
    provider: "test-provider",
    model: "allowed",
    owner: { kind: "harness" as const, id: "test-harness" },
  };
}

function requester() {
  const release = vi.fn();
  const retain = vi.fn(() => release);
  return {
    release,
    retain,
    authority: operator(retain),
  };
}

async function expectDenied(pending: Promise<unknown>, message?: unknown) {
  await expect(pending).rejects.toMatchObject({
    name: "LlmCompleteError",
    code: "LLM_COMPLETION_NOT_AUTHORIZED",
    ...(message ? { message } : {}),
  });
}

function waitForWork(started: Promise<unknown>, pending: Promise<unknown>) {
  return awaitGateBeforeSettlement(started, pending, "completion settled before work started");
}

function operator(retain?: () => () => void) {
  return createTestOperatorAuthority({
    ...operatorSource,
    retain,
    modelPolicy: preparePolicy(),
  });
}

type CompletionMode = "direct" | "isolated";
function request(mode: CompletionMode): LlmCompleteParams {
  const messages: LlmIsolatedAgentRuntimeCompleteParams["messages"] = [
    { role: "user", content: "Answer the synthetic question." },
  ];
  return mode === "isolated"
    ? { messages, model: "friendly-alias", execution: { mode: "isolated-agent-runtime" } }
    : { messages, model: "friendly-alias" };
}

function completion(config = cfg) {
  return createRuntimeLlm({
    getConfig: () => config,
    authority: {
      allowComplete: true,
      allowModelOverride: true,
      allowedModels: ["allowed", "blocked", "model-a", "model-b"].map(
        (id) => `test-provider/${id}`,
      ),
    },
  });
}

type OperatorSource =
  | "agent-tool"
  | "request"
  | "direct-tool"
  | "unbound-operator"
  | "missing-binding";

function asOperator<T>(
  authority: AdmittedRunOperatorAuthority,
  run: () => Promise<T>,
  source: OperatorSource = "agent-tool",
) {
  if (source === "agent-tool") {
    return withGatewayToolCallerIdentity(
      { agentId: "main", sessionKey: "agent:main:reader", operatorAuthority: authority },
      run,
    );
  }
  if (source === "request" || source === "missing-binding") {
    return withPluginRuntimeGatewayRequestScope(
      {
        client:
          source === "missing-binding"
            ? createSyntheticPluginRuntimeClient({
                operatorRoleActor: { kind: "operator", profileId: "model-reader" },
                scopes: ["operator.write"],
              })
            : {
                ...createOperatorClient(operatorSource),
                internal: { operatorRunAuthority: authority },
              },
        isWebchatConnect: () => source === "request",
      },
      run,
    );
  }
  return withOperatorToolGatewayAuthority(
    {
      authenticatedUserProfile: createOperatorClient(operatorSource).authenticatedUserProfile,
      scopes: ["operator.write"],
      ...(source === "direct-tool" ? { operatorRunAuthority: authority } : {}),
    },
    run,
  );
}

function completeAs(
  authority: AdmittedRunOperatorAuthority,
  mode: CompletionMode,
  source: OperatorSource = "agent-tool",
) {
  return withWork(() => asOperator(authority, () => completion().complete(request(mode)), source));
}

async function withWork<T>(run: () => Promise<T>): Promise<T> {
  const work = new AsyncWorkScope();
  try {
    return await work.track(run);
  } finally {
    await work.drain();
  }
}

function pauseExecution(mode: CompletionMode, wait: (signal?: AbortSignal) => Promise<unknown>) {
  if (mode === "direct") {
    mocks.acquire.mockImplementation(async ({ signal }) => {
      await wait(signal);
      return preparedModel();
    });
  } else {
    mocks.isolated.mockImplementation(async (params) => {
      await wait(params.abortSignal);
      params.assertCurrent?.();
      return isolatedAnswer();
    });
  }
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.select.mockReturnValue(selection);
  mocks.acquire.mockImplementation(async () => preparedModel());
  mocks.complete.mockImplementation(async (params) => {
    params.assertCurrent?.();
    return makeAgentAssistantMessage({
      content: [{ type: "text", text: "Allowed answer." }],
      api: "openai-completions",
      provider: "test-provider",
      model: "allowed",
      usage: { ...ZERO_USAGE_FIXTURE, input: 1, output: 1, totalTokens: 2 },
    });
  });
  mocks.isolated.mockImplementation(async (params) => {
    params.assertCurrent?.();
    return isolatedAnswer();
  });
});

describe("operator model policy on plugin completions", () => {
  it.each(["foreground", "recovery"] as const)(
    "binds each completion to the trusted %s target without granting overrides",
    async (mode) => {
      const llm = createRuntimeLlm({
        getConfig: () => cfg,
        authority: { allowComplete: true, allowAgentIdOverride: false },
      });
      const run = <T>(agentId: string, work: () => Promise<T>) =>
        mode === "foreground"
          ? withGatewayToolCallerIdentity(
              {
                agentId,
                sessionKey: `agent:${agentId}:accepted-work`,
                operatorAuthority: operator(),
              },
              work,
            )
          : runWithPluginSessionWorkAuthority(
              {
                target: {
                  agentId,
                  sessionKey: `agent:${agentId}:accepted-work`,
                  sessionId: "accepted",
                },
                signal: new AbortController().signal,
                assertCurrent: () => {},
                assertToolAllowed: () => {},
                pluginId: "example-plugin",
                context: createContext(),
              },
              () => asOperator(operator(), work, "direct-tool"),
            );
      for (const agentId of ["accepted-work", "main"]) {
        const result = await run(agentId, () => llm.complete({ messages: [] }));
        expect(result.agentId).toBe(agentId);
        expect(result.audit.sessionKey).toBe(`agent:${agentId}:accepted-work`);
        expect(mocks.acquire).toHaveBeenLastCalledWith(expect.objectContaining({ agentId }));
      }
      mocks.acquire.mockClear();
      await expect(
        run("accepted-work", () => llm.complete({ messages: [], agentId: "main" })),
      ).rejects.toThrow(/cannot override the (active session|target) agent/);
      expect(mocks.acquire).not.toHaveBeenCalled();
      const conflicting = createRuntimeLlm({
        getConfig: () => cfg,
        authority: { allowComplete: true, agentId: "main" },
      });
      await expect(
        run("accepted-work", () => conflicting.complete({ messages: [] })),
      ).rejects.toThrow("conflicts with the current invocation");
      expect(mocks.acquire).not.toHaveBeenCalled();
    },
  );

  it.each(
    (
      [
        { mode: "foreground", permission: "none" },
        { mode: "foreground", permission: "plugin" },
        { mode: "foreground", permission: "host" },
        { mode: "foreground", permission: "host-denied" },
        { mode: "recovery", permission: "none" },
        { mode: "recovery", permission: "plugin" },
        { mode: "recovery", permission: "host" },
        { mode: "recovery", permission: "host-denied" },
      ] as const
    ).flatMap((row) => [
      { ...row, bound: false },
      { ...row, bound: true },
    ]),
  )(
    "preserves $mode cross-agent permission from $permission (bound=$bound)",
    async ({ mode, permission, bound }) => {
      const llm = createRuntimeLlm({
        getConfig: () => ({
          ...cfg,
          plugins: {
            entries: {
              "test-plugin": {
                llm: {
                  allowAgentIdOverride: permission === "plugin" || permission === "host-denied",
                },
              },
            },
          },
        }),
        authority: {
          caller: { kind: "plugin", id: "test-plugin" },
          allowComplete: true,
          ...(bound ? { agentId: "accepted-work" } : {}),
          ...(permission === "host" ? { allowAgentIdOverride: true } : {}),
          ...(permission === "host-denied" ? { allowAgentIdOverride: false } : {}),
        },
      });
      const run = <T>(work: () => Promise<T>) =>
        mode === "foreground"
          ? withGatewayToolCallerIdentity(
              {
                agentId: "accepted-work",
                sessionKey: "agent:accepted-work:accepted",
                operatorAuthority: operator(),
              },
              work,
            )
          : runWithPluginSessionWorkAuthority(
              {
                target: {
                  agentId: "accepted-work",
                  sessionKey: "agent:accepted-work:accepted",
                  sessionId: "accepted",
                },
                signal: new AbortController().signal,
                assertCurrent: () => {},
                assertToolAllowed: () => {},
                pluginId: "test-plugin",
                context: createContext(),
              },
              () => asOperator(operator(), work, "direct-tool"),
            );
      const pending = withWork(() => run(() => llm.complete({ messages: [], agentId: "worker" })));
      if (mode === "foreground" && (permission === "plugin" || permission === "host")) {
        const agentId = bound ? "accepted-work" : "worker";
        await expect(pending).resolves.toMatchObject({
          agentId,
          audit: { sessionKey: "agent:accepted-work:accepted" },
        });
        expect(mocks.acquire).toHaveBeenCalledWith(expect.objectContaining({ agentId }));
      } else {
        await expect(pending).rejects.toMatchObject({ code: "LLM_COMPLETION_NOT_AUTHORIZED" });
        expect(mocks.acquire).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps original model restrictions on an authorized foreground agent override", async () => {
    mocks.select.mockReturnValue({ ...selection, modelId: "blocked" });
    const llm = createRuntimeLlm({
      getConfig: () => ({
        ...cfg,
        plugins: { entries: { "test-plugin": { llm: { allowAgentIdOverride: true } } } },
      }),
      authority: { caller: { kind: "plugin", id: "test-plugin" }, allowComplete: true },
    });
    await expect(
      withWork(() =>
        withGatewayToolCallerIdentity(
          {
            agentId: "accepted-work",
            sessionKey: "agent:accepted-work:accepted",
            operatorAuthority: operator(),
          },
          () => llm.complete({ messages: [], agentId: "worker" }),
        ),
      ),
    ).rejects.toThrow("cannot use this model");
    expect(mocks.select).toHaveBeenCalledWith(expect.objectContaining({ agentId: "worker" }));
    expect(mocks.acquire).not.toHaveBeenCalled();
  });

  it.each(["preparation", "provider"] as const)(
    "retains the borrowed-work fence across %s awaits",
    async (boundary) => {
      let active = true;
      const borrowed: PluginSessionWorkAuthority = {
        target: {
          agentId: "accepted-work",
          sessionKey: "agent:accepted-work:accepted",
          sessionId: "accepted",
        },
        signal: new AbortController().signal,
        assertCurrent: () => {
          if (!active) {
            throw new Error("borrow ended");
          }
        },
        assertToolAllowed: () => {},
        pluginId: "example-plugin",
        context: createContext(),
      };
      if (boundary === "preparation") {
        mocks.acquire.mockImplementation(async () => {
          await Promise.resolve();
          active = false;
          return preparedModel();
        });
      } else {
        const complete = mocks.complete.getMockImplementation()!;
        mocks.complete.mockImplementation(async (...args) => {
          const result = await complete(...args);
          active = false;
          return result;
        });
      }
      await expect(
        withWork(() =>
          runWithPluginSessionWorkAuthority(borrowed, () =>
            asOperator(operator(), () => completion().complete(request("direct")), "direct-tool"),
          ),
        ),
      ).rejects.toThrow("borrow ended");
      expect(mocks.complete).toHaveBeenCalledTimes(boundary === "provider" ? 1 : 0);
    },
  );

  it.each(["restricted model", "cancelled request", "replaced caller"] as const)(
    "preserves the original scoped requester during profile preparation: %s",
    async (scenario) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        const profile = ensureProfileForEmail("completion-reader@example.test");
        setUserProfileRole(profile.id, "reader");
        const context = createContext();
        const reader: GatewayOperatorRoleDefinition = {
          agents: [],
          sessions: { others: "none" },
          scopes: ["operator.write"],
          modelPolicy: { allow: ["test-provider/allowed"] },
        };
        context.getRuntimeConfig = () => ({
          ...cfg,
          gateway: { roles: { default: "reader", definitions: { reader } } },
        });
        const started = createDeferredCore();
        const resume = createDeferredCore();
        const source = new AbortController();
        let current = true;
        const release = vi.fn();
        const prepare = profileReader.prepareUserProfileIdentity;
        const spy = vi
          .spyOn(profileReader, "prepareUserProfileIdentity")
          .mockImplementation(async (...args) => {
            const prepared = await prepare(...args);
            started.resolve();
            await resume.promise;
            return {
              ...prepared,
              release: () => {
                release();
                prepared.release();
              },
            };
          });
        mocks.select.mockReturnValue({ ...selection, modelId: "blocked" });
        let scope: ReturnType<typeof getPluginRuntimeGatewayRequestScope>;
        const pending = withWork(() =>
          withPluginRuntimeGatewayRequestScope(
            {
              context,
              client: createOperatorClient({ profileId: profile.id, scopes: ["operator.write"] }),
              signal: source.signal,
              hasCurrentClientAuthority: () => current,
              isWebchatConnect: () => true,
            },
            () => {
              scope = getPluginRuntimeGatewayRequestScope();
              return completion().complete(request("direct"));
            },
          ),
        );
        const rejected = expect(pending).rejects.toThrow(
          scenario === "restricted model"
            ? "cannot use this model"
            : /authority|request ended|could not start/,
        );
        try {
          await Promise.race([started.promise, pending]);
          if (scenario === "cancelled request") {
            source.abort(new Error("request ended"));
            if (scope) {
              scope.signal = new AbortController().signal;
            }
          } else if (scenario === "replaced caller") {
            current = false;
            if (scope) {
              scope.hasCurrentClientAuthority = () => true;
            }
          }
          resume.resolve();
          await rejected;
          expect(mocks.acquire).not.toHaveBeenCalled();
          expect(mocks.complete).not.toHaveBeenCalled();
          expect(release).toHaveBeenCalledOnce();
        } finally {
          resume.resolve();
          await Promise.allSettled([pending]);
          spy.mockRestore();
        }
      });
    },
  );

  it.each(["restricted", "unrestricted"] as const)(
    "preserves admitted models and siblings from an initially %s source while denying the next start",
    async (initial) => {
      let policy =
        initial === "restricted"
          ? preparePolicy(["test-provider/model-a", "test-provider/model-b"])
          : undefined;
      const authority = createTestOperatorAuthority({
        ...operatorSource,
        get modelPolicy() {
          return policy;
        },
      });
      const firstStarted = createDeferredCore();
      const started = createDeferredCore();
      const finishA = createDeferredCore();
      const finishB = createDeferredCore();
      const signals = new Map<string, AbortSignal>();
      mocks.select.mockImplementation(({ modelRef }) => ({
        ...selection,
        modelId: modelRef ?? "model-a",
      }));
      mocks.acquire.mockImplementation(async ({ modelRef = "model-a" }) =>
        preparedModel(modelRef, modelRef),
      );
      const finishCompletion = mocks.complete.getMockImplementation();
      if (!finishCompletion) {
        throw new Error("completion fixture is unavailable");
      }
      mocks.complete.mockImplementation(async (params) => {
        const signal = params.options?.signal;
        if (!signal) {
          throw new Error("model execution has no cancellation signal");
        }
        signals.set(params.model.id, signal);
        if (params.model.id === "model-a") {
          firstStarted.resolve();
        }
        if (signals.size === 2) {
          started.resolve();
        }
        await (params.model.id === "model-a" ? finishA.promise : finishB.promise);
        return finishCompletion(params);
      });
      const work = new AsyncWorkScope();
      const llm = completion();
      const run = (model: string, source = authority) =>
        work.track(() => asOperator(source, () => llm.complete({ ...request("direct"), model })));
      const first = run("model-a");
      const second = waitForWork(firstStarted.promise, first).then(() => run("model-b"));
      try {
        await waitForWork(started.promise, Promise.all([first, second]));
        policy = preparePolicy(["test-provider/model-b"]);
        expect(signals.get("model-a")?.aborted).toBe(false);
        expect(signals.get("model-b")?.aborted).toBe(false);
        const nextAuthority = createTestOperatorAuthority({
          ...operatorSource,
          modelPolicy: policy,
        });
        await expectDenied(
          run("model-a", nextAuthority),
          expect.stringContaining("cannot use this model"),
        );
        finishA.resolve();
        await expect(first).resolves.toMatchObject({ text: "Allowed answer." });
        finishB.resolve();
        await expect(second).resolves.toMatchObject({ text: "Allowed answer." });
      } finally {
        finishA.resolve();
        finishB.resolve();
        await Promise.allSettled([first, second]);
        await work.drain();
      }
    },
  );
  it.each([
    { mode: "direct", source: "agent-tool", denial: "selected model" },
    { mode: "isolated", source: "request", denial: "selected model" },
    { mode: "direct", source: "direct-tool", denial: "selected model" },
    { mode: "isolated", source: "unbound-operator", denial: "selected model" },
    { mode: "direct", source: "missing-binding", denial: "missing binding" },
    { mode: "direct", source: "agent-tool", denial: "prepared model" },
  ] as const)(
    "rejects $denial before $mode provider execution from $source",
    async ({ mode, source, denial }) => {
      if (denial === "selected model") {
        mocks.select.mockReturnValue({ ...selection, modelId: "blocked" });
      } else if (denial === "prepared model") {
        mocks.acquire.mockResolvedValue(preparedModel("blocked", "blocked"));
      }
      const authority = operator();
      await expectDenied(
        completeAs(authority, mode, source),
        denial === "missing binding"
          ? "Plugin model completion requires its current Gateway binding."
          : expect.stringContaining(
              source === "unbound-operator"
                ? "Plugin model completion requires its current Gateway binding."
                : "cannot use this model",
            ),
      );
      if (denial !== "prepared model") {
        expect(mocks.acquire).not.toHaveBeenCalled();
      }
      expect(mocks.complete).not.toHaveBeenCalled();
      expect(mocks.isolated).not.toHaveBeenCalled();
    },
  );

  it.each(["direct", "isolated"] as const)(
    "allows a resolved alias on %s completion",
    async (mode) => {
      if (mode === "direct") {
        mocks.acquire.mockResolvedValue(preparedModel("provider-execution-id"));
      }
      const authority = operator();
      await expect(
        completeAs(authority, mode, mode === "direct" ? "direct-tool" : "agent-tool"),
      ).resolves.toMatchObject({ text: "Allowed answer." });
    },
  );

  it("keeps the host-bound context engine independent of the ambient requester", async () => {
    mocks.select.mockReturnValue({ ...selection, modelId: "system-model" });
    mocks.acquire.mockResolvedValue(preparedModel("system-model", "system-model"));
    const llm = createRuntimeLlm({
      getConfig: () => cfg,
      authority: {
        caller: { kind: "context-engine", id: "summary" },
        agentId: "main",
        requiresBoundAgent: true,
        allowModelOverride: false,
        allowAgentIdOverride: false,
        allowComplete: true,
      },
    });
    await expect(
      withWork(() =>
        asOperator(operator(), () =>
          llm.complete({
            messages: [{ role: "user", content: "Summarize the accepted context." }],
          }),
        ),
      ),
    ).resolves.toMatchObject({ text: "Allowed answer." });
  });

  it.each(["direct", "isolated"] as const)(
    "stops %s work through the admitted Stop signal",
    async (mode) => {
      const controller = new AbortController();
      const stop = new Error("Stop requested");
      const started = createDeferredCore();
      const authority = createTestOperatorAuthority({
        ...operatorSource,
        signal: controller.signal,
      });
      pauseExecution(mode, async (signal) => {
        if (!signal) {
          throw new Error("operator signal missing");
        }
        started.resolve();
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(stop), { once: true });
        });
      });
      const pending = completeAs(authority, mode);
      await Promise.race([started.promise, pending]);
      controller.abort(stop);
      if (mode === "direct") {
        await expect(pending).rejects.toBe(stop);
      } else {
        await expect(pending).rejects.toMatchObject({
          name: "LlmCompleteError",
          code: "LLM_COMPLETION_ABORTED",
        });
      }
      expect(mocks.complete).not.toHaveBeenCalled();
    },
  );

  it.each(["direct", "isolated"] as const)(
    "retains the requester through %s cleanup after returning the answer",
    async (mode) => {
      const cleanup = createDeferredCore();
      const { authority, release, retain } = requester();
      if (mode === "direct") {
        mocks.acquire.mockImplementation(async () => ({
          ...preparedModel(),
          async [Symbol.asyncDispose]() {
            await cleanup.promise;
          },
        }));
      } else {
        mocks.isolated.mockImplementation(async () => {
          void trackAsyncWork(() => cleanup.promise);
          return isolatedAnswer();
        });
      }
      const work = new AsyncWorkScope();
      try {
        const pending = work.track(() =>
          asOperator(authority, () => completion().complete(request(mode))),
        );
        await expect(pending).resolves.toMatchObject({ text: "Allowed answer." });
        expect(retain).toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
      } finally {
        cleanup.resolve();
        await work.drain();
      }
      expect(release).toHaveBeenCalledTimes(retain.mock.calls.length);
    },
  );
});

it("binds an authorized session action through the lazy SDK without enabling overrides", async () => {
  const llm = createRuntimeLlmFacade(() => cfg);
  const target = {
    pluginId: "knowledge",
    target: { agentId: "work", sessionKey: "agent:work:main" },
    assertCurrent: vi.fn(),
    captureOperator: async () => {
      target.assertCurrent();
      return captureAmbientGatewayOperatorAuthority({
        missingBindingError: () => new Error("missing Gateway binding"),
        retainInherited: true,
      });
    },
  };
  const run = (
    agentId: string | undefined,
    agents = ["work"],
    after?: Promise<void>,
    signal?: AbortSignal,
    hasTarget = true,
  ) => {
    const deviceRequest = captureGatewayDeviceRevocation({}, {}, () => true);
    const releaseEarlier = hasTarget
      ? undefined
      : retainGatewayDeviceRevocation(deviceRequest.isCurrent);
    return withPluginRuntimeGatewayRequestScope(
      {
        isWebchatConnect: () => true,
        client: {
          ...createOperatorClient(operatorSource),
          internal: {
            operatorRunAuthority: createTestOperatorAuthority({
              ...operatorSource,
              rolePolicy: { sessionAccessCap: "none", sandboxRequired: false, agents },
              modelPolicy: preparePolicy(),
              retain: () => retainGatewayDeviceRevocation(deviceRequest.isCurrent)!,
              signal,
            }),
          },
        },
        pluginId: "knowledge",
      },
      async () => {
        let modelResult!: ReturnType<typeof llm.complete>;
        await withSessionActionModelScope(
          { ...target, target: hasTarget ? target.target : undefined },
          () => {
            const start = () => llm.complete({ agentId, messages: [] });
            modelResult = after ? after.then(start) : start();
          },
        );
        deviceRequest.release();
        return modelResult;
      },
    ).finally(() => {
      deviceRequest.release();
      releaseEarlier?.();
    });
  };
  expect((await run("work")).agentId).toBe("work");
  expect((await run(" Work ")).agentId).toBe("work");
  expect((await run(undefined, ["main"])).agentId).toBe("main");
  expect((await run("   ", ["main"])).agentId).toBe("main");
  expect(target.assertCurrent).toHaveBeenCalled();
  await expect(run("other")).rejects.toThrow(/cannot override/);
  await expectDenied(run("work", ["main"]));
  const settled = Promise.withResolvers<void>();
  const late = run("work", ["work"], settled.promise);
  await Promise.resolve();
  settled.resolve();
  await expectDenied(late);
  await expectDenied(run(undefined, ["main"], settled.promise));
  await expectDenied(run("main", ["main"], settled.promise));
  expect((await run(undefined, ["main"], undefined, undefined, false)).agentId).toBe("main");
  await expectDenied(run("main", ["main"], undefined, undefined, false));
  await expectDenied(run(undefined, ["main"], settled.promise, undefined, false));
  await expectDenied(run("main", ["main"], settled.promise, undefined, false));
  expect(mocks.acquire).toHaveBeenCalledTimes(5);
  mocks.acquire.mockImplementation(async ({ signal }) => {
    signal?.throwIfAborted();
    return preparedModel();
  });
  const stopped = new AbortController();
  const stopping = run("work", ["work"], undefined, stopped.signal);
  stopped.abort(new Error("Stopped model work"));
  await expect(stopping).rejects.toThrow("Stopped model work");
  expect(mocks.complete).toHaveBeenCalledTimes(5);
});

it("uses current sharing for selected actions with and without a stored session", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const config = {
      ...cfg,
      ...rolePolicyConfig(),
      agents: { ...cfg.agents, entries: { main: {}, work: {} } },
    };
    setRuntimeConfigSnapshot(config);
    const client = roleClient("view", "session-writer");
    const member = {
      identityId: client.authenticatedUserProfile!.profileId,
      addedBy: ensureProfileForEmail("creator@example.test").id,
    };
    const target = { agentId: "work", sessionKey: "agent:work:selection" };
    await upsertSessionEntryCore(target, {
      sessionId: "selection",
      updatedAt: 1,
      visibility: "read-only",
      createdActor: { type: "human", source: "profile", id: member.addedBy },
    });
    await addSessionMember(target, member);
    const pluginId = "knowledge";
    const { registry } = createPluginRegistryFixture(config);
    const llm = createRuntimeLlmFacade(() => config);
    let pending!: ReturnType<typeof llm.complete>;
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    const prepare = profileReader.prepareUserProfileIdentity;
    registerTestPlugin({
      config,
      registry,
      record: createPluginRecord({ id: pluginId }),
      register(api) {
        api.session.controls.registerSessionAction({
          id: "assess",
          handler: () => {
            vi.spyOn(profileReader, "prepareUserProfileIdentity").mockImplementationOnce(
              async (...args) => {
                const profile = await prepare(...args);
                entered.resolve();
                await resume.promise;
                return profile;
              },
            );
            pending = llm.complete({ agentId: target.agentId, messages: [] });
            void pending.catch(() => {});
          },
        });
      },
    });
    const methodRegistry = createGatewayMethodRegistry(
      createCoreGatewayMethodDescriptors(pluginHostHookHandlers),
      registry.registry,
    );
    const context = createContext([], () => config);
    context.getGatewayMethodRegistry = () => methodRegistry;
    const run = async (address: { sessionKey: string; agentId?: string } = target) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: {
          type: "req",
          id: "selection",
          method: "plugins.sessionAction",
          params: { pluginId, actionId: "assess", ...address },
        },
        context,
        methodRegistry,
        client,
        respond,
        isWebchatConnect: () => true,
        hasCurrentClientAuthority: () => true,
      });
      expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([true, { ok: true }]);
    };
    try {
      await run();
      await waitForWork(entered.promise, pending);
      await removeSessionMember(target, member.identityId);
      resume.resolve();
      await expectDenied(pending);
      expect(mocks.acquire).not.toHaveBeenCalled();
      await addSessionMember(target, member);
      await run();
      await expect(pending).resolves.toMatchObject({ agentId: "work" });
      expect(mocks.complete).toHaveBeenCalledOnce();
      await run({ sessionKey: "agent:work:before-creation" });
      await expect(pending).resolves.toMatchObject({ agentId: "work" });
    } finally {
      resume.resolve();
      vi.restoreAllMocks();
      await disposePluginRegistryInstances(registry.registry);
    }
  });
});

it.each([
  ["operator", "direct"],
  ["typed-stop", "direct"],
  ["preparation", "direct"],
  ["preparation", "isolated"],
  ["rejected-preparation", "direct"],
  ["rejected-preparation", "isolated"],
  ["loading", "direct"],
  ["provider", "direct"],
  ["loading", "isolated"],
  ["provider", "isolated"],
] as const)(
  "stops selected-session model work during %s in %s mode by its admitted requester and physical session",
  async (phase, mode) => {
    const selected = { agentId: "work", sessionKey: "agent:work:main" };
    const target = {
      ...selected,
      storePath: "selected-model-work/sessions.json",
      sessionId: "selected-incarnation",
    };
    const authority = operator();
    const preparationError = new SessionMutationFactsUnavailableError();
    const prepares =
      phase === "preparation" || phase === "rejected-preparation" || phase === "typed-stop";
    const loaded = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const teardown = new AbortController();
    const createLazyRuntimeSurface = lazyRuntime.createLazyRuntimeSurface;
    const loader = vi
      .spyOn(lazyRuntime, "createLazyRuntimeSurface")
      .mockImplementation((importer, select) =>
        createLazyRuntimeSurface(async () => {
          loaded.resolve();
          if (phase === "loading") {
            await resume.promise;
          }
          return importer();
        }, select),
      );
    const entered = Promise.withResolvers<AbortSignal>();
    pauseExecution(mode, async (signal) => {
      if (!signal) {
        throw new Error("selected-session Stop signal missing");
      }
      signal.throwIfAborted();
      entered.resolve(signal);
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () =>
            reject(
              signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)),
            ),
          { once: true },
        );
      });
    });
    const pause = async () => {
      getAsyncWorkSignal()?.addEventListener("abort", () => resume.resolve(), { once: true });
      loaded.resolve();
      await resume.promise;
    };
    const prepare = async () => {
      await pause();
      if (phase === "rejected-preparation") {
        throw preparationError;
      }
      return target;
    };
    const pending = withPluginRuntimeGatewayRequestScope(
      { pluginId: "knowledge", isWebchatConnect: () => false },
      () =>
        withSessionActionModelScope(
          {
            pluginId: "knowledge",
            target: selected,
            captureOperator: async () => {
              if (phase === "operator") {
                await pause();
              }
              return { authority };
            },
            resolveStopTarget: () => (prepares ? { prepare } : target),
          },
          () =>
            createRuntimeLlmFacade(() => cfg).complete({
              ...request(mode),
              model: undefined,
              agentId: "work",
              signal: teardown.signal,
            }),
        ),
    );
    void pending.catch(() => {});
    try {
      await waitForWork(loaded.promise, pending);
      const signal = phase === "provider" ? await entered.promise : undefined;
      const matchesRequester = (identity: {
        initiatingPersonalOperator?: AdmittedRunOperatorAuthority;
      }) => identity.initiatingPersonalOperator?.profileId === authority.profileId;
      captureExecRequestCancellation(
        { ...target, sessionId: "other-incarnation" },
        matchesRequester,
      ).cancel();
      captureExecRequestCancellation(target, () => false).cancel();
      expect(signal?.aborted ?? false).toBe(false);
      if (mode === "direct" && phase !== "loading" && phase !== "rejected-preparation") {
        const fixture = { scenario: "minimal", prepareProfileCatalog: true } as const;
        await withOpenClawTestState(fixture, async () => {
          const config = { agents: { entries: { main: {}, work: {} } } };
          setRuntimeConfigSnapshot(config);
          await upsertSessionEntryCore(selected, { sessionId: target.sessionId, updatedAt: 1 });
          const previous = { ...target, sessionId: "previous" };
          await withExecRequestTurn({ identity: previous }, async () => {
            const other = captureExecRequestOwners(previous)?.[0];
            const respond = await invokeChatAbortHandler({
              handler:
                phase === "typed-stop"
                  ? (options) =>
                      handleChatSend({
                        ...options,
                        params: { ...selected, message: "/stop", idempotencyKey: "stop" },
                      })
                  : handleChatAbortRequest,
              request: selected,
              client: { connId: "admin", connect: { scopes: ["operator.admin"] } },
              context: createChatAbortContext({
                getRuntimeConfig: () => config,
                getSessionEventSubscriberConnIds: () => new Set(),
              }),
            });
            expect(other?.signal.aborted).toBe(false);
            if (signal) {
              expect(signal.aborted).toBe(true);
            }
            expect(respond.mock.calls[0], `${phase} Stop receipt`).toEqual([
              true,
              { ok: true, aborted: true, runIds: [] },
            ]);
          });
        });
      } else {
        const stop = captureExecRequestCancellation(prepares ? {} : target, matchesRequester);
        expect(stop.cancel()).toBe(true);
        resume.resolve();
        await stop.settle();
      }
      if (mode === "isolated") {
        await expect(pending).rejects.toMatchObject({
          code: "LLM_COMPLETION_ABORTED",
          ...(phase === "rejected-preparation" ? { cause: preparationError } : {}),
        });
      } else if (phase === "rejected-preparation") {
        await expect(pending).rejects.toBe(preparationError);
      } else {
        await expect(pending).rejects.toThrow();
      }
      if (signal) {
        expect(signal.aborted).toBe(true);
      } else {
        expect(mocks.acquire).not.toHaveBeenCalled();
        expect(mocks.isolated).not.toHaveBeenCalled();
      }
      expect(mocks.complete).not.toHaveBeenCalled();
    } finally {
      teardown.abort();
      resume.resolve();
      await pending.catch(() => {});
      loader.mockRestore();
    }
  },
);

it("keeps selected isolated cleanup discoverable until Stop fully settles", async () => {
  const target = {
    agentId: "work",
    sessionKey: "agent:work:main",
    storePath: "selected-model-work/sessions.json",
    sessionId: "selected-incarnation",
  };
  const authority = operator();
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const teardown = new AbortController();
  const released = vi.fn();
  mocks.isolated.mockImplementation(async ({ abortSignal }) => {
    if (!abortSignal) {
      throw new Error("selected-session Stop signal missing");
    }
    void trackAsyncWork(async () => {
      await finish.promise;
      released();
    });
    entered.resolve();
    await new Promise<void>((_resolve, reject) => {
      abortSignal.addEventListener("abort", () => reject(new Error("Stopped isolated work")), {
        once: true,
      });
    });
    return isolatedAnswer();
  });
  const pending = withPluginRuntimeGatewayRequestScope(
    { pluginId: "knowledge", isWebchatConnect: () => false },
    () =>
      withSessionActionModelScope(
        {
          pluginId: "knowledge",
          target,
          captureOperator: async () => ({ authority }),
          resolveStopTarget: () => target,
        },
        () =>
          createRuntimeLlmFacade(() => cfg).complete({
            ...request("isolated"),
            model: undefined,
            agentId: "work",
            signal: teardown.signal,
          }),
      ),
  );
  void pending.catch(() => {});
  const matchesRequester = (identity: {
    initiatingPersonalOperator?: AdmittedRunOperatorAuthority;
  }) => identity.initiatingPersonalOperator?.profileId === authority.profileId;
  try {
    await waitForWork(entered.promise, pending);
    const stop = captureExecRequestCancellation(target, matchesRequester);
    expect(stop.cancel()).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "LLM_COMPLETION_ABORTED" });
    let settled = false;
    const settlement = stop.settle().then(() => {
      settled = true;
    });
    await nextEventLoopTurn();
    expect(settled).toBe(false);
    expect(released).not.toHaveBeenCalled();
    const later = captureExecRequestCancellation(target, matchesRequester);
    expect(later.owners).not.toHaveLength(0);
    later.cancel();
    finish.resolve();
    await Promise.all([settlement, later.settle()]);
    expect(released).toHaveBeenCalledOnce();
  } finally {
    teardown.abort();
    finish.resolve();
    await pending.catch(() => {});
  }
});

it("preserves the isolated abort code for an already-aborted default-agent action", async () => {
  const authority = operator();
  const pending = withPluginRuntimeGatewayRequestScope(
    { pluginId: "knowledge", isWebchatConnect: () => false },
    () =>
      withSessionActionModelScope(
        { pluginId: "knowledge", captureOperator: async () => ({ authority }) },
        () =>
          createRuntimeLlmFacade(() => cfg).complete({
            ...request("isolated"),
            model: undefined,
            signal: AbortSignal.abort(new Error("Stopped before completion")),
          }),
      ),
  );
  await expect(pending).rejects.toMatchObject({ code: "LLM_COMPLETION_ABORTED" });
  expect(mocks.isolated).not.toHaveBeenCalled();
});

it.each(["tool", "recovery"] as const)(
  "keeps an independent %s source ahead of a pending action's invalid request",
  async (source) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const profile = ensureProfileForEmail("independent-model-reader@example.test");
      setUserProfileRole(profile.id, "reader");
      const config: OpenClawConfig = {
        ...cfg,
        agents: { ...cfg.agents, entries: { main: {}, work: {} } },
        gateway: {
          roles: {
            default: "reader",
            definitions: {
              reader: {
                agents: ["work"],
                sessions: { others: "none" },
                scopes: ["operator.write"],
                modelPolicy: { sourceAgent: "work", allow: ["test-provider/allowed"] },
              },
            },
          },
        },
      };
      const context = createContext([], () => config);
      const client = createOperatorClient({ profileId: profile.id, scopes: ["operator.write"] });
      const independent = new AbortController();
      const device = captureGatewayDeviceRevocation(context, {}, () => true);
      const captured = await prepareGatewayOperatorRunAuthority({
        client,
        context,
        hasCurrentClientAuthority: device.isCurrent,
        invocationAuthority: {
          signal: independent.signal,
          assertCurrent: () => independent.signal.throwIfAborted(),
        },
      });
      if (!captured) {
        throw new Error("independent operator admission was unavailable");
      }
      const outer = new AbortController();
      const outerAuthority = readGatewayRequestMutationAuthority({
        req: { type: "req", id: "outer-action", method: "plugins.sessionAction" },
        client,
        signal: outer.signal,
      });
      const llm = createRuntimeLlmFacade(() => config);
      const target = { agentId: "work", sessionKey: "agent:work:independent" };
      const invoke = () => llm.complete({ messages: [] });
      const run = () =>
        withPluginRuntimeGatewayRequestScope(
          {
            context,
            client: { ...client, internal: { operatorRunAuthority: captured.authority } },
            signal: independent.signal,
            pluginId: "knowledge",
            isWebchatConnect: () => true,
          },
          () =>
            source === "tool"
              ? withGatewayToolCallerIdentity(
                  { ...target, operatorAuthority: captured.authority },
                  invoke,
                )
              : runWithPluginSessionWorkAuthority(
                  {
                    target: { ...target, sessionId: "independent" },
                    signal: independent.signal,
                    assertCurrent: () => independent.signal.throwIfAborted(),
                    assertToolAllowed: () => {},
                    pluginId: "knowledge",
                    context,
                  },
                  () =>
                    runWithOperatorToolGatewayAuthority(
                      {
                        authenticatedUserProfile: client.authenticatedUserProfile,
                        scopes: ["operator.write"],
                        operatorRunAuthority: captured.authority,
                        signal: independent.signal,
                        assertCurrent: () => independent.signal.throwIfAborted(),
                      },
                      invoke,
                    ),
                ),
        );
      try {
        expect((await withWork(run)).agentId).toBe("work");
        const result = await withWork(() =>
          withPluginRuntimeGatewayRequestScope(
            {
              context,
              client,
              signal: outer.signal,
              pluginId: "knowledge",
              isWebchatConnect: () => true,
            },
            () =>
              withSessionActionModelScope(
                {
                  pluginId: "knowledge",
                  target,
                  captureOperator: async () => {
                    outerAuthority.assertCurrent();
                    return captureAmbientGatewayOperatorAuthority({
                      missingBindingError: () => new Error("outer binding unavailable"),
                      retainInherited: true,
                    });
                  },
                },
                async () => {
                  outer.abort(new Error("outer action request ended"));
                  expect(() => outerAuthority.assertCurrent()).toThrow(
                    "outer action request ended",
                  );
                  expect(independent.signal.aborted).toBe(false);
                  return run();
                },
              ),
          ),
        );
        expect(result).toMatchObject({ agentId: "work", audit: { sessionKey: target.sessionKey } });
        expect(mocks.complete).toHaveBeenCalledTimes(2);
      } finally {
        captured.release();
        device.release();
      }
    });
  },
);

it("does not capture session-action authority after its async-work owner closes", async () => {
  const llm = createRuntimeLlmFacade(() => cfg);
  const device = captureGatewayDeviceRevocation({}, {}, () => true);
  const held: Array<() => void> = [];
  const released = vi.fn();
  const retain = vi.fn(() => {
    const release = retainGatewayDeviceRevocation(device.isCurrent);
    if (!release) {
      throw new Error("device source was not retained");
    }
    let active = true;
    const close = () => {
      if (active) {
        active = false;
        released();
        release();
      }
    };
    held.push(close);
    return close;
  });
  const authority = operator(retain);
  try {
    await withPluginRuntimeGatewayRequestScope(
      {
        client: {
          ...createOperatorClient(operatorSource),
          internal: { operatorRunAuthority: authority },
        },
        pluginId: "knowledge",
        isWebchatConnect: () => true,
      },
      () =>
        withSessionActionModelScope(
          {
            pluginId: "knowledge",
            target: { agentId: "work", sessionKey: "agent:work:closed-owner" },
            captureOperator: () =>
              captureAmbientGatewayOperatorAuthority({
                missingBindingError: () => new Error("missing Gateway binding"),
                retainInherited: true,
              }),
          },
          async () => {
            const work = new AsyncWorkScope();
            const resume = work.run(() => AsyncLocalStorage.snapshot());
            await work.drain();
            const failure: unknown = await resume(() =>
              llm.complete({ agentId: "work", messages: [] }),
            ).catch((error: unknown) => error);
            expect({
              failure,
              retained: retain.mock.calls.length,
              released: released.mock.calls.length,
            }).toMatchObject({
              failure: { name: "LlmCompleteError", code: "LLM_RUNTIME_LIFECYCLE" },
              retained: 0,
              released: 0,
            });
            expect(mocks.acquire).not.toHaveBeenCalled();
          },
        ),
    );
  } finally {
    for (const release of held) {
      release();
    }
    device.release();
  }
});
