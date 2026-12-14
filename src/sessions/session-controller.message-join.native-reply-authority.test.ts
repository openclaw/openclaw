import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { getControllerEmbeddedAttachment } from "../agents/embedded-agent-runner/run-state.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.js";
import { bindWorkerToolPreparation } from "../agents/harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../agents/harness/tool-authority-preparation.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import {
  captureRequesterOrigin,
  resolveRequesterPrincipalKey,
} from "../agents/requester-origin.js";
import { withMessageInjectionAdmission } from "../auto-reply/reply/message-injection-authority.js";
import { prepareReplyRunToolAuthority } from "../auto-reply/reply/reply-tool-authority.js";
import {
  createQueueTestRun,
  toolAuthorityOverlay,
} from "../auto-reply/reply/reply-tool-authority.test-support.js";
import { prepareSteeringDelivery } from "../auto-reply/reply/steering-delivery-preparation.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { withSessionTurn } from "./session-controller.admission.js";
import type { EmbeddedAgentQueueHandle } from "./session-controller.contracts.js";
import { replyMessageInjectionTargetOwner } from "./session-controller.contracts.js";
import { captureReplyExecutionSelection } from "./session-controller.execution-selection.js";
import {
  beginReplyMessageInjectionTarget,
  bindReplyOperationBackendToolAuthority,
  captureReplyMessageInjectionTarget,
} from "./session-controller.message-injection.js";
import { prepareReplyMessageContinuation } from "./session-controller.message-join.js";
import { steerSessionControllerOperation } from "./session-controller.steer.js";
import { testing } from "./session-controller.test-support.js";
import { createUserTurnTranscriptRecorder } from "./user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "./user-turn-transcript.test-support.js";

const dirs = useSessionStoreTempDirs(afterAll, "openclaw-native-reply-authority-");
const sessionId = "synthetic-native-reply";
const sessionKey = "agent:main:synthetic-native-reply";
const route = { provider: "openai", model: "synthetic-model" };
afterEach(() => {
  testing.resetSessionControllerForTest();
  clearRuntimeConfigSnapshot();
});

