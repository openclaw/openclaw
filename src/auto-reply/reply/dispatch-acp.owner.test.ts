import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { bindTestChannelParticipantAdmissionEvidence } from "../../../test/helpers/channel-admission-evidence.js";
import { getAcpSessionManager, testing } from "../../acp/control-plane/manager.js";
import { disposeAcpSessionManagerInstance } from "../../acp/control-plane/manager.lifecycle.js";
import {
  registerAcpRuntimeBackend,
  unregisterAcpRuntimeBackend,
} from "../../acp/runtime/registry.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import * as embeddedAgent from "../../agents/embedded-agent.js";
import { expectPendingQuestionAnswerClaimable } from "../../agents/harness/gateway-question-claim.test-support.js";
import { registerPendingAgentQuestion } from "../../agents/harness/gateway-question.js";
import { createChannelAdmissionAudit } from "../../channels/message-access/admission-evidence.js";
import {
  listSessionPendingInputs,
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import {
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type SessionBindingAdapter,
  type SessionBindingRecord,
} from "../../infra/outbound/session-binding-service.js";
import { tryDispatchAcpReplyHook } from "../../plugin-sdk/acp-runtime.js";
import { buildChannelInboundEventContext } from "../../plugin-sdk/channel-inbound.js";
import { resolveNativeCommandSessionTargets } from "../../plugin-sdk/command-auth-native.js";
import {
  getSessionBindingService,
  inspectRuntimeConversationBindingRoute,
} from "../../plugin-sdk/conversation-binding-runtime.js";
import {
  createPluginRecord,
  createPluginRegistry,
  createPluginRuntimeMock,
  disposePluginRegistryInstances,
  initializeGlobalHookRunner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../plugin-sdk/plugin-test-runtime.js";
import { createReplyDispatcher, dispatchInboundMessage } from "../../plugin-sdk/reply-runtime.js";
import { createLegacyPluginSdkReplyDispatch } from "../../plugins/legacy-sdk-reply-dispatch.js";
import {
  bindLegacyPluginSdkResourceHost,
  LegacyPluginSdkResourceHost,
} from "../../plugins/legacy-sdk-resource-host.js";
import {
  withPluginRuntimePluginScope,
  withPluginRuntimeRegistryScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  createUserTurnTranscriptRecorder,
  type UserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { bindCommandOwnerAuthority } from "../command-owner-authority.js";
import { tryDispatchAcpReplyCore } from "./dispatch-acp.js";
import { withFullRuntimeReplyConfig } from "./get-reply-fast-path.js";
import { claimInboundDedupe, resetInboundDedupe } from "./inbound-dedupe.js";
import { buildTestCtx } from "./test-ctx.js";

const steerTargets = vi.hoisted(() => new Set<string>());
const missingSteerTargets = vi.hoisted(() => new Set<string>());

// mock-isolation: `/acp steer --session` resolves its target through a hosted Gateway.
vi.mock("../../agents/tools/in-process-gateway.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/tools/in-process-gateway.js")>();
  return {
    ...actual,
    bindAgentToolGatewayRequest: (
      ...args: Parameters<typeof actual.bindAgentToolGatewayRequest>
    ): ReturnType<typeof actual.bindAgentToolGatewayRequest> => {
      const call = actual.bindAgentToolGatewayRequest(...args);
      return (async (request: Parameters<typeof call>[0]) => {
        const params = asOptionalRecord(request.params);
        const key = params?.key ?? params?.sessionId ?? params?.label;
        if (request.method !== "sessions.resolve" || typeof key !== "string") {
          return await call(request);
        }
        if (steerTargets.has(key)) {
          return { key, agentId: "work" };
        }
        return missingSteerTargets.has(key) ? {} : await call(request);
      }) as typeof call;
    },
  };
});

type AcpOwnerScenario = {
  question: "none" | "confirmed";
  bindingChange: "direct" | "stable" | "removed" | "unavailable" | "owner-changed" | "hint-removed";
};

const free = "agent:free-harness:acp:bound";
const ordinarySessionKey = "agent:free-harness:ordinary-bound";
const scenarios: Array<
  [string, AcpOwnerScenario["question"], AcpOwnerScenario["bindingChange"], string?]
> = [
  [free, "none", "direct"],
  [ordinarySessionKey, "none", "stable"],
  ["global", "confirmed", "stable", "main"],
  ["global", "none", "removed"],
  [ordinarySessionKey, "confirmed", "removed"],
  [free, "confirmed", "unavailable"],
  ["global", "none", "owner-changed", "main"],
  ["global", "confirmed", "hint-removed", "main"],
  ["global", "none", "hint-removed", "work"],
];

it.each(scenarios)(
  "preserves ACP target %s and input ownership (question=%s, binding=%s, fallback=%s)",
  async (sessionKey, question, bindingChange, fallbackAgentId) => {
    await withOpenClawTestState({ label: "acp-dispatch-owner" }, async (state) => {
      const cfg = {
        agents: {
          ownership: "explicit" as const,
          entries: { main: {}, work: {} },
          defaults: { workspace: state.workspaceDir },
        },
        session:
          sessionKey === "agent:free-harness:ordinary-bound"
            ? undefined
            : { scope: "global" as const },
        acp: { backend: "synthetic" },
        plugins: { enabled: false },
      };
      await state.writeConfig(cfg);
      const agentId = sessionKey === "global" ? "work" : "free-harness";
      const confirmedQuestion = question === "confirmed";
      const pendingQuestion = question !== "none";
      const bound = bindingChange !== "direct";
      const bindingUnavailable = bindingChange === "unavailable";
      const bindingRefused =
        bindingChange === "removed" ||
        bindingUnavailable ||
        bindingChange === "owner-changed" ||
        (bindingChange === "hint-removed" && fallbackAgentId !== agentId);
      let turns = 0;
      let recorder: UserTurnTranscriptRecorder | undefined;
      let sourceCommittedBeforeEffect = false;
      let sourceCommittedBeforeStart = false;
      const recordProcessed = vi.fn();
      const markIdle = vi.fn();
      const binding: SessionBindingRecord = {
        bindingId: "acp-owner-route",
        targetSessionKey: sessionKey,
        targetKind: "session",
        status: "active",
        boundAt: 1,
        conversation: { channel: "discord", accountId: "default", conversationId: "C123" },
        ...(sessionKey === "global" ? { metadata: { agentId: "work" } } : {}),
      };
      let currentBinding: SessionBindingRecord | null = binding;
      const adapter: SessionBindingAdapter = {
        channel: "discord",
        accountId: "default",
        listBySession: () => (currentBinding ? [currentBinding] : []),
        resolveByConversation: () => {
          if (bindingUnavailable && !currentBinding) {
            throw new Error("binding owner unavailable");
          }
          return currentBinding;
        },
      };
      if (bound) {
        registerSessionBindingAdapter(adapter);
      }
      const resolveQuestion = vi.fn(async () => {
        sourceCommittedBeforeEffect = recorder?.hasPersisted() === true;
        return {};
      });
      const claim = pendingQuestion
        ? registerPendingAgentQuestion({
            sessionKey,
            questionId: "ask_77777777777777777777777777777777",
            questions: [
              { id: "choice", header: "Choice", question: "Continue?", isOther: true, options: [] },
            ],
            answer: Promise.resolve({ status: "pending" }),
            gatewayCall: resolveQuestion,
          })
        : undefined;
      claim?.attachRegistration(Promise.resolve());
      registerAcpRuntimeBackend({
        id: "synthetic",
        runtime: {
          ownerAwareSessions: 1,
          async ensureSession(input) {
            return {
              ...input,
              backend: "synthetic",
              runtimeSessionName: `${input.agentId}/${input.sessionKey}`,
            };
          },
          async *runTurn({ handle }) {
            sourceCommittedBeforeEffect = recorder?.hasPersisted() === true;
            turns += 1;
            yield { type: "text_delta", text: `${handle.agentId} reply` };
            yield { type: "done" };
          },
          async cancel() {},
          async close() {},
        },
      });
      testing.resetAcpSessionManagerForTests();
      const manager = getAcpSessionManager();
      const delivered: string[] = [];
      const dispatcher = createReplyDispatcher({
        deliver: async (payload) => {
          if (payload.text) {
            delivered.push(payload.text);
          }
        },
      });
      try {
        await manager.initializeSession({
          cfg,
          sessionKey,
          agentId,
          agent: "fixture",
          mode: "persistent",
        });
        const entry = loadSessionEntryReadOnly({ agentId, sessionKey });
        if (!entry) {
          throw new Error("ACP fixture did not create its canonical session");
        }
        const target = { agentId, sessionKey, sessionId: entry.sessionId };
        recorder = createUserTurnTranscriptRecorder({
          input: { text: "hello", timestamp: 100, idempotencyKey: "acp-input:user" },
          target: { ...target, sessionEntry: entry, config: cfg },
        });
        expect(
          await recorder.stageApproved?.({ runId: "acp-input", assertCurrent: () => {} }),
        ).toBe(true);
        expect((await listSessionPendingInputs(target)).items).toHaveLength(1);
        const sourceOwner = fallbackAgentId ?? (sessionKey === "global" ? "work" : "main");
        const sourcePersistence = recorder.persistApproved.bind(recorder);
        vi.spyOn(recorder, "persistApproved").mockImplementation(async () => {
          const persisted = await sourcePersistence();
          if (bindingChange === "removed" || bindingUnavailable) {
            currentBinding = null;
          } else if (bindingChange === "owner-changed") {
            currentBinding = { ...binding, metadata: { agentId: "main" } };
          } else if (bindingChange === "hint-removed") {
            currentBinding = { ...binding, metadata: undefined };
          }
          return persisted;
        });
        const { route } = inspectRuntimeConversationBindingRoute({
          route: {
            agentId: sourceOwner,
            channel: "discord",
            accountId: "default",
            sessionKey: `agent:${sourceOwner}:discord:C123`,
            mainSessionKey: `agent:${sourceOwner}:main`,
            lastRoutePolicy: "session",
            matchedBy: "default",
          },
          inspection: { status: "available", binding },
        });
        const result = await tryDispatchAcpReplyCore({
          cfg,
          sessionKey,
          ctx: buildTestCtx({
            AgentId: sourceOwner,
            SessionKey: `agent:${sourceOwner}:main`,
            BodyForAgent: "hello",
            Provider: "webchat",
            Surface: "webchat",
            ...(bound
              ? buildChannelInboundEventContext({
                  channel: "discord",
                  accountId: "default",
                  from: "discord:user:U1",
                  sender: { id: "U1" },
                  conversation: { kind: "channel", id: "C123" },
                  route: { ...route, routeSessionKey: route.sessionKey },
                  reply: { to: "discord:C123" },
                  message: { rawBody: "hello" },
                })
              : {}),
          }),
          dispatcher,
          inboundAudio: false,
          shouldSendToolSummaries: async () => false,
          shouldSendFullToolDetails: async () => false,
          shouldRouteToOriginating: false,
          bypassForCommand: false,
          userTurnTranscriptRecorder: recorder,
          onAgentRunStart: () => {
            sourceCommittedBeforeStart = recorder?.hasPersisted() === true;
          },
          recordProcessed,
          markIdle,
        });
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
        expect(result).not.toBeNull();
        expect(turns).toBe(pendingQuestion || bindingRefused ? 0 : 1);
        expect(sourceCommittedBeforeEffect).toBe(!bindingRefused);
        if (!pendingQuestion) {
          expect(sourceCommittedBeforeStart).toBe(true);
        }
        expect((await listSessionPendingInputs(target)).items).toEqual([]);
        const transcript = await loadTranscriptEvents(target);
        expect(
          transcript.filter((event) => {
            const transcriptEntry = asOptionalRecord(event);
            const message = asOptionalRecord(transcriptEntry?.message);
            return (
              transcriptEntry?.type === "message" &&
              message?.role === "user" &&
              message.idempotencyKey === "acp-input:user"
            );
          }),
        ).toHaveLength(1);
        if (bindingRefused) {
          expect(resolveQuestion).not.toHaveBeenCalled();
          expect(delivered).toEqual([
            expect.stringContaining(
              bindingUnavailable ? "binding owner unavailable" : "Conversation binding changed",
            ),
          ]);
          expect(result?.queuedFinal).toBe(true);
          if (claim) {
            await expectPendingQuestionAnswerClaimable(sessionKey, true);
          }
        } else if (confirmedQuestion) {
          expect(resolveQuestion).toHaveBeenCalledOnce();
          expect(delivered).toEqual([]);
          expect(result?.queuedFinal).toBe(false);
        } else {
          expect(delivered.join("")).toContain(`${agentId} reply`);
        }
        expect(loadSessionEntryReadOnly({ agentId: "main", sessionKey })).toBeUndefined();
      } finally {
        recorder?.finishPendingInput?.("interrupted", "failed");
        claim?.dispose();
        if (bound) {
          unregisterSessionBindingAdapter({ channel: "discord", accountId: "default", adapter });
        }
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
        await disposeAcpSessionManagerInstance(manager, "test-complete");
        testing.resetAcpSessionManagerForTests();
        unregisterAcpRuntimeBackend("synthetic");
      }
    });
  },
);

it.each(["acp", "ordinary"] as const)("resets the explicit %s target", async (targetKind) => {
  await withOpenClawTestState(
    { label: "public-acp-reset-tail", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const agentId = "work";
      const ordinaryTarget = targetKind === "ordinary";
      const sessionKey = ordinaryTarget
        ? "agent:work:ordinary-reset"
        : "agent:work:acp:public-reset-tail";
      const acpSessionKey = ordinaryTarget ? "agent:work:acp:unrelated-reset" : sessionKey;
      const commandBody = ordinaryTarget ? "/reset" : "/reset continue";
      const backendId = "synthetic-reset-tail";
      const cfg = withFullRuntimeReplyConfig({
        agents: {
          ownership: "explicit" as const,
          entries: {
            main: { workspace: state.path("main-workspace") },
            work: { workspace: state.path("work-workspace") },
          },
          defaults: {
            workspace: state.workspaceDir,
            skipBootstrap: true,
            model: { primary: "mock-openai/gpt-5.6-luna" },
            models: { "mock-openai/gpt-5.6-luna": { agentRuntime: { id: "openclaw" } } },
          },
        },
        acp: { enabled: true, dispatch: { enabled: true }, backend: backendId },
        plugins: { enabled: true, allow: ["acpx"], entries: { acpx: { enabled: true } } },
      });
      await state.writeConfig(cfg);
      const registryBuilder = createPluginRegistry({
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        runtime: createPluginRuntimeMock(),
        activateGlobalSideEffects: false,
      });
      const record = createPluginRecord({
        id: "acpx",
        origin: "bundled",
        source: state.path("plugin", "acpx", "index.ts"),
        status: "loaded",
      });
      const api = registryBuilder.createApi(record, { config: cfg });
      registryBuilder.registry.plugins.push(record);
      api.on("reply_dispatch", tryDispatchAcpReplyHook, { eligibleDispatchKinds: ["acp"] });
      setActivePluginRegistry(registryBuilder.registry);
      initializeGlobalHookRunner(registryBuilder.registry);
      let recorder: UserTurnTranscriptRecorder | undefined;
      let initialSessionId: string | undefined;
      let initialLifecycleRevision: string | undefined;
      const freshPreparations: Array<{
        sessionKey: string;
        agentId: string | undefined;
        resetCommitted: boolean;
      }> = [];
      const turns: Array<{
        sessionKey: string;
        agentId: string | undefined;
        text: string;
        inputCommitted: boolean;
        resetCompleted: boolean;
      }> = [];
      registerAcpRuntimeBackend({
        id: backendId,
        runtime: {
          ownerAwareSessions: 1,
          async ensureSession(input) {
            return {
              ...input,
              backend: backendId,
              runtimeSessionName: `${input.agentId}/${input.sessionKey}`,
            };
          },
          async *runTurn({ handle, text }) {
            const entry = loadSessionEntryReadOnly({ agentId, sessionKey: acpSessionKey });
            turns.push({
              sessionKey: handle.sessionKey,
              agentId: handle.agentId,
              text,
              inputCommitted: recorder?.hasPersisted() === true,
              resetCompleted: Boolean(
                entry && entry.lifecycleRevision !== initialLifecycleRevision,
              ),
            });
            yield { type: "text_delta", text: "reset tail completed" };
            yield { type: "done" };
          },
          async prepareFreshSession(input) {
            const entry = loadSessionEntryReadOnly({ agentId, sessionKey: acpSessionKey });
            freshPreparations.push({
              sessionKey: input.sessionKey,
              agentId: input.agentId,
              resetCommitted: Boolean(
                entry && entry.lifecycleRevision !== initialLifecycleRevision,
              ),
            });
          },
          async cancel() {},
          async close() {},
        },
      });
      testing.resetAcpSessionManagerForTests();
      const manager = getAcpSessionManager();
      const adapters: SessionBindingAdapter[] = [];
      const model = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async () => {
        throw new Error("Native ACP reset tail must not enter the embedded model backend");
      });
      const committed = vi.fn();
      const delivered: string[] = [];
      try {
        await manager.initializeSession({
          cfg,
          sessionKey: acpSessionKey,
          agentId,
          agent: "fixture",
          mode: "persistent",
        });
        const initialAcp = loadSessionEntryReadOnly({ agentId, sessionKey: acpSessionKey });
        if (!initialAcp) {
          throw new Error("ACP manager did not create the unrelated reset target");
        }
        if (ordinaryTarget) {
          await replaceSessionEntry(
            { agentId, sessionKey },
            { sessionId: "ordinary-before-reset", updatedAt: Date.now(), systemSent: true },
          );
        }
        const initial = loadSessionEntryReadOnly({ agentId, sessionKey });
        if (!initial) {
          throw new Error("ACP manager did not create the reset target");
        }
        initialSessionId = initial.sessionId;
        initialLifecycleRevision = initial.lifecycleRevision;
        recorder = ordinaryTarget
          ? undefined
          : createUserTurnTranscriptRecorder({
              input: {
                text: "/reset continue",
                timestamp: 100,
                idempotencyKey: "native-reset:unavailable",
              },
              target: () => {
                const entry = loadSessionEntryReadOnly({ agentId, sessionKey });
                return entry
                  ? {
                      agentId,
                      sessionKey,
                      sessionId: entry.sessionId,
                      sessionEntry: entry,
                      config: cfg,
                    }
                  : undefined;
              },
              onOriginalInputCommitted: committed,
            });
        const conversation = {
          channel: "webchat",
          accountId: "default",
          conversationId: "reset-room",
        };
        let sourceBinding: SessionBindingRecord | null = null;
        const makeAdapter = (): SessionBindingAdapter => ({
          channel: "webchat",
          accountId: "default",
          listBySession: (key) => (sourceBinding?.targetSessionKey === key ? [sourceBinding] : []),
          inspectByConversation: () => sourceBinding,
          resolveByConversation: () => sourceBinding,
          resolveByConversationAsync: async () => sourceBinding,
          touchAsync: async () => {},
        });
        const sourceAdapter = makeAdapter();
        if (!ordinaryTarget) {
          sourceAdapter.inspectByConversationAsync = async () => {
            const replacement = makeAdapter();
            adapters.push(replacement);
            registerSessionBindingAdapter(replacement);
            return null;
          };
        }
        adapters.push(sourceAdapter);
        registerSessionBindingAdapter(sourceAdapter);
        const inspection =
          await getSessionBindingService().inspectByConversationAsync(conversation);
        expect(inspection.status).toBe(ordinaryTarget ? "available" : "unavailable");
        const { route } = inspectRuntimeConversationBindingRoute({
          route: {
            agentId: "main",
            channel: "webchat",
            accountId: "default",
            sessionKey: "agent:main:source",
            mainSessionKey: "agent:main:main",
            lastRoutePolicy: "session",
            matchedBy: "default",
          },
          inspection,
        });
        const targets = resolveNativeCommandSessionTargets({
          agentId: route.agentId,
          sessionPrefix: "webchat:slash",
          userId: "synthetic-user",
          targetSessionKey: sessionKey,
        });
        const buildContext = (native: boolean) =>
          buildChannelInboundEventContext({
            channel: "webchat",
            accountId: "default",
            messageId: `reset-tail-unavailable-${native ? "native" : "ordinary"}`,
            from: "synthetic-user",
            sender: { id: "synthetic-user" },
            conversation: { kind: "direct", id: conversation.conversationId },
            route: {
              ...route,
              routeSessionKey: route.sessionKey,
              dispatchSessionKey: targets.sessionKey,
            },
            reply: { to: conversation.conversationId },
            message: { rawBody: native ? commandBody : "continue" },
            access: { commands: { authorized: true } },
            command: native
              ? { kind: "native", name: "reset", body: commandBody, authorized: true }
              : undefined,
            extra: { CommandTargetSessionKey: targets.commandTargetSessionKey },
          });
        const ordinary = buildContext(false);
        const command = buildContext(true);
        if (ordinaryTarget) {
          sourceBinding = {
            bindingId: "later-unrelated-acp",
            targetSessionKey: acpSessionKey,
            targetKind: "session",
            status: "active",
            boundAt: 2,
            conversation,
          };
        }
        const invoke = async (ctx: typeof command, withRecorder: boolean) => {
          const dispatcher = createReplyDispatcher({
            deliver: async (payload) => {
              if (payload.text) {
                delivered.push(payload.text);
              }
            },
          });
          try {
            return await withPluginRuntimeRegistryScope(registryBuilder.registry, () =>
              dispatchInboundMessage({
                ctx,
                cfg,
                dispatcher,
                replyOptions: withRecorder ? { userTurnTranscriptRecorder: recorder } : undefined,
              }),
            );
          } finally {
            dispatcher.markComplete();
            await dispatcher.waitForIdle();
          }
        };
        await expect(invoke(ordinary, false)).rejects.toMatchObject({
          code: "SESSION_WORK_START_CHANGED",
        });
        expect(turns).toEqual([]);
        expect(freshPreparations).toEqual([]);
        expect(committed).not.toHaveBeenCalled();

        await invoke(command, !ordinaryTarget);
        const finalEntry = loadSessionEntryReadOnly({ agentId, sessionKey });
        if (!finalEntry) {
          throw new Error("ACP reset lost the canonical target");
        }
        if (ordinaryTarget) {
          const finalAcp = loadSessionEntryReadOnly({ agentId, sessionKey: acpSessionKey });
          expect({
            normalSessionId: finalEntry.sessionId,
            normalLifecycleRevisionChanged:
              finalEntry.lifecycleRevision !== initialLifecycleRevision,
            unrelatedAcpSessionId: finalAcp?.sessionId,
            unrelatedAcpLifecycle: finalAcp?.lifecycleRevision,
            freshPreparations,
            turns,
            delivered,
          }).toEqual({
            normalSessionId: initialSessionId,
            normalLifecycleRevisionChanged: true,
            unrelatedAcpSessionId: initialAcp.sessionId,
            unrelatedAcpLifecycle: initialAcp.lifecycleRevision,
            freshPreparations: [],
            turns: [],
            delivered: ["✅ Session reset."],
          });
          expect(model).not.toHaveBeenCalled();
          expect(await getSessionBindingService().resolveByConversationAsync(conversation)).toEqual(
            sourceBinding,
          );
          expect(claimInboundDedupe(command).status).toBe("duplicate");
          return;
        }
        expect(finalEntry.sessionId).toBe(initialSessionId);
        expect(finalEntry.lifecycleRevision).not.toBe(initialLifecycleRevision);
        expect(freshPreparations).toEqual(
          expect.arrayContaining([{ sessionKey, agentId, resetCommitted: true }]),
        );
        expect(turns).toEqual([
          {
            sessionKey,
            agentId,
            text: expect.stringContaining("continue"),
            inputCommitted: true,
            resetCompleted: true,
          },
        ]);
        expect(turns[0]?.text).not.toContain("/reset");
        expect(committed).toHaveBeenCalledOnce();
        expect(delivered.join("")).toContain("reset tail completed");
        expect(model).not.toHaveBeenCalled();
        const target = { agentId, sessionKey, sessionId: finalEntry.sessionId };
        const transcript = await loadTranscriptEvents(target);
        const messages = transcript.flatMap((event) => {
          const entry = asOptionalRecord(event);
          const message = asOptionalRecord(entry?.message);
          return entry?.type === "message" && message ? [message] : [];
        });
        expect(
          messages.filter(
            (message) =>
              message.role === "user" && message.idempotencyKey === "native-reset:unavailable",
          ),
        ).toHaveLength(1);
        expect(messages.filter((message) => message.role === "assistant")).toHaveLength(1);
        expect(claimInboundDedupe(command).status).toBe("duplicate");
      } finally {
        recorder?.finishPendingInput?.("interrupted", "failed");
        await disposeAcpSessionManagerInstance(manager, "test-complete");
        testing.resetAcpSessionManagerForTests();
        unregisterAcpRuntimeBackend(backendId);
        for (const sourceAdapter of adapters.toReversed()) {
          unregisterSessionBindingAdapter({
            channel: sourceAdapter.channel,
            accountId: sourceAdapter.accountId,
            adapter: sourceAdapter,
          });
        }
        await disposePluginRegistryInstances(registryBuilder.registry);
        resetPluginRuntimeStateForTest();
        resetInboundDedupe();
        model.mockRestore();
      }
    },
  );
});

