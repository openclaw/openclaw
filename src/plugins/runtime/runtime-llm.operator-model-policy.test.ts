import {
  createPluginRegistryFixture,
  registerTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { NativeWebSearchBinding } from "../../agents/isolated-completion-types.js";
import { createOperationalRunInstanceRef } from "../../agents/operational-run-instance.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import type * as CompletionRuntime from "../../agents/simple-completion-runtime.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { ZERO_USAGE_FIXTURE } from "../../agents/test-helpers/usage-fixtures.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  runWithPluginSessionWorkAuthority,
  type PluginSessionWorkAuthority,
} from "../../gateway/plugin-session-work-authority.js";
import { createDirectChatContext } from "../../gateway/server-chat.agent-events.test-helpers.js";
import { chatRpc } from "../../gateway/server-methods/chat-rpc-fixture.test-support.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import { bindSessionRowProjection } from "../../gateway/session-row-projection-access.js";
import { createSessionRowProjection } from "../../gateway/session-row-projection.js";
import { roleClient, rolePolicyConfig } from "../../gateway/session-sharing.test-utils.js";
import { AsyncWorkScope, trackAsyncWork } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import * as profileReader from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { clearActivePluginRegistry, setActivePluginRegistry } from "../runtime.js";
import { createPluginRecord } from "../status.test-fixtures.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "./gateway-request-scope.js";
import { createRuntimeLlmFacade } from "./runtime-llm-facade.js";
import { createRuntimeLlm } from "./runtime-llm.runtime.js";
import type {
  LlmCompleteParams,
  LlmCompleteResult,
  LlmIsolatedAgentRuntimeCompleteParams,
} from "./runtime-llm.types.js";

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

function nativeSearchRequest(): LlmIsolatedAgentRuntimeCompleteParams {
  return {
    messages: [{ role: "user", content: "Find synthetic source candidates." }],
    execution: { mode: "isolated-agent-runtime", nativeWebSearch: true },
  };
}