// A cloud worker handle publishes no Gateway tool registration; queued steering may only
// use the reply operation's own route binding, with every requester check unchanged.
it.each([
  "owner",
  "unbound",
  "rebound-route",
  "other-profile",
  "peer-agent",
  "requester-owner",
  "requester-other-profile",
  "requester-unbound",
] as const)(
  "steers a native handle under its reply operation's authority: %s",
  async (scenario) => {
    const storePath = path.join(dirs.make(), "sessions.json");
    const config = { session: { store: storePath }, tools: { allow: ["read", "exec"] } };
    setRuntimeConfigSnapshot(config);
    await replaceSessionEntry({ storePath, sessionKey }, { sessionId, updatedAt: 1 });
    const modelPolicy = prepareOperatorModelPolicy({ cfg: config, policy: {} });
    const authority = (profileId: string) =>
      createTestOperatorAuthority({
        profileId,
        scopes: ["operator.admin", "operator.read", "operator.write"],
        gatewayAccessGrant: null,
        modelPolicy,
      });
    const entry: SessionEntry = { sessionId, updatedAt: 1 };
    const incumbent = createQueueTestRun({
      prompt: "Synthetic work",
      originatingChannel: "webchat",
    });
    incumbent.operatorAuthority = authority("synthetic-owner");
    Object.assign(incumbent.run, {
      agentId: "main",
      config,
      sessionId,
      sessionKey,
      sessionFile: path.join(path.dirname(storePath), "synthetic.jsonl"),
      workspaceDir: path.dirname(storePath),
      ...route,
      messageProvider: "webchat",
      messageChannel: "webchat",
      chatType: "direct",
      senderId: "synthetic-sender",
      senderIsOwner: true,
      clientCaps: [],
      traceAuthorized: false,
    });
    const frozenSelection = captureReplyExecutionSelection({
      run: incumbent.run,
      sessionEntry: entry,
    });
    await withSessionTurn(
      { sessionKey, sessionId, agentId: "main", storePath },
      async (operation) => {
        if (!operation) {
          throw new Error("Expected real reply operation");
        }
        await operation.bindToolAuthoritySnapshotAsync(
          prepareReplyRunToolAuthority(incumbent, entry),
        );
        const sink = vi.fn();
        const handle: EmbeddedAgentQueueHandle = {
          kind: "embedded",
          runId: "synthetic-native-run",
          supportsCrossProfileSteering: false,
          supportsTranscriptCommitWait: true,
          queueMessage: async () => {
            throw new Error("Expected prepared owner admission");
          },
          messageInjectionV2: {
            version: 2,
            isAvailable: () => true,
            async queueMessage() {
              throw new Error("Expected prepared owner admission");
            },
            async queueMessageAsync(text, options, preparation) {
              await withMessageInjectionAdmission(preparation.prepareCurrent, () => {
                preparation.assertCurrent();
                sink(text);
                options?.onQueueAccepted?.(true);
              });
            },
          },
          isStreaming: () => false,
          isCompacting: () => false,
          abort: () => {},
        };
        let delivery: ReturnType<typeof prepareSteeringDelivery> | undefined;
        const attachment = attachActiveEmbeddedRun(
          sessionId,
          handle,
          sessionKey,
          incumbent.run.sessionFile,
          "main",
          operation,
        );
        try {
          operation.setPhase("running");
          if (scenario !== "unbound" && scenario !== "requester-unbound") {
            await bindReplyOperationBackendToolAuthority({
              operation,
              backend: handle,
              route,
              assertCurrent: () => {},
            });
          }
          if (scenario === "rebound-route") {
            await operation.bindToolAuthorityRouteAsync({ ...route, model: "synthetic-other" });
          }
          // Tool calls keep the handle's unregistered authority.
          expect(getControllerEmbeddedAttachment(operation)?.toolAuthority).toBeUndefined();
          if (scenario.startsWith("requester-")) {
            // The sessions_send path: the requester's own origin must match the incumbent.
            const requesterOrigin = captureRequesterOrigin({
              sessionKey: "agent:main:synthetic-requester",
              operatorProfileId:
                scenario === "requester-other-profile" ? "synthetic-other" : "synthetic-owner",
              messageProvider: "webchat",
            });
            if (!requesterOrigin) {
              throw new Error("Expected requester origin");
            }
            const result = await steerSessionControllerOperation({
              operation,
              text: "Synthetic mail",
              abortOnUnconfirmedTranscript: false,
              options: {
                requesterToolAuthority: { requesterOrigin, config },
                steeringMode: "all",
                debounceMs: 0,
                waitForTranscriptCommit: false,
                userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                  input: { text: "Synthetic mail", requesterOrigin, idempotencyKey: "mail-1" },
                  target: createTestUserTurnTranscriptTarget({ sessionKey, sessionId }),
                }),
              },
            });
            if (scenario === "requester-owner") {
              expect(result).toMatchObject({ status: "accepted" });
              expect(sink).toHaveBeenCalledTimes(1);
            } else {
              expect(result).toMatchObject({
                status: "rejected",
                reason: "requester_origin_mismatch",
              });
              expect(sink).not.toHaveBeenCalled();
            }
            return;
          }
          const target = captureReplyMessageInjectionTarget(operation);
          if (!target) {
            throw new Error("Expected captured native target");
          }
          const owner = target[replyMessageInjectionTargetOwner];
          const incoming: typeof incumbent = {
            ...incumbent,
            operatorAuthority: authority(
              scenario === "other-profile" ? "synthetic-other" : "synthetic-owner",
            ),
            prompt: "Synthetic correction",
            run: { ...incumbent.run },
          };
          const {
            traceAuthorized: _trace,
            allowCollaborativeSteering: _collaboration,
            ...caller
          } = toolAuthorityOverlay(incoming);
          const incomingCaller =
            scenario === "peer-agent"
              ? {
                  ...caller,
                  inputProvenance: {
                    kind: "inter_session" as const,
                    sourceTool: "sessions_send",
                    sourceSessionKey: "agent:main:synthetic-peer",
                  },
                }
              : caller;
          if (scenario === "other-profile") {
            // The incoming requester differs from the incumbent's own principal.
            expect(owner.requesterPrincipalKey).toBeDefined();
            expect(
              resolveRequesterPrincipalKey({
                ...caller,
                messageChannel: caller.originatingChannel,
              }),
            ).not.toBe(owner.requesterPrincipalKey);
          }
          delivery = prepareSteeringDelivery({
            agentId: "main",
            sessionKey,
            storePath,
            entry,
            assertCurrent: () => {},
          });
          const prepared = await prepareReplyMessageContinuation({
            target,
            delivery,
            assertCurrent: () => {},
            input: {
              kind: "continuation",
              caller: incomingCaller,
              config,
              executionSelection: frozenSelection,
              selectedRoute: route,
              fallbackAvailability: { kind: "none_configured", source: "inherited" },
            },
          });
          if (scenario !== "owner") {
            if (scenario === "unbound" || scenario === "rebound-route") {
              expect(owner.toolAuthorityFingerprint).toBeUndefined();
            }
            expect(prepared.kind).not.toBe("prepared");
            expect(sink).not.toHaveBeenCalled();
            return;
          }
          expect(owner.toolAuthorityFingerprint).toBe(operation.toolAuthorityFingerprint);
          expect(owner.requesterPrincipalKey).toBe(operation.requesterPrincipalKey);
          if (prepared.kind !== "prepared") {
            throw new Error(`Expected owner-prepared steering, got ${prepared.kind}`);
          }
          try {
            const injection = await beginReplyMessageInjectionTarget(target, incoming.prompt, {
              isInboundUserMessage: true,
              terminalReplyExpectation: "required",
              toolAuthorityFingerprint: prepared.fingerprint,
              toolAuthorityPreparation: bindPreparedToolAuthority(
                bindWorkerToolPreparation({
                  authorityKind: "source-bound" as const,
                  assertCurrent: () => prepared.read(),
                  compatAssertCurrent: () => prepared.read(),
                  prepareCurrent: prepared.prepareCurrent,
                }),
              ),
            });
            expect(await injection.outcome).toMatchObject({ status: "accepted" });
            expect(await injection.acceptance).toBe(true);
            expect(sink).toHaveBeenCalledTimes(1);
          } finally {
            prepared.release();
          }
        } finally {
          delivery?.release();
          detachActiveEmbeddedRun(
            sessionId,
            handle,
            sessionKey,
            incumbent.run.sessionFile,
            undefined,
            attachment,
          );
        }
      },
    );
  },
);