type LoopbackOwnerScenario = {
  owner: "admin" | "write" | "none";
  effective: "same" | "write" | "admin" | "none";
  route:
    | "bound"
    | "steer"
    | "steer-other"
    | "steer-unbound"
    | "steer-rebound"
    | "steer-unresolved-token";
  denyAutomations?: true;
  expected: "allowed" | "refused" | "not-offered" | "rejected";
};

const loopbackOwnerScenarios: Array<[string, LoopbackOwnerScenario]> = [
  [
    "a bound chat owner",
    { owner: "admin", effective: "same", route: "bound", expected: "allowed" },
  ],
  [
    "a bound chat owner whose effective authority comes from reply options defaults",
    { owner: "admin", effective: "none", route: "bound", expected: "allowed" },
  ],
  [
    "a bound chat non-owner",
    { owner: "write", effective: "same", route: "bound", expected: "refused" },
  ],
  [
    "an owner context beside a different effective authority",
    { owner: "admin", effective: "write", route: "bound", expected: "refused" },
  ],
  [
    "an owner context beside a distinct authority with equal scopes",
    { owner: "admin", effective: "admin", route: "bound", expected: "refused" },
  ],
  [
    "an effective owner without an owner context",
    { owner: "none", effective: "admin", route: "bound", expected: "refused" },
  ],
  [
    "a bound chat without any owner authority",
    { owner: "none", effective: "none", route: "bound", expected: "refused" },
  ],
  [
    "a same-chat steer owner",
    { owner: "admin", effective: "same", route: "steer", expected: "allowed" },
  ],
  [
    "a same-chat steer owner whose effective authority comes from reply options defaults",
    { owner: "admin", effective: "none", route: "steer", expected: "allowed" },
  ],
  [
    "a same-chat steer from a chat without owner status",
    { owner: "write", effective: "same", route: "steer", expected: "refused" },
  ],
  [
    "a cross-chat steer owner",
    { owner: "admin", effective: "same", route: "steer-other", expected: "refused" },
  ],
  [
    "a tokenless steer owner redirected from an unbound chat",
    { owner: "admin", effective: "same", route: "steer-unbound", expected: "refused" },
  ],
  [
    "a tokenless steer owner whose chat was rebound to another session",
    { owner: "admin", effective: "same", route: "steer-rebound", expected: "rejected" },
  ],
  [
    "a steer owner whose unresolved token falls back to the bound session",
    { owner: "admin", effective: "same", route: "steer-unresolved-token", expected: "refused" },
  ],
  [
    "a bound chat owner whose policy denies automations",
    {
      owner: "admin",
      effective: "same",
      route: "bound",
      denyAutomations: true,
      expected: "not-offered",
    },
  ],
];