async function withNativeSdkCaller(
  run: (fixture: {
    config: OpenClawConfig;
    operatorSignal: AbortSignal;
    invoke: <T>(complete: () => Promise<T>) => Promise<T>;
  }) => Promise<void>,
  sandboxRequired = false,
) {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const config: OpenClawConfig = {
      ...rolePolicyConfig(),
      agents: { ...cfg.agents, entries: { main: {}, worker: {} } },
    };
    if (sandboxRequired) {
      const role = config.gateway?.roles?.definitions?.write;
      if (!role) {
        throw new Error("Expected the write-role fixture.");
      }
      role.sandbox = "required";
    }
    setRuntimeConfigSnapshot(config);
    const profile = ensureProfileForEmail("native-sdk-reader@example.test");
    setUserProfileRole(profile.id, "write");
    const client = createOperatorClient({ profileId: profile.id, scopes: ["operator.write"] });
    const sessionKey = "agent:main:native-sdk";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId: "native-sdk",
        updatedAt: 1,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: profile.id },
      },
    );
    const projection = await createSessionRowProjection({ cfg: config, modelCatalog: [] });
    const context = bindSessionRowProjection(
      createContext([], () => config),
      () => projection,
    );
    const source = new AbortController();
    const authority = createTestOperatorAuthority({
      ...operatorSource,
      profileId: profile.id,
      readCurrentRoleFacts: () => ({ assignedRole: "write" }),
      modelPolicy: preparePolicy(),
      signal: source.signal,
    });
    const nativeWebSearch: NativeWebSearchBinding = {
      backendId: "test-native-runtime",
      provider: "test-provider",
      model: "allowed",
      tools: ["WebSearch"],
    };
    const caller = {
      agentId: "main",
      sessionKey,
      operatorAuthority: authority,
      operationalRunInstance: createOperationalRunInstanceRef("native-sdk"),
      nativeWebSearch,
      gatewayContextResolver: () => context,
      assertToolAllowed: () => {
        throw new Error("Native discovery must not invoke managed search.");
      },
    };
    try {
      await projection.ensureMaterialized();
      await run({
        config,
        operatorSignal: source.signal,
        invoke: (complete) =>
          withPluginRuntimeGatewayRequestScope(
            { client, context, pluginId: "test-plugin", isWebchatConnect: () => false },
            () => withGatewayToolCallerIdentity(caller, complete),
          ),
      });
    } finally {
      projection.dispose();
    }
  });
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

  it("rejects native search agent overrides despite host override permission", async () => {
    await withNativeSdkCaller(async ({ config, invoke }) => {
      const llm = createRuntimeLlm({
        getConfig: () => config,
        authority: {
          caller: { kind: "plugin", id: "test-plugin" },
          allowComplete: true,
          allowAgentIdOverride: true,
        },
      });
      await expectDenied(
        withWork(() => invoke(() => llm.complete({ ...nativeSearchRequest(), agentId: "worker" }))),
        "Plugin LLM completion cannot override the active session agent.",
      );
      expect(mocks.isolated).not.toHaveBeenCalled();
      expect(mocks.acquire).not.toHaveBeenCalled();
      expect(mocks.complete).not.toHaveBeenCalled();
    });
  });

  it("keeps recovered native search within the admitting plugin", async () => {
    const authorizeNativeWebSearch = vi.fn(async () => {});
    const borrowed: PluginSessionWorkAuthority = {
      target: { agentId: "main", sessionKey: "agent:main:accepted-native", sessionId: "accepted" },
      signal: new AbortController().signal,
      assertCurrent: () => {},
      assertToolAllowed: () => {},
      pluginId: "test-plugin",
      context: createContext(),
      nativeWebSearchBinding: {
        backendId: "test-native-runtime",
        provider: "test-provider",
        model: "allowed",
        authProfileId: "synthetic-owner-profile",
        tools: ["WebSearch"],
      },
      authorizeNativeWebSearch,
    };
    const llm = createRuntimeLlmFacade(() => cfg);
    const authority = operator();
    const invoke = (
      pluginId: string,
      params: LlmIsolatedAgentRuntimeCompleteParams,
      complete = llm.complete,
    ) =>
      withWork(() =>
        runWithPluginSessionWorkAuthority(borrowed, () =>
          asOperator(
            authority,
            () => {
              const scope = getPluginRuntimeGatewayRequestScope();
              if (!scope) {
                throw new Error("Expected the admitted request scope.");
              }
              return withPluginRuntimeGatewayRequestScope(
                { ...scope, context: borrowed.context, pluginId },
                () => complete(params),
              );
            },
            "request",
          ),
        ),
      );
    mocks.isolated.mockImplementationOnce(async (params) => {
      expect(authorizeNativeWebSearch).toHaveBeenCalled();
      params.assertCurrent?.();
      return isolatedAnswer();
    });
    await expect(invoke("test-plugin", nativeSearchRequest())).resolves.toMatchObject({
      text: "Allowed answer.",
    });
    expect(mocks.isolated).toHaveBeenLastCalledWith(
      expect.objectContaining({
        nativeWebSearch: borrowed.nativeWebSearchBinding,
        authProfileId: "synthetic-owner-profile",
      }),
    );
    authorizeNativeWebSearch.mockClear();
    mocks.isolated.mockClear();
    await expectDenied(invoke("other-plugin", nativeSearchRequest()));
    const bound = createRuntimeLlm({
      getConfig: () => cfg,
      authority: { caller: { kind: "plugin", id: "test-plugin" }, allowComplete: true },
    });
    await expectDenied(invoke("other-plugin", nativeSearchRequest(), bound.complete));
    expect(authorizeNativeWebSearch).not.toHaveBeenCalled();
    expect(mocks.isolated).not.toHaveBeenCalled();
    await expect(
      invoke("other-plugin", {
        ...nativeSearchRequest(),
        execution: { mode: "isolated-agent-runtime" },
      }),
    ).resolves.toMatchObject({ text: "Allowed answer." });
    expect(mocks.isolated).toHaveBeenLastCalledWith(
      expect.objectContaining({ nativeWebSearch: undefined }),
    );
  });

  it("retains native search authority through cleanup and refuses required sandboxing", async () => {
    await withNativeSdkCaller(async ({ config, invoke, operatorSignal }) => {
      const entered = createDeferredCore();
      const finish = createDeferredCore();
      const cleanup = createDeferredCore();
      const requestSource = new AbortController();
      let nativeSignal!: AbortSignal;
      mocks.isolated.mockImplementation(async (params) => {
        if (!params.abortSignal) {
          throw new Error("Native completion has no cancellation signal.");
        }
        nativeSignal = params.abortSignal;
        params.assertCurrent?.();
        entered.resolve();
        await finish.promise;
        params.assertCurrent?.();
        void trackAsyncWork(() => cleanup.promise);
        return {
          ...isolatedAnswer(),
          usage: { input: 3, output: 2 },
          diagnosticUsage: { input: 30, output: 20 },
        };
      });
      const work = new AsyncWorkScope();
      const pending = work.track(() =>
        invoke(() =>
          completion(config).complete({ ...nativeSearchRequest(), signal: requestSource.signal }),
        ),
      );
      try {
        await waitForWork(entered.promise, pending);
        expect(nativeSignal.aborted).toBe(false);
        finish.resolve();
        const result = await pending;
        expect(result.usage).toMatchObject({ inputTokens: 30, outputTokens: 20, totalTokens: 50 });
        expect(nativeSignal.aborted).toBe(false);
        expect(mocks.acquire).not.toHaveBeenCalled();
        expect(mocks.complete).not.toHaveBeenCalled();
      } finally {
        finish.resolve();
        cleanup.resolve();
        await Promise.allSettled([pending]);
        await work.drain();
      }
      expect(nativeSignal.aborted).toBe(true);
      expect(nativeSignal.reason).toMatchObject({ message: "Session access borrow released" });
      expect(operatorSignal.aborted).toBe(false);
      expect(requestSource.signal.aborted).toBe(false);
    });
    mocks.isolated.mockClear();
    await withNativeSdkCaller(async ({ config, invoke }) => {
      await expectDenied(
        withWork(() => invoke(() => completion(config).complete(nativeSearchRequest()))),
        expect.stringContaining("sandbox"),
      );
      expect(mocks.isolated).not.toHaveBeenCalled();
    }, true);
  });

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

