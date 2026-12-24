import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
  createEmbeddedRunHandle,
  testing,
} from "../../agents/embedded-agent-runner/runs.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { withPreparedEmbeddedRunToolAuthority } from "../../agents/harness/tool-authority.runtime.js";
import { withFullRuntimeReplyConfig } from "../../auto-reply/reply/get-reply-fast-path.js";
import { getReplyFromConfig } from "../../auto-reply/reply/get-reply.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import { bindReplySourceInput } from "../../auto-reply/reply/reply-source-binding.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { updateRpcSourceSessionId } from "../../sessions/session-controller.rpc-sources.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { controlTalkAgentRun } from "../../talk/agent-run-control.js";
import type { RealtimeVoiceBridgeCreateRequest } from "../../talk/provider-contexts.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { registerChatAbortController } from "../chat-abort.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import { prepareTalkClientControlAuthority } from "./client-agent-consult.js";
import { resolveTalkAgentConsultAuthority } from "./client-tool-authority.js";
import { createIdleRelayProvider, makeRelayTransport } from "./relay/index.test-support.js";
import {
  flushTalkRealtimeRelayVoiceWrites,
  registerTalkRealtimeRelayAgentRun,
  stopTalkRealtimeRelaySession,
} from "./relay/operations.js";
import { createTalkRealtimeRelaySession } from "./relay/session-create.js";
import { resolveOwnedActiveTalkRunTarget } from "./run-ownership.js";
import { prepareTalkSessionTarget } from "./session-target.js";

vi.mock("../../agents/embedded-agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/embedded-agent.js")>()),
  runEmbeddedAgent: vi.fn(),
}));

afterEach(() => {
  vi.mocked(runEmbeddedAgent).mockReset();
  testing.resetActiveEmbeddedRuns();
  vi.restoreAllMocks();
});

function clientAuthority(client: ReturnType<typeof sharingPolicyClient>) {
  return {
    ...resolveTalkAgentConsultAuthority(client),
    operatorAuthority: createTestOperatorAuthority({
      profileId: "talk-requester",
      scopes: client.connect.scopes ?? [],
    }),
  };
}