it.each(loopbackOwnerScenarios)(
  "runs owner-only loopback tools for %s only with verified same-chat authority",
  async (_name, scenario) => {
    await withOpenClawTestState(
      { label: "acp-loopback-owner", env: { OPENCLAW_TEST_FAST: "0" } },
      async (state) => {
        const agentId = "work";
        const sessionKey = "agent:work:acp:loopback-owner";
        const otherSessionKey = "agent:work:acp:loopback-other";
        const backendId = "synthetic-loopback-owner";
        const cfg = withFullRuntimeReplyConfig({
          agents: {
            ownership: "explicit" as const,
            entries: {
              main: { workspace: state.path("main-workspace") },
              work: { workspace: state.path("work-workspace") },
            },
            defaults: {
              workspace: state.workspaceDir,
              skipBootstrap: true,
              model: { primary: "mock-openai/gpt-5.6-luna" },
              models: { "mock-openai/gpt-5.6-luna": { agentRuntime: { id: "openclaw" } } },
            },
          },
          acp: { enabled: true, dispatch: { enabled: true }, backend: backendId },
          plugins: { enabled: true, allow: ["acpx"], entries: { acpx: { enabled: true } } },
          ...(scenario.denyAutomations ? { tools: { deny: ["automations"] } } : {}),
        });
        await state.writeConfig(cfg);
        const registryBuilder = createPluginRegistry({
          logger: { info() {}, warn() {}, error() {}, debug() {} },
          runtime: createPluginRuntimeMock(),
          activateGlobalSideEffects: false,
        });
        const record = createPluginRecord({
          id: "acpx",
          origin: "bundled",
          source: state.path("plugin", "acpx", "index.ts"),
          status: "loaded",
        });
        const api = registryBuilder.createApi(record, { config: cfg });
        registryBuilder.registry.plugins.push(record);
        api.on("reply_dispatch", tryDispatchAcpReplyHook, { eligibleDispatchKinds: ["acp"] });
        setActivePluginRegistry(registryBuilder.registry);
        initializeGlobalHookRunner(registryBuilder.registry);
        const schedulerCalls: string[] = [];
        const audit = createChannelAdmissionAudit({ enabled: true });
        const gateway = createContext(
          [
            [
              "cron.status",
              "operator.read",
              "cron",
              ({ respond }: GatewayRequestHandlerOptions) => {
                schedulerCalls.push("cron.status");
                respond(true, { enabled: true });
              },
            ],
          ],
          () => cfg,
        );
        gateway.resolveGatewayContext = () => gateway;
        gateway.channelAdmissionAudit = audit;
        const sdkHost = new LegacyPluginSdkResourceHost(createLegacyPluginSdkReplyDispatch());
        bindLegacyPluginSdkResourceHost(gateway.resolveGatewayContext, sdkHost);
        const outcomes: Array<{ sessionKey: string; prompt: string; outcome: string }> = [];
        const details: string[] = [];
        withPluginRuntimePluginScope({ pluginId: "acpx" }, () =>
          registerAcpRuntimeBackend({
            id: backendId,
            runtime: {
              ownerAwareSessions: 1,
              async ensureSession(input) {
                return {
                  ...input,
                  backend: backendId,
                  runtimeSessionName: `${input.agentId}/${input.sessionKey}`,
                };
              },
              async *runTurn({ handle, host, text: prompt }) {
                let outcome = "not-offered";
                const loopback = await host?.openToolLoopback?.({ tools: "openclaw" });
                if (loopback) {
                  const client = new Client({ name: "acp-loopback-owner", version: "1" });
                  try {
                    await client.connect(
                      new StreamableHTTPClientTransport(new URL(loopback.url), {
                        requestInit: { headers: { ...loopback.headers } },
                      }),
                    );
                    const result = await client.callTool({
                      name: "dispatch_action",
                      arguments: { id: "automations", args: { action: "status" } },
                    });
                    const text = JSON.stringify(result.content);
                    outcome = text.includes("I did not run automations")
                      ? "refused"
                      : text.includes("Tool not available")
                        ? "unavailable"
                        : result.isError !== true &&
                            schedulerCalls.length > 0 &&
                            /enabled\W+(true|yes)/i.test(text)
                          ? "allowed"
                          : "failed";
                    details.push(text.slice(0, 300));
                  } finally {
                    await client.close();
                  }
                }
                outcomes.push({ sessionKey: handle.sessionKey, prompt, outcome });
                yield { type: "text_delta", text: "loopback turn completed" };
                yield { type: "done" };
              },
              async cancel() {},
              async close() {},
            },
          }),
        );
        testing.resetAcpSessionManagerForTests();
        const manager = getAcpSessionManager();
        const model = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async () => {
          throw new Error("A bound ACP turn must not enter the embedded model backend");
        });
        const conversation = {
          channel: "webchat",
          accountId: "default",
          conversationId: "loopback-room",
        };
        const binding: SessionBindingRecord = {
          bindingId: "loopback-owner-route",
          targetSessionKey: sessionKey,
          targetKind: "session",
          status: "active",
          boundAt: 1,
          conversation,
        };
        let current: SessionBindingRecord | null =
          scenario.route === "steer-unbound" ? null : binding;
        const adapter: SessionBindingAdapter = {
          channel: "webchat",
          accountId: "default",
          listBySession: (key) => (current?.targetSessionKey === key ? [current] : []),
          inspectByConversation: () => current,
          resolveByConversation: () => current,
          resolveByConversationAsync: async () => current,
          touchAsync: async () => {},
        };
        registerSessionBindingAdapter(adapter);
        try {
          steerTargets.add(otherSessionKey);
          missingSteerTargets.add("loopback-missing");
          for (const key of [sessionKey, otherSessionKey]) {
            await manager.initializeSession({
              cfg,
              sessionKey: key,
              agentId,
              agent: "fixture",
              mode: "persistent",
            });
          }
          const { route } = inspectRuntimeConversationBindingRoute({
            route: {
              agentId: "main",
              channel: "webchat",
              accountId: "default",
              sessionKey: "agent:main:source",
              mainSessionKey: "agent:main:main",
              lastRoutePolicy: "session",
              matchedBy: "default",
            },
            inspection: await getSessionBindingService().inspectByConversationAsync(conversation),
          });
          if (scenario.route === "steer-rebound") {
            current = {
              ...binding,
              bindingId: "loopback-rebound-route",
              boundAt: 2,
              targetSessionKey: otherSessionKey,
            };
          }
          const steer =
            scenario.route === "steer-other"
              ? `/acp steer --session ${otherSessionKey} check automations`
              : scenario.route === "steer-unresolved-token"
                ? "/acp steer --session loopback-missing check automations"
                : scenario.route === "bound"
                  ? undefined
                  : "/acp steer check automations";
          const ctx = buildChannelInboundEventContext({
            channel: "webchat",
            accountId: "default",
            messageId: `loopback-owner-${scenario.route}-${scenario.owner}-${scenario.effective}`,
            from: "synthetic-user",
            sender: { id: "synthetic-user" },
            conversation: { kind: "direct", id: conversation.conversationId },
            route: { ...route, routeSessionKey: route.sessionKey },
            reply: { to: conversation.conversationId },
            message: { rawBody: steer ?? "check automations" },
            access: { commands: { authorized: true } },
            command: steer
              ? { kind: "text-slash", name: "acp", body: steer, authorized: true }
              : undefined,
          });
          if (scenario.route === "steer-unbound") {
            Object.assign(ctx, { CommandTargetSessionKey: sessionKey });
          }
          bindTestChannelParticipantAdmissionEvidence({
            audit,
            context: ctx,
            channelId: "webchat",
            accountId: "default",
            participantId: "synthetic-user",
            gateway,
          });
          const admin = createTestOperatorAuthority({
            profileId: "operator",
            scopes: ["operator.admin"],
          });
          const write = createTestOperatorAuthority({
            profileId: "operator",
            scopes: ["operator.write"],
          });
          const ownerAuthority =
            scenario.owner === "admin" ? admin : scenario.owner === "write" ? write : undefined;
          if (ownerAuthority) {
            bindCommandOwnerAuthority(ctx, {
              operatorAuthority: ownerAuthority,
              isCurrent: () => true,
            });
          }
          const effectiveAuthority =
            scenario.effective === "same"
              ? ownerAuthority
              : scenario.effective === "write"
                ? write
                : scenario.effective === "admin"
                  ? createTestOperatorAuthority({
                      profileId: "operator",
                      scopes: ["operator.admin"],
                    })
                  : undefined;
          const dispatcher = createReplyDispatcher({ deliver: async () => {} });
          let rejection: unknown;
          try {
            await withPluginRuntimeRegistryScope(registryBuilder.registry, () =>
              dispatchInboundMessage({
                ctx,
                cfg,
                dispatcher,
                replyOptions: effectiveAuthority
                  ? { operatorAuthority: effectiveAuthority }
                  : undefined,
              }),
            );
          } catch (error) {
            rejection = error;
          } finally {
            dispatcher.markComplete();
            await dispatcher.waitForIdle();
          }
          if (scenario.expected === "rejected") {
            expect(rejection).toMatchObject({ code: "SESSION_WORK_START_CHANGED" });
            expect(outcomes).toEqual([]);
            return;
          }
          expect(rejection).toBeUndefined();
          expect({ outcomes, details }).toEqual({
            outcomes: [
              {
                sessionKey: scenario.route === "steer-other" ? otherSessionKey : sessionKey,
                prompt:
                  scenario.route === "bound"
                    ? expect.stringContaining("check automations")
                    : "check automations",
                outcome: scenario.expected,
              },
            ],
            details: expect.any(Array),
          });
          expect(model).not.toHaveBeenCalled();
        } finally {
          steerTargets.clear();
          missingSteerTargets.clear();
          await disposeAcpSessionManagerInstance(manager, "test-complete");
          testing.resetAcpSessionManagerForTests();
          unregisterAcpRuntimeBackend(backendId);
          unregisterSessionBindingAdapter({ channel: "webchat", accountId: "default", adapter });
          await disposePluginRegistryInstances(registryBuilder.registry);
          await sdkHost.close();
          resetPluginRuntimeStateForTest();
          resetInboundDedupe();
          model.mockRestore();
        }
      },
    );
  },
);
