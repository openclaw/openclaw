import { afterAll, afterEach, expect, it, vi } from "vitest";
import { getControllerEmbeddedAttachment } from "../agents/embedded-agent-runner/run-state.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.js";
import { captureRequesterOrigin } from "../agents/requester-origin.js";
import { withMessageInjectionAdmission } from "../auto-reply/reply/message-injection-authority.js";
import { prepareReplyRunToolAuthority } from "../auto-reply/reply/reply-tool-authority.js";
import { prepareSteeringDelivery } from "../auto-reply/reply/steering-delivery-preparation.js";
import { clearRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { withSessionTurn } from "./session-controller.admission.js";
import type { EmbeddedAgentQueueHandle } from "./session-controller.contracts.js";
import { replyMessageInjectionTargetOwner } from "./session-controller.contracts.js";
import { captureReplyExecutionSelection } from "./session-controller.execution-selection.js";
import { captureReplyMessageInjectionTarget } from "./session-controller.message-injection.js";
import {
  createMessageJoinIncumbent,
  messageJoinCaller,
  prepareJoinSession,
} from "./session-controller.message-join.fixture.test-support.js";
import { prepareReplyMessageContinuation } from "./session-controller.message-join.js";
import { steerSessionControllerOperation } from "./session-controller.steer.js";
import { testing } from "./session-controller.test-support.js";
import { createUserTurnTranscriptRecorder } from "./user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "./user-turn-transcript.test-support.js";

const dirs = useSessionStoreTempDirs(afterAll, "openclaw-native-reply-authority-");
const sessionId = "synthetic-native-reply";
const sessionKey = "agent:main:synthetic-native-reply";
afterEach(() => {
  testing.resetSessionControllerForTest();
  clearRuntimeConfigSnapshot();
});

// A cloud worker handle publishes no Gateway tool registration; queued steering may only
// use the reply operation's own route binding, with every requester check unchanged.
it.each(["unbound", "requester-unbound"] as const)(
  "refuses to steer a native handle without reply operation authority: %s",
  async (scenario) => {
    const { config, storePath } = await prepareJoinSession(dirs.make(), sessionKey, sessionId);
    const { incumbent, entry, authority } = createMessageJoinIncumbent({
      config,
      sessionId,
      sessionKey,
      senderId: "synthetic-sender",
      prompt: "Synthetic work",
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
          // Tool calls keep the handle's unregistered authority.
          expect(getControllerEmbeddedAttachment(operation)?.toolAuthority).toBeUndefined();
          if (scenario === "requester-unbound") {
            // The sessions_send path: the requester's own origin must match the incumbent.
            const requesterOrigin = captureRequesterOrigin({
              sessionKey: "agent:main:synthetic-requester",
              operatorProfileId: "synthetic-owner",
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
            expect(result).toMatchObject({
              status: "rejected",
              reason: "requester_origin_mismatch",
            });
            expect(sink).not.toHaveBeenCalled();
            return;
          }
          const target = captureReplyMessageInjectionTarget(operation);
          if (!target) {
            throw new Error("Expected captured native target");
          }
          const owner = target[replyMessageInjectionTargetOwner];
          const incoming: typeof incumbent = {
            ...incumbent,
            operatorAuthority: authority("synthetic-owner"),
            prompt: "Synthetic correction",
            run: { ...incumbent.run },
          };
          const caller = messageJoinCaller(incoming);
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
              caller,
              config,
              executionSelection: frozenSelection,
            },
          });
          expect(owner.toolAuthorityFingerprint).toBeUndefined();
          expect(prepared.kind).not.toBe("prepared");
          expect(sink).not.toHaveBeenCalled();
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