it.each([
  { beforePublication: true, spoken: false, immediateReply: true },
  { beforePublication: false, spoken: false, immediateReply: true },
  { beforePublication: false, spoken: true, immediateReply: true },
  { beforePublication: false, spoken: true, immediateReply: false },
])(
  "steers a GA chat-owned Talk run (before publication=$beforePublication, spoken=$spoken, immediate reply=$immediateReply)",
  async ({ beforePublication, spoken, immediateReply }) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      using _ = {
        [Symbol.dispose]: acquireGatewayStateOwner({
          databasePath: resolveOpenClawStateSqlitePath(),
          payload: {
            pid: process.pid,
            processNamespace: readGatewayLockProcessNamespace(),
            createdAt: new Date().toISOString(),
            configPath: state.configPath,
            role: "gateway",
          },
        }).release,
      };
      const config = withFullRuntimeReplyConfig({
        agents: {
          entries: { main: { workspace: state.workspaceDir } },
          defaults: {
            skipBootstrap: true,
            model: { primary: "mock-openai/gpt-5.6-luna" },
            models: { "mock-openai/gpt-5.6-luna": { agentRuntime: { id: "openclaw" } } },
          },
        },
        plugins: { enabled: false },
      });
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      const client = sharingPolicyClient({
        user: "talk-requester",
        deviceId: "caller-device",
        scopes: ["operator.admin"],
      });
      client.connect.caps = ["tool-events", "task-suggestions"];
      const sessionTarget = await prepareTalkSessionTarget(config, "agent:main:main");
      const authority = clientAuthority(client);
      let request: RealtimeVoiceBridgeCreateRequest | undefined;
      const call = createDeferred<string>();
      const accepted = createDeferred<unknown>();
      const sendUserMessage = vi.fn();
      const relay = spoken
        ? createTalkRealtimeRelaySession({
            context: {
              getRuntimeConfig: () => config,
              logGateway: { warn: vi.fn() },
              broadcastToConnIds: (
                _event: string,
                payload: { type: string; callId: string; result: unknown },
              ) => {
                if (payload.type === "toolCall") {
                  call.resolve(payload.callId);
                }
                if (payload.type === "toolProgress") {
                  accepted.resolve(payload.result);
                }
              },
            } as never,
            cfg: config,
            connId: "talk-authority-client",
            sessionTarget,
            consultAuthority: authority,
            provider: createIdleRelayProvider((params) => {
              request = params;
              return makeRelayTransport({ sendUserMessage });
            }),
            providerConfig: {},
            instructions: "brief",
            tools: [],
            controlSource: "transcript",
            forceAgentConsultOnFinalTranscript: true,
          })
        : undefined;
      request?.onTranscript?.("user", "Start the original task", true);
      const callId = relay ? await call.promise : undefined;
      if (relay) {
        await flushTalkRealtimeRelayVoiceWrites({
          relaySessionId: relay.relaySessionId,
          connId: "talk-authority-client",
        });
      }
      const runId = `talk-authority-${beforePublication}-${spoken}-${immediateReply}`;
      const registration = registerChatAbortController({
        runId,
        sessionId: "queued-session",
        sessionKey: sessionTarget.canonicalKey,
        agentId: sessionTarget.agentId,
        ownerConnId: "talk-authority-client",
        target: captureSessionTarget({
          storeScope: sessionTarget.storePath,
          sessionKey: sessionTarget.canonicalKey,
          agentId: sessionTarget.agentId,
        }),
        timeoutMs: 60_000,
        kind: "chat-send",
      });
      assert(registration.registered, "Missing Gateway run registration");
      const answer = "Control-path answer: forty-two";
      const publishReply = () => {
        emitAgentEvent({
          runId,
          stream: "assistant",
          data: { itemId: "answer", text: answer, delta: answer },
        });
        emitAgentEvent({
          runId,
          stream: "item",
          data: { kind: "tool", phase: "start", itemId: "next-tool" },
        });
      };
      const queueMessage = vi.fn(async () => {
        if (spoken && immediateReply) {
          publishReply();
        }
      });
      const reply = { text: "Original GA task completed." };
      vi.mocked(runEmbeddedAgent).mockImplementationOnce(async (params) => {
        const {
          preparedRunAdmission,
          replyOperation: operation,
          provider,
          model: modelId,
          sessionFile,
        } = params;
        assert(
          preparedRunAdmission && operation && provider && modelId && sessionFile,
          "Missing real reply admission",
        );
        updateRpcSourceSessionId(registration.entry, params.sessionId);
        const admittedRunContext = await preparedRunAdmission.admit("embedded", "talk-chat-test");
        return await withPreparedEmbeddedRunToolAuthority(
          { admittedRunContext, replyOperation: operation },
          { ...params, provider, modelId, sessionFile },
          undefined,
          async (prepared) => {
            const handle = {
              ...createEmbeddedRunHandle({
                runId: params.runId,
                toolAuthorityFingerprint: prepared.toolAuthorityFingerprint,
                queueMessage,
                guarded: true,
              }),
              kind: "embedded" as const,
              cancel: () => {},
            } satisfies Parameters<typeof setActiveEmbeddedRun>[1];
            const captureTarget = () =>
              resolveOwnedActiveTalkRunTarget({
                clientConnId: "talk-authority-client",
                sessionTarget,
                scope: { kind: "session" },
              });
            const queuedTarget = beforePublication ? captureTarget() : undefined;
            operation.attachBackend(handle);
            operation.setPhase("running");
            expect(registration.entry.input.claim?.operation).toBe(operation);
            setActiveEmbeddedRun(
              params.sessionId,
              handle,
              params.sessionKey,
              params.sessionFile,
              params.agentId,
              operation,
            );
            const runTarget = beforePublication ? queuedTarget : captureTarget();
            expect(runTarget?.isCurrent(params.sessionId)).toBe(true);
            const steer = (source: "reply" | "attempt" | undefined, current = authority) =>
              controlTalkAgentRun({
                sessionKey: sessionTarget.canonicalKey,
                runTarget,
                text: "use the release branch",
                getToolAuthorityOverlayAsync: async () => {
                  const overlay = await prepareTalkClientControlAuthority({
                    config,
                    sessionTarget,
                    authority: current,
                    source,
                    agentRuntime: createPluginRuntime().agent,
                  });
                  if (source !== "reply") {
                    expect(overlay.traceAuthorized).toBe(false);
                  }
                  return overlay;
                },
              });
            try {
              if (relay) {
                await registerTalkRealtimeRelayAgentRun({
                  relaySessionId: relay.relaySessionId,
                  connId: "talk-authority-client",
                  sessionKey: sessionTarget.canonicalKey,
                  callId,
                  runId,
                });
                request?.onTranscript?.("user", "Check the requested number", true);
                expect(await accepted.promise).toMatchObject({
                  ok: true,
                  queued: true,
                  mode: "steer",
                });
                expect(queueMessage).toHaveBeenCalledOnce();
                await nextEventLoopTurn();
                if (immediateReply) {
                  expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
                    expect.stringContaining("Control-path answer: forty-two"),
                  );
                } else {
                  expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
                    expect.stringContaining("Internal OpenClaw voice control result."),
                  );
                  request?.onResponseDone?.({ status: "completed" });
                  publishReply();
                  await nextEventLoopTurn();
                }
                request?.onResponseDone?.({ status: "completed" });
                await nextEventLoopTurn();
                expect(sendUserMessage).toHaveBeenCalledTimes(immediateReply ? 1 : 2);
                expect(sendUserMessage).toHaveBeenLastCalledWith(
                  expect.stringContaining("Control-path answer: forty-two"),
                );
                return { payloads: [reply], meta: { durationMs: 1 } };
              }
              await expect(steer("attempt")).resolves.toMatchObject({
                queued: false,
                reason: "tool_authority_mismatch",
              });
              await expect(steer(runTarget?.toolAuthoritySource)).resolves.toMatchObject({
                queued: true,
              });
              const weaker = sharingPolicyClient({
                user: "talk-requester",
                deviceId: "caller-device",
                scopes: ["operator.read"],
              });
              await expect(
                steer(runTarget?.toolAuthoritySource, clientAuthority(weaker)),
              ).resolves.toMatchObject({ queued: false, reason: "tool_authority_mismatch" });
              expect(queueMessage).toHaveBeenCalledOnce();
            } finally {
              clearActiveEmbeddedRun(params.sessionId, handle, params.sessionKey);
            }
            return { payloads: [reply], meta: { durationMs: 1 } };
          },
        );
      });
      let result: Awaited<ReturnType<typeof getReplyFromConfig>>;
      try {
        result = await getReplyFromConfig(
          finalizeInboundContext({
            ...authority.replyCaller,
            AgentId: "main",
            SessionKey: sessionTarget.canonicalKey,
            Body: "Check the repository",
            BodyForAgent: "Check the repository",
            CommandAuthorized: false,
            CommandInterpretationSuppressed: true,
            InputProvenance: { kind: "internal_system", sourceTool: "openclaw_agent_consult" },
          }),
          {
            toolsAllow: authority.toolsAllow,
            operatorAuthority: authority.operatorAuthority,
            turnAdoptionLifecycle: bindReplySourceInput(
              { onAdopted: () => {} },
              registration.entry.input,
            ),
            runId,
            abortSignal: registration.controller.signal,
          },
          config,
        );
      } finally {
        registration.cleanup();
        if (relay) {
          await stopTalkRealtimeRelaySession({
            relaySessionId: relay.relaySessionId,
            connId: "talk-authority-client",
          });
        }
      }
      await vi.mocked(runEmbeddedAgent).mock.results[0]?.value;
      expect([result].flat()).toContainEqual(expect.objectContaining(reply));
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    });
  },
);