it.each(["key only", "explicit override", "Stop"] as const)(
  "binds a registered plugin completion to the selected session (%s)",
  async (scenario) => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const pluginId = "knowledge";
      const sessionKey = "agent:work:selection";
      const config = {
        ...rolePolicyConfig(),
        agents: { ...cfg.agents, entries: { main: {}, work: {} } },
        plugins: {
          entries: { [pluginId]: { llm: { allowAgentIdOverride: scenario !== "key only" } } },
        },
      };
      setRuntimeConfigSnapshot(config);
      const client = roleClient("write", "session-writer");
      client.connId = "writer";
      const context = createDirectChatContext({ getRuntimeConfig: () => config });
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      if (scenario === "Stop") {
        pauseExecution("direct", async (signal) => {
          signal?.addEventListener("abort", () => resume.resolve(), { once: true });
          entered.resolve();
          await resume.promise;
          signal?.throwIfAborted();
        });
      }
      const { registry } = createPluginRegistryFixture(config);
      let pending!: Promise<LlmCompleteResult>;
      registerTestPlugin({
        config,
        registry,
        record: createPluginRecord({ id: pluginId }),
        register(api) {
          api.session.controls.registerSessionAction({
            id: "assess",
            handler: ({ agentId }) => {
              pending = api.runtime.llm.complete({ agentId, messages: [] });
              void pending.catch(() => {});
            },
          });
        },
      });
      setActivePluginRegistry(registry.registry);
      try {
        const response = await chatRpc(context, client, "plugins.sessionAction", {
          pluginId,
          actionId: "assess",
          sessionKey,
          ...(scenario === "key only" ? {} : { agentId: "work" }),
        });
        expect(response.slice(0, 2)).toEqual([true, { ok: true }]);
        if (scenario === "Stop") {
          await waitForWork(entered.promise, pending);
          await upsertSessionEntryCore(
            { agentId: "work", sessionKey },
            {
              sessionId: "selection",
              updatedAt: 1,
              visibility: "shared",
            },
          );
          const stopped = await chatRpc(context, client, "chat.abort", { sessionKey });
          expect(stopped.slice(0, 2)).toEqual([true, { ok: true, aborted: true, runIds: [] }]);
          await expect(pending).rejects.toMatchObject({ name: "AbortError" });
          expect(mocks.complete).not.toHaveBeenCalled();
        } else {
          await expect(pending).resolves.toMatchObject({ agentId: "work", audit: { sessionKey } });
        }
      } finally {
        resume.resolve();
        await Promise.allSettled([pending]);
        await clearActivePluginRegistry(registry.registry);
      }
    });
  },
);
