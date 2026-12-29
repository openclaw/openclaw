import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, assert, beforeAll, expect, it, vi } from "vitest";
import { setInternalSteeringPreparation } from "../../packages/agent-core/src/internal-hooks.js";
import { PendingMessageQueue } from "../../packages/agent-core/src/pending-message-queue.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { listRunningSessions } from "../agents/bash-process-registry.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { createAgentRunDirectAbortError } from "../agents/run-termination.js";
import * as descendants from "../agents/subagents/cancel-descendants.js";
import { dispatchInboundMessageWithDispatcher } from "../auto-reply/dispatch.js";
import * as agentExecution from "../auto-reply/reply/agent-runner-execution.js";
import { getFollowupQueueDepth } from "../auto-reply/reply/queue/enqueue.js";
import * as sessionEventHandoff from "../auto-reply/reply/session-event-handoff.js";
import { enqueueSessionEventForHost } from "../auto-reply/reply/session-event-handoff.js";
import {
  createHostIngressFixture,
  ingressInput,
  ingressMessage,
} from "../channels/message-access/host-ingress.test-support.js";
import { resolveBaseConversationId } from "../channels/plugins/session-conversation.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import * as withdrawal from "../config/sessions/session-pending-input-withdrawal.js";
import type * as TranscriptLease from "../config/sessions/transcript-lease.js";
import { waitForAbortSignal } from "../infra/abort-signal.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getProcessSupervisor } from "../process/supervisor/index.js";
import * as messageInjection from "../sessions/session-controller.message-injection.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import {
  getRpcSource,
  getRpcSourceStartedAt,
  listRpcSourceEntries,
  requestRpcSourceCancellation,
} from "../sessions/session-controller.rpc-sources.js";
import { hasReplyOperationExecutionStarted } from "../sessions/session-controller.state.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../shared/transcript-only-openclaw-assistant.js";
import type * as ChatAbortLifecycle from "./chat-abort-lifecycle-internal.js";
import { stopWorkStartedBy } from "./chat-abort-stop-work.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as abortMetadata from "./server-methods/chat-aborted-partial.js";
import * as ChatInject from "./server-methods/chat-inject.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import * as transcriptPersistence from "./server-methods/chat-transcript-persistence.js";
import * as systemChanges from "./server-methods/system-changes.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  chatEvents,
  holdReplies,
  startHeld,
  until,
  type Fixture,
} from "./server.participation-access-loss.test-support.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { SessionMutationFactsUnavailableError } from "./session-sharing-incognito.js";
import type * as SessionSharingPreparation from "./session-sharing-preparation.js";
import { disconnectGatewayClient } from "./test-helpers.e2e.js";

const failingReads = vi.hoisted(() => ({ left: 0 }));
const { noticeGate, gated, settles } = vi.hoisted(() => {
  const gate = {
    at: undefined as "wait" | "inject" | undefined,
    hold: undefined as Promise<void> | undefined,
    reached: false,
    settled: false,
  };
  return {
    noticeGate: gate,
    gated: async <T>(step: "wait" | "inject", run: () => Promise<T>) => {
      if (gate.at === step) {
        gate.at = undefined;
        gate.reached = true;
        await gate.hold;
      }
      return await run();
    },
    settles: async <T>(run: () => Promise<T>) => {
      try {
        return await run();
      } finally {
        gate.settled = gate.reached;
      }
    },
  };
});
vi.mock("./chat-abort-lifecycle-internal.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ChatAbortLifecycle>();
  return {
    ...actual,
    waitForChatAbortAcknowledgment: async <T>(settlement: Promise<T>) =>
      await gated("wait", () => actual.waitForChatAbortAcknowledgment(settlement)),
  };
});
vi.mock("./session-sharing-preparation.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionSharingPreparation>();
  return {
    ...actual,
    prepareSessionMutationFacts: async (
      ...args: Parameters<typeof actual.prepareSessionMutationFacts>
    ) => {
      if (args[0].followLifecycle && failingReads.left > 0) {
        failingReads.left -= 1;
        throw new SessionMutationFactsUnavailableError();
      }
      return await actual.prepareSessionMutationFacts(...args);
    },
  };
});
vi.mock("./server-methods/chat-inject.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ChatInject>();
  return {
    ...actual,
    injectGatewayAssistantMessage: async (
      ...args: Parameters<typeof actual.injectGatewayAssistantMessage>
    ) =>
      args[1].literal
        ? await settles(() => gated("inject", () => actual.injectGatewayAssistantMessage(...args)))
        : await actual.injectGatewayAssistantMessage(...args),
  };
});
vi.mock("../config/sessions/transcript-lease.js", async (importOriginal) => {
  const actual = await importOriginal<typeof TranscriptLease>();
  return {
    ...actual,
    acquireTranscriptLease: async (...args: Parameters<typeof actual.acquireTranscriptLease>) => {
      try {
        return await actual.acquireTranscriptLease(...args);
      } catch (error) {
        if (args[2]?.exact === "lifecycle") {
          noticeGate.settled = noticeGate.reached;
        }
        throw error;
      }
    },
  };
});

async function sharedSession(fixture: Fixture, signal: AbortSignal, label: string) {
  const session = await fixture.sender.request<{ key: string }>(
    "sessions.create",
    { agentId: "main", label, visibility: "shared" },
    { signal },
  );
  await fixture.sender.request(
    "session.members.add",
    { agentId: "main", sessionKey: session.key, identityId: fixture.carol.id, access: "send" },
    { signal },
  );
  return session.key;
}

const denyExecUnlessRan = async (fixture: Fixture, ran: () => boolean) => {
  let id: string | undefined;
  await vi.waitFor(
    async () => {
      const pending = await fixture.sender.request<
        { id: string; request: { toolName?: string } }[]
      >("plugin.approval.list", {});
      id = pending.find(({ request }) => request.toolName === "exec")?.id;
      expect(id !== undefined || ran()).toBe(true);
    },
    { timeout: 20_000 },
  );
  if (id) {
    await fixture.sender.request("plugin.approval.resolve", { id, decision: "deny" });
  }
};
const aborted = (fixture: Fixture, runId: string) =>
  chatEvents(fixture, runId).find((event) => event.state === "aborted");

it("stops only the removed person's runs in that session, keeps partial output and tells the session", async ({
  signal,
}) => {
  const runIds = ["hold-carol-removed", "hold-carol-kept", "hold-owner"];
  const firstOutput = new Map(runIds.map((id) => [id, createDeferred<unknown>()]));
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const removedFrom = await sharedSession(fixture, signal, "Removed from");
      const stillMember = await sharedSession(fixture, signal, "Still member");
      const ownerOnly = await sharedSession(fixture, signal, "Owner run");
      await startHeld(fixture, signal, "invited", removedFrom, "hold-carol-removed");
      await startHeld(fixture, signal, "invited", stillMember, "hold-carol-kept");
      await startHeld(fixture, signal, "sender", ownerOnly, "hold-owner");
      for (const [id, output] of firstOutput) {
        expect(await withinTest(output.promise, signal), id).toMatchObject({
          state: "delta",
          deltaText: `partial ${id}`,
        });
        expect(replies.held(id), id).toBe(true);
      }

      await fixture.sender.request(
        "sessions.messages.subscribe",
        { key: removedFrom, agentId: "main" },
        { signal },
      );
      const operation = findSessionControllerOperationByRunId("hold-carol-removed");
      assert.isDefined(operation);
      const release = operation.retainExecution();
      try {
        await fixture.sender.request(
          "session.members.remove",
          { agentId: "main", sessionKey: removedFrom, identityId: fixture.carol.id },
          { signal },
        );
        expect(aborted(fixture, "hold-carol-removed")).toMatchObject({
          stopReason: "access-removed",
          message: { content: [{ type: "text", text: "partial hold-carol-removed" }] },
        });
      } finally {
        release();
      }
      const notice = "Stopped 1 run started by Carol: their access to this session changed.";
      await until(
        () =>
          fixture.events.sender.some(
            ({ event, payload }) =>
              event === "session.message" && JSON.stringify(payload).includes(notice),
          ),
        "access-change notice",
      );
      const history = await fixture.sender.request<{ messages: unknown[] }>(
        "chat.history",
        { agentId: "main", sessionKey: removedFrom, limit: 50 },
        { signal },
      );
      const transcript = JSON.stringify(history.messages);
      const partial = "partial hold-carol-removed";
      expect(transcript).toContain(partial);
      expect(transcript.indexOf(notice)).toBeGreaterThan(transcript.indexOf(partial));

      expect(aborted(fixture, "hold-carol-kept")).toBeUndefined();
      expect(aborted(fixture, "hold-owner")).toBeUndefined();
      replies.release("hold-carol-kept");
      replies.release("hold-owner");
      for (const runId of ["hold-carol-kept", "hold-owner"]) {
        await expect(
          fixture.sender.request("agent.wait", { runId }, { signal }),
        ).resolves.toMatchObject({ status: "ok" });
      }

      const requests = fixture.providerRequests.length;
      await expect(
        fixture.invited.request(
          "chat.send",
          {
            agentId: "main",
            sessionKey: removedFrom,
            message: "after removal",
            idempotencyKey: "after-removal",
          },
          { signal },
        ),
      ).rejects.toThrow();
      expect(fixture.providerRequests).toHaveLength(requests);
    },
    {
      maxInvitedAccess: "send",
      onInvitedEvent: ({ event, payload }) => {
        if (
          event === "chat" &&
          isRecord(payload) &&
          typeof payload.runId === "string" &&
          payload.state !== "status"
        ) {
          firstOutput.get(payload.runId)?.resolve(payload);
        }
      },
    },
  );
});

beforeAll(() => {
  resolveBaseConversationId("webchat", "user:warm-up");
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(noticeGate, { at: undefined, hold: undefined, reached: false, settled: false });
});

const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const STOPPED_CAROL = "Stopped 1 run started by Carol: their access to this session changed.";

function retainProducer(runId: string) {
  const operation = findSessionControllerOperationByRunId(runId);
  assert.isDefined(operation);
  return operation.retainExecution();
}

async function historyText(fixture: Fixture, signal: AbortSignal, sessionKey: string) {
  const history = await fixture.sender.request<{ messages: unknown[] }>(
    "chat.history",
    { agentId: "main", sessionKey, limit: 50 },
    { signal },
  );
  return JSON.stringify(history.messages);
}

function providerInput(body: string) {
  const { input } = JSON.parse(body) as { input: Array<{ role?: string; content?: unknown }> };
  return input.map((item) => ({ role: item.role, text: JSON.stringify(item.content ?? "") }));
}

async function providerRequestFor(
  fixture: Fixture,
  signal: AbortSignal,
  sessionKey: string,
  message: string,
) {
  await fixture.sender.request(
    "chat.send",
    { agentId: "main", sessionKey, message, idempotencyKey: message },
    { signal },
  );
  let body: string | undefined;
  await until(() => {
    body = fixture.providerRequests.findLast((request) => request.includes(message));
    return body !== undefined;
  }, "provider request");
  return body!;
}

it("shows the model its stopped partial reply, marked as interrupted, on the next message", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Stop then continue");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-stopped");
      await until(() => replies.held("hold-stopped"), "streaming run");
      await fixture.sender.request(
        "chat.abort",
        { agentId: "main", sessionKey, runId: "hold-stopped" },
        { signal },
      );
      await vi.waitFor(
        async () =>
          expect(await historyText(fixture, signal, sessionKey)).toContain("partial hold-stopped"),
        { timeout: 10_000 },
      );

      const input = providerInput(
        await providerRequestFor(fixture, signal, sessionKey, "please continue"),
      );
      const at = (role: string, text: string) =>
        input.findIndex((item) => item.role === role && item.text.includes(text));
      const partial = at("assistant", "partial hold-stopped");
      expect(input.filter((item) => item.text.includes("partial hold-stopped"))).toHaveLength(1);
      expect(input[partial + 1]).toEqual({
        role: "assistant",
        text: expect.stringContaining(STOPPED_PARTIAL_MODEL_TAG),
      });
      expect(at("user", "Reply to hold-stopped")).toBeLessThan(partial);
      expect(partial + 1).toBeLessThan(at("user", "please continue"));
      expect(await historyText(fixture, signal, sessionKey)).not.toContain(
        STOPPED_PARTIAL_MODEL_TAG,
      );
      replies.release("hold-stopped");
    },
    { maxInvitedAccess: "send" },
  );
});

it("keeps the access-loss notice out of the model's next request", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Notice stays local");
      await startHeld(fixture, signal, "invited", sessionKey, "hold-removed-run");
      await until(() => replies.held("hold-removed-run"), "streaming run");
      await fixture.sender.request(
        "session.members.remove",
        { agentId: "main", sessionKey, identityId: fixture.carol.id },
        { signal },
      );
      await vi.waitFor(
        async () => expect(await historyText(fixture, signal, sessionKey)).toContain(STOPPED_CAROL),
        { timeout: 10_000 },
      );

      const body = await providerRequestFor(fixture, signal, sessionKey, "owner follow-up");
      expect(body).toContain("partial hold-removed-run");
      expect(body).not.toContain(STOPPED_CAROL);
      replies.release("hold-removed-run");
    },
    { maxInvitedAccess: "send" },
  );
});

it("removes access at once when the stopped producer does not finish, and posts the notice at the Stop bound", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Stuck producer");
      await startHeld(fixture, signal, "invited", sessionKey, "hold-stuck");
      await until(() => replies.held("hold-stuck"), "streaming run");

      const release = retainProducer("hold-stuck");
      try {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
        await expect(
          fixture.sender.request(
            "session.members.remove",
            { agentId: "main", sessionKey, identityId: fixture.carol.id },
            { signal },
          ),
        ).resolves.toMatchObject({ ok: true });
        expect(aborted(fixture, "hold-stuck")).toBeDefined();
        const requests = fixture.providerRequests.length;
        await expect(
          fixture.invited.request(
            "chat.send",
            { agentId: "main", sessionKey, message: "still here?", idempotencyKey: "stuck-next" },
            { signal },
          ),
        ).rejects.toThrow();
        expect(fixture.providerRequests).toHaveLength(requests);
        expect(await historyText(fixture, signal, sessionKey)).not.toContain(STOPPED_CAROL);

        await vi.advanceTimersByTimeAsync(15_000);
        await vi.waitFor(
          async () =>
            expect(await historyText(fixture, signal, sessionKey)).toContain(STOPPED_CAROL),
          { timeout: 10_000 },
        );
      } finally {
        release();
      }
    },
    { maxInvitedAccess: "send" },
  );
});

it.for([
  { order: "before the notice task starts", at: "wait" as const },
  { order: "after the notice holds the conversation", at: "inject" as const },
])(
  "keeps the access-loss notice out of a conversation reset $order",
  async ({ at }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const replies = holdReplies(fixture);
        const sessionKey = await sharedSession(fixture, signal, `Reset ${at}`);
        await startHeld(fixture, signal, "invited", sessionKey, `hold-reset-${at}`);
        await until(() => replies.held(`hold-reset-${at}`), "streaming run");

        const notice = Promise.withResolvers<void>();
        Object.assign(noticeGate, { at, hold: notice.promise });
        const release = retainProducer(`hold-reset-${at}`);
        try {
          await fixture.sender.request(
            "session.members.remove",
            { agentId: "main", sessionKey, identityId: fixture.carol.id },
            { signal },
          );
        } finally {
          release();
        }
        try {
          await until(() => noticeGate.reached, "access-loss notice waiting");
          await fixture.sender.request(
            "sessions.reset",
            { agentId: "main", key: sessionKey },
            { signal },
          );
        } finally {
          notice.resolve();
        }
        await until(() => noticeGate.settled, "access-loss notice settled");

        expect(await historyText(fixture, signal, sessionKey)).not.toContain(STOPPED_CAROL);
      },
      { maxInvitedAccess: "send" },
    );
  },
);

it("deletes a session on the first call while its reply is streaming", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Deleted while streaming");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-deleted");
      await until(() => replies.held("hold-deleted"), "streaming run");

      await expect(
        fixture.sender.request(
          "sessions.delete",
          { agentId: "main", key: sessionKey, deleteTranscript: true },
          { signal },
        ),
      ).resolves.toMatchObject({ ok: true, deleted: true });
      expect(aborted(fixture, "hold-deleted")).toBeDefined();
      const list = await fixture.sender.request<{ sessions: Array<{ key: string }> }>(
        "sessions.list",
        { agentId: "main" },
        { signal },
      );
      expect(list.sessions.map((session) => session.key)).not.toContain(sessionKey);
    },
    { maxInvitedAccess: "send" },
  );
});

it.for([
  "after the downgrade",
  "after a refused withdrawal",
  "while the notice read is held",
  "after claiming but before starting execution",
  "after a reset without a notice pin",
] as const)(
  "stops a preparing send for both clients when dispatch starts %s",
  async (order, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const sessionKey = await sharedSession(fixture, signal, "Preparing downgrade");
        const runId = "hold-race";
        const release = createDeferred();
        const dispatch = chatDispatch.startChatDispatch;
        using delayed = vi
          .spyOn(chatDispatch, "startChatDispatch")
          .mockImplementationOnce(async (params) => {
            await release.promise;
            return await dispatch(params);
          });
        const downgrade = () =>
          fixture.sender.request(
            "session.members.setAccess",
            { agentId: "main", sessionKey, identityId: fixture.carol.id, access: "read" },
            { signal },
          );
        const published = () =>
          vi.waitFor(
            () =>
              expect(fixture.events.sender).toContainEqual(
                expect.objectContaining({
                  event: "session.sharing",
                  payload: expect.objectContaining({
                    sessionKey,
                    identityId: fixture.carol.id,
                    access: "read",
                  }),
                }),
              ),
            { timeout: 10_000 },
          );
        try {
          await startHeld(fixture, signal, "invited", sessionKey, runId);
          const source = getRpcSource(runId);
          assert.isDefined(source);
          const handoff = delayed.mock.results[0]?.value;
          assert.isDefined(handoff);
          if (order === "after a refused withdrawal") {
            const enteredGate = createEnteredGate();
            using _ = vi
              .spyOn(withdrawal, "discardSessionPendingInput")
              .mockImplementationOnce(async () => {
                await enteredGate.hold();
                return false;
              });
            const removal = fixture.invited.request(
              "chat.abort",
              { agentId: "main", sessionKey, runId, discardPendingInput: true },
              { signal },
            );
            try {
              await enteredGate.waitForEntry(removal, "withdrawal was not attempted", signal);
              expect(source.input.withdrawalHolds).toBe(1);
              await downgrade();
            } finally {
              enteredGate.release();
              await expect(removal).resolves.toMatchObject({ aborted: false, runIds: [] });
            }
            expect(source.input.withdrawalHolds).toBe(0);
          } else if (order === "after a reset without a notice pin") {
            using failedSnapshot = vi.spyOn(abortMetadata, "prepareChatAbortSessionSnapshot");
            failedSnapshot.mockResolvedValueOnce({
              ok: false,
              error: new Error("unavailable notice snapshot"),
            });
            const enteredGate = createEnteredGate();
            const inject = ChatInject.injectGatewayAssistantMessage;
            using delayedNotice = vi.spyOn(ChatInject, "injectGatewayAssistantMessage");
            delayedNotice.mockImplementationOnce(async (...args) => {
              await enteredGate.hold();
              return await inject(...args);
            });
            const change = downgrade();
            try {
              await withinTest(Promise.race([change, enteredGate.entered]), signal);
              release.resolve();
              await handoff;
              await fixture.sender.request(
                "sessions.reset",
                { agentId: "main", key: sessionKey },
                { signal },
              );
            } finally {
              enteredGate.release();
              await change;
            }
            expect(await historyText(fixture, signal, sessionKey)).not.toContain(STOPPED_CAROL);
          } else if (order === "after claiming but before starting execution") {
            const claimedGate = createEnteredGate();
            const execute = agentExecution.executeAgentTurn;
            using delayedStart = vi.spyOn(agentExecution, "executeAgentTurn");
            delayedStart.mockImplementationOnce(async (params) => {
              await claimedGate.hold();
              return await execute(params);
            });
            release.resolve();
            try {
              await claimedGate.waitForEntry(handoff, "send never claimed its turn", signal);
              const operation = source.input.claim?.operation;
              assert.isDefined(operation);
              expect(hasReplyOperationExecutionStarted(operation)).toBe(false);
              expect(getRpcSourceStartedAt(source)).toBeUndefined();
              const proceed = createDeferred();
              const cancel = descendants.abortControlledSubagents;
              using delayedCascade = vi.spyOn(descendants, "abortControlledSubagents");
              delayedCascade.mockImplementationOnce(async (params) => {
                await proceed.promise;
                return await cancel(params);
              });
              const change = downgrade();
              try {
                await published();
                claimedGate.release();
                await withinTest(waitForAbortSignal(source.input.abortSignal, handoff), signal);
              } finally {
                proceed.resolve();
                await change;
              }
            } finally {
              claimedGate.release();
            }
          } else if (order === "while the notice read is held") {
            const metadata = createDeferred();
            const snapshot = abortMetadata.prepareChatAbortSessionSnapshot;
            using _ = vi
              .spyOn(abortMetadata, "prepareChatAbortSessionSnapshot")
              .mockImplementationOnce(async (params) => {
                await metadata.promise;
                return await snapshot(params);
              });
            const change = downgrade();
            try {
              await published();
              release.resolve();
              await withinTest(waitForAbortSignal(source.input.abortSignal, handoff), signal);
            } finally {
              metadata.resolve();
              await change;
            }
          } else {
            await downgrade();
          }
          release.resolve();
          await handoff;
          const matched = fixture.providerRequests.filter(
            (body) =>
              !body.includes("Generate a concise session title") &&
              body.includes(`Reply to ${runId}`),
          );
          expect(matched.length, "provider requests for the downgraded send").toBe(0);
          for (const client of ["sender", "invited"] as const) {
            await until(
              () =>
                chatEvents(fixture, runId, client).some(
                  (event) => event.state === "aborted" && event.stopReason === "access-reduced",
                ),
              `access-reduced event for ${client}`,
            );
          }
        } finally {
          release.resolve();
          await delayed.mock.results[0]?.value;
        }
      },
      { maxInvitedAccess: "send" },
    );
  },
);

it.for<{
  change: string;
  carolRole?: "creator";
  refused: boolean;
  failedReads: number;
  invitedTools?: string[];
  steered?: true;
  slowDatabase?: true;
}>([
  { change: "invitation lowered to read", refused: true, failedReads: 0 },
  {
    change: "role lowered without an invitation",
    carolRole: "creator",
    refused: true,
    failedReads: 0,
  },
  { change: "access unchanged", carolRole: "creator", refused: false, failedReads: 0 },
  {
    change: "steered, role lowered",
    carolRole: "creator",
    refused: true,
    failedReads: 0,
    steered: true,
  },
  {
    change: "steered, role lowered, slow database",
    carolRole: "creator",
    refused: true,
    failedReads: 0,
    steered: true,
    slowDatabase: true,
  },
  {
    change: "steered, access unchanged",
    carolRole: "creator",
    refused: false,
    failedReads: 0,
    steered: true,
  },
  { change: "two failed reads", carolRole: "creator", refused: false, failedReads: 2 },
  {
    change: "two failed reads for an invited person",
    refused: false,
    failedReads: 2,
  },
  {
    change: "role replaced by an invitation with fewer tools",
    carolRole: "creator",
    refused: false,
    failedReads: 0,
    invitedTools: ["process"],
  },
])("checks a queued message again before its turn: $change", async (row, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const reply = fixture.providerReplies.reply!;
      fixture.providerReplies.reply = (body, response) => {
        if (
          row.invitedTools &&
          body.includes("Reply to hold-queued") &&
          !body.includes("_QUEUED") &&
          !body.includes("Generate a concise session title")
        ) {
          writeToolCall(response, "exec", { command: "echo RAN_'FOR'_QUEUED" });
        } else {
          reply(body, response);
        }
      };
      const sessionKey = row.carolRole
        ? (
            await fixture.sender.request<{ key: string }>(
              "sessions.create",
              { agentId: "main", visibility: "shared" },
              { signal },
            )
          ).key
        : await sharedSession(fixture, signal, "Queued downgrade");
      const saved = createDeferred();
      let roleChange: Promise<unknown> | undefined;
      await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
      try {
        await until(() => replies.held("hold-predecessor"), "predecessor streaming");
        await fixture.invited.request(
          "chat.send",
          {
            agentId: "main",
            sessionKey,
            message: "Reply to hold-queued",
            idempotencyKey: "hold-queued",
            ...(row.steered ? {} : { queueMode: "followup" }),
          },
          { signal },
        );
        if (row.steered) {
          await until(
            () => getRpcSource("hold-queued")?.input.injection?.accepted === true,
            "message handed to the running turn",
          );
        } else {
          await expect(
            fixture.sender.request(
              "agent.wait",
              { runId: "hold-queued", timeoutMs: 10_000 },
              { signal },
            ),
          ).resolves.toMatchObject({
            status: "pending",
            timeoutPhase: "queue",
            providerStarted: false,
          });
        }
        const queuedSource = getRpcSource("hold-queued");
        assert.isDefined(queuedSource);
        const queuedCustody = queuedSource.input.custody;
        if (row.invitedTools) {
          await fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role: "invited" },
            { signal },
          );
          await fixture.sender.request(
            "session.members.add",
            { agentId: "main", sessionKey, identityId: fixture.carol.id, access: "send" },
            { signal },
          );
        } else if (!row.refused) {
          expect(aborted(fixture, "hold-queued")).toBeUndefined();
        } else if (!row.carolRole) {
          await fixture.sender.request(
            "session.members.setAccess",
            { agentId: "main", sessionKey, identityId: fixture.carol.id, access: "read" },
            { signal },
          );
        } else {
          const record = systemChanges.recordRoleAssignmentChange;
          using recording = vi
            .spyOn(systemChanges, "recordRoleAssignmentChange")
            .mockImplementationOnce(async (...args) => {
              await saved.promise;
              return await record(...args);
            });
          roleChange = fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role: "guest" },
            { signal },
          );
          if (row.slowDatabase) {
            await until(() => recording.mock.calls.length === 1, "role change being recorded");
          } else {
            saved.resolve();
            await roleChange;
          }
        }
        failingReads.left = row.failedReads;
        replies.release("hold-predecessor");
        if (!row.refused) {
          const ranExec = () =>
            fixture.providerRequests.some((body) => body.includes("RAN_FOR_QUEUED"));
          if (row.invitedTools) {
            await denyExecUnlessRan(fixture, ranExec);
          }
          await until(() => replies.held("hold-queued"), "queued message running");
          expect(failingReads.left).toBe(0);
          replies.release("hold-queued");
          await until(
            () => chatEvents(fixture, "hold-queued").some((event) => event.state === "final"),
            "queued message answered",
          );
          expect(ranExec()).toBe(false);
          return;
        }
        await until(
          () =>
            chatEvents(fixture, "hold-queued").some((event) =>
              ["aborted", "error", "final"].includes(event.state ?? ""),
            ),
          "queued message refused",
        );
        await until(
          () => getRpcSource("hold-queued") === undefined,
          "refused queued input retired",
        );
        expect(queuedCustody.failure).toMatchObject({
          message: `Session "${sessionKey}" was not found.`,
        });
        expect(chatEvents(fixture, "hold-queued").map((event) => event.state)).not.toContain(
          "final",
        );
        expect(
          fixture.providerRequests.some(
            (body) =>
              !body.includes("Generate a concise session title") &&
              body.includes("Reply to hold-queued"),
          ),
        ).toBe(false);
        await expect(
          fixture.invited.request(
            "chat.send",
            { agentId: "main", sessionKey, message: "as reader", idempotencyKey: "as-reader" },
            { signal },
          ),
        ).rejects.toThrow();
      } finally {
        saved.resolve();
        await roleChange;
        failingReads.left = 0;
        replies.release("hold-predecessor");
        replies.release("hold-queued");
      }
    },
    {
      maxInvitedAccess: "send",
      ...(row.carolRole ? { carolRole: row.carolRole } : {}),
      ...(row.invitedTools
        ? {
            invitedTools: row.invitedTools,
            tools: {
              profile: "minimal",
              alsoAllow: ["exec", "process"],
              exec: { host: "gateway", security: "full", ask: "off" },
            },
          }
        : {}),
    },
  );
});

const steersIntoRunningTurn = async (
  fixture: Fixture,
  signal: AbortSignal,
  who: "sender" | "invited",
  sessionKey: string,
  id: string,
  extra: Record<string, unknown> = {},
) => {
  await fixture[who].request(
    "chat.send",
    { agentId: "main", sessionKey, message: `Reply to ${id}`, idempotencyKey: id, ...extra },
    { signal },
  );
  await until(
    () => getRpcSource(id)?.input.injection?.accepted === true,
    `${id} handed to the running turn`,
  );
};
const turnRequests = (fixture: Fixture) =>
  fixture.providerRequests.filter((body) => !body.includes("Generate a concise session title"));

it.for([
  { moment: "while the turn is taking the message", taken: false },
  { moment: "right after the turn took the message", taken: true },
])("keeps a steered message in one place when access is lost $moment", async (row, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const { key: sessionKey } = await fixture.sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", visibility: "shared" },
        { signal },
      );
      const isCarols = (message: unknown) =>
        JSON.stringify(message).includes("Reply to hold-queued");
      const taking = createDeferred();
      const proceed = createDeferred();
      using spies = new DisposableStack();
      const admit: PendingMessageQueue["admit"] = Reflect.get(
        PendingMessageQueue.prototype,
        "admit",
      );
      spies.use(vi.spyOn(PendingMessageQueue.prototype, "admit")).mockImplementation(function (
        this: PendingMessageQueue,
        message,
        timing,
      ) {
        if (isCarols(message)) {
          setInternalSteeringPreparation(message, async () => {
            taking.resolve();
            await proceed.promise;
            return undefined;
          });
        }
        return admit.call(this, message, timing);
      });
      const commit: PendingMessageQueue["commit"] = Reflect.get(
        PendingMessageQueue.prototype,
        "commit",
      );
      let withdrawnAfterCommit = false;
      spies.use(vi.spyOn(PendingMessageQueue.prototype, "commit")).mockImplementation(function (
        this: PendingMessageQueue,
        message,
      ) {
        commit.call(this, message);
        const injection = getRpcSource("hold-queued")?.input.injection;
        if (row.taken && isCarols(message) && injection) {
          withdrawnAfterCommit = true;
          injection.withdrawal.abort();
        }
      });
      const lowerRole = () =>
        fixture.sender.request(
          "users.setRole",
          { profileId: fixture.carol.id, role: "guest" },
          { signal },
        );
      await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
      try {
        await until(() => replies.held("hold-predecessor"), "predecessor streaming");
        await steersIntoRunningTurn(fixture, signal, "invited", sessionKey, "hold-queued");
        const custody = getRpcSource("hold-queued")!.input.custody;
        replies.release("hold-predecessor");
        await withinTest(taking.promise, signal);
        if (!row.taken) {
          await lowerRole();
        }
        proceed.resolve();
        if (row.taken) {
          await until(() => replies.held("hold-queued"), "running turn answering the message");
          expect(withdrawnAfterCommit).toBe(true);
          await lowerRole();
          replies.release("hold-queued");
        }
        await until(() => getRpcSource("hold-queued") === undefined, "message settled");
        await expect(
          fixture.sender.request("agent.wait", { runId: "hold-predecessor" }, { signal }),
        ).resolves.toMatchObject({ status: "ok" });
        await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
        await until(() => replies.held("hold-next"), "next message running");
        replies.release("hold-next");
        const mine = turnRequests(fixture).filter(
          (body) => body.includes("Reply to hold-queued") && !body.includes("Reply to hold-next"),
        );
        expect(mine).toHaveLength(row.taken ? 1 : 0);
        if (row.taken) {
          expect(custody.failure).toBeUndefined();
        } else {
          expect(custody.failure).toMatchObject({
            message: `Session "${sessionKey}" was not found.`,
          });
          expect(turnRequests(fixture).join("\n")).not.toContain("Reply to hold-queued");
        }
      } finally {
        proceed.resolve();
        for (const id of ["hold-predecessor", "hold-queued", "hold-next"]) {
          replies.release(id);
        }
      }
    },
    { maxInvitedAccess: "send", carolRole: "creator" },
  );
});

it.for<{
  sent: string;
  steered?: true;
  click: "before" | "with" | "after";
  restart?: true;
  keepsAccess?: true;
}>([
  { sent: "steered, click after access loss", steered: true, click: "after" },
  { sent: "click after access loss", click: "after" },
  { sent: "click after access loss and restart", click: "after", restart: true },
  { sent: "click as access is lost", click: "with" },
  { sent: "click before access loss", click: "before" },
  { sent: "access unchanged, someone else's click", click: "before", keepsAccess: true },
])(
  "lets the queue decide when someone else presses Steer on a message: $sent",
  async (row, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const replies = holdReplies(fixture);
        const { key: sessionKey, sessionId } = await fixture.sender.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main", visibility: "shared" }, { signal });
        const lowerRole = () =>
          fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role: row.restart ? "invited" : "guest" },
            { signal },
          );
        const pressSteer = () =>
          fixture.sender.request<{ status: string; reason?: string }>(
            "chat.steerNow",
            { agentId: "main", sessionKey, sessionId, runId: "hold-queued", retryQueued: true },
            { signal },
          );
        await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
        try {
          await until(() => replies.held("hold-predecessor"), "predecessor streaming");
          if (row.steered) {
            await steersIntoRunningTurn(fixture, signal, "invited", sessionKey, "hold-queued");
          } else {
            await fixture.invited.request(
              "chat.send",
              {
                agentId: "main",
                sessionKey,
                message: "Reply to hold-queued",
                idempotencyKey: "hold-queued",
                queueMode: "followup",
              },
              { signal },
            );
            await until(
              () => getRpcSource("hold-queued")?.input.custody.enqueued === true,
              "message waiting",
            );
          }
          const { input } = getRpcSource("hold-queued")!;
          if (row.click === "before") {
            await expect(pressSteer()).resolves.toMatchObject({ status: "accepted" });
          }
          if (row.keepsAccess) {
            replies.release("hold-predecessor");
            await until(() => replies.held("hold-queued"), "message answered in the running turn");
            replies.release("hold-queued");
            await expect(
              fixture.sender.request("agent.wait", { runId: "hold-predecessor" }, { signal }),
            ).resolves.toMatchObject({ status: "ok" });
            await until(() => getRpcSource("hold-queued") === undefined, "message settled");
            expect(input.custody.failure).toBeUndefined();
            return;
          }
          if (row.click === "with") {
            await Promise.all([pressSteer(), lowerRole()]);
          } else {
            await lowerRole();
          }
          if (row.restart) {
            await fixture.restart();
            await vi.waitFor(
              async () => {
                const { pendingInputs } = await fixture.sender.request<{
                  pendingInputs?: { items: { runId?: string; state: string }[] };
                }>("chat.history", { agentId: "main", sessionKey, limit: 50 }, { signal });
                expect(pendingInputs?.items).toContainEqual(
                  expect.objectContaining({ runId: "hold-queued", state: "cancelled" }),
                );
              },
              { timeout: 20_000 },
            );
            await until(() => replies.held("hold-predecessor"), "running turn resumed");
            await expect(pressSteer()).resolves.toEqual({ status: "settled" });
          } else if (row.click === "after") {
            await until(() => input.injection === undefined, "message back in the queue");
            await expect(pressSteer()).resolves.toEqual({
              status: "queued",
              reason: "unavailable",
            });
            expect(input).toMatchObject({ phase: "waiting", custody: { enqueued: true } });
          }
          replies.release("hold-predecessor");
          await until(() => getRpcSource("hold-queued") === undefined, "message refused");
          await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
          await until(() => replies.held("hold-next"), "next message running");
          replies.release("hold-next");
          expect(turnRequests(fixture).join("\n")).not.toContain("Reply to hold-queued");
          if (!row.restart) {
            expect(input.custody.failure).toMatchObject({
              message: `Session "${sessionKey}" was not found.`,
            });
          }
        } finally {
          for (const id of ["hold-predecessor", "hold-queued", "hold-next"]) {
            replies.release(id);
          }
        }
      },
      {
        maxInvitedAccess: "send",
        carolRole: "creator",
        invitedScopes: ["operator.read", "operator.write"],
      },
    );
  },
);

it.for<{ sent: string; steered?: true }>([{ sent: "waiting" }, { sent: "steered", steered: true }])(
  "runs a message once after a role change and a restart when the person may still write: $sent",
  async (row, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const replies = holdReplies(fixture);
        const { key: sessionKey } = await fixture.sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main", visibility: "shared" },
          { signal },
        );

        await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
        try {
          await until(() => replies.held("hold-predecessor"), "predecessor streaming");
          if (row.steered) {
            await steersIntoRunningTurn(fixture, signal, "invited", sessionKey, "hold-queued");
          } else {
            await fixture.invited.request(
              "chat.send",
              {
                agentId: "main",
                sessionKey,
                message: "Reply to hold-queued",
                idempotencyKey: "hold-queued",
                queueMode: "followup",
              },
              { signal },
            );
            await until(
              () => getRpcSource("hold-queued")?.input.custody.enqueued === true,
              "message waiting",
            );
          }
          await fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role: "creator" },
            { signal },
          );
          const sentBefore = turnRequests(fixture).length;
          await fixture.restart();
          for (const id of ["hold-predecessor", "hold-queued"]) {
            await until(() => replies.held(id), `${id} running after the restart`);
            replies.release(id);
          }
          await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
          await until(() => replies.held("hold-next"), "next message running");
          replies.release("hold-next");
          const last = turnRequests(fixture)
            .slice(sentBefore)
            .map((body) => [...body.matchAll(/Reply to (hold-[a-z-]+)/g)].at(-1)?.[1]);
          expect(last.filter((id) => id === "hold-queued")).toHaveLength(1);
        } finally {
          for (const id of ["hold-predecessor", "hold-queued", "hold-next"]) {
            replies.release(id);
          }
        }
      },
      { maxInvitedAccess: "send", carolRole: "administrator" },
    );
  },
);

it.for<{
  sent: string;
  role?: "creator" | "guest";
  event?: "restart" | "reply ends" | "reply ended" | "Stop";
  noFallback?: true;
  ended?: string;
  runs: number;
}>([
  { sent: "may write", role: "creator", runs: 1 },
  { sent: "access lost", role: "guest", runs: 0 },
  { sent: "no fallback", role: "creator", noFallback: true, ended: "failed", runs: 0 },
  { sent: "reply ends", role: "creator", event: "reply ends", runs: 1 },
  { sent: "reply ended first", role: "creator", event: "reply ended", runs: 1 },
  { sent: "access lost after the reply", role: "guest", event: "reply ended", runs: 1 },
  { sent: "restart", role: "creator", event: "restart", runs: 1 },
  { sent: "restart, access lost", role: "guest", event: "restart", runs: 0 },
  { sent: "stopped", event: "Stop", ended: "user-stop", runs: 0 },
])("settles a direct steer once: $sent", async (row, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      if (row.noFallback) {
        const { hash } = await fixture.sender.request<{ hash: string }>("config.get", {});
        await fixture.sender.request("config.patch", {
          baseHash: hash,
          raw: JSON.stringify({ gateway: { sessionControl: { steeringEnabled: true } } }),
        });
      }
      const { key: sessionKey, sessionId } = await fixture.sender.request<{
        key: string;
        sessionId: string;
      }>("sessions.create", { agentId: "main", visibility: "shared" }, { signal });
      const scope = { agentId: "main", sessionKey };
      const lowerRole = () =>
        fixture.sender.request(
          "users.setRole",
          { profileId: fixture.carol.id, role: row.role },
          { signal },
        );
      await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
      try {
        await until(() => replies.held("hold-predecessor"), "predecessor streaming");
        if (row.noFallback) {
          const { target } = await fixture.invited.request<{ target: { runId: string } }>(
            "sessions.steerTarget",
            scope,
            { signal },
          );
          void fixture.invited
            .request(
              "sessions.steerActive",
              {
                ...scope,
                sessionId,
                runId: target.runId,
                message: "Reply to hold-queued",
                idempotencyKey: "hold-queued",
              },
              { signal },
            )
            .catch(() => undefined);
          await until(
            () => getRpcSource("hold-queued")?.input.injection?.accepted === true,
            "message handed to the running turn",
          );
        } else {
          await steersIntoRunningTurn(fixture, signal, "invited", sessionKey, "hold-queued", {
            queueMode: "steer",
          });
        }
        const sentBefore = turnRequests(fixture).length;
        if (row.event === "Stop") {
          await fixture.invited.request(
            "chat.abort",
            { ...scope, runId: "hold-queued" },
            { signal },
          );
        } else if (row.event === "reply ends") {
          const lowered = lowerRole();
          replies.release("hold-predecessor");
          await lowered;
        } else {
          if (row.event === "reply ended") {
            replies.release("hold-predecessor");
            await until(() => replies.held("hold-queued"), "message taken after the reply");
          }
          await lowerRole();
        }
        if (row.ended) {
          await vi.waitFor(async () => {
            const { pendingInputs } = await fixture.sender.request<{
              pendingInputs?: { items: unknown[] };
            }>("chat.history", { ...scope, limit: 50 }, { signal });
            expect(pendingInputs?.items).toMatchObject([
              { runId: "hold-queued", state: "cancelled", endCause: row.ended },
            ]);
          });
        }
        if (row.event === "restart") {
          await fixture.restart();
          await until(() => replies.held("hold-predecessor"), "running turn resumed");
        }
        replies.release("hold-predecessor");
        if (row.runs) {
          await until(() => replies.held("hold-queued"), "message running");
          replies.release("hold-queued");
        }
        await until(() => getRpcSource("hold-queued") === undefined, "message settled");
        await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
        await until(() => replies.held("hold-next"), "next message running");
        replies.release("hold-next");
        const sent = turnRequests(fixture).slice(sentBefore);
        const last = sent.map((body) => [...body.matchAll(/Reply to (hold-[a-z-]+)/g)].at(-1)?.[1]);
        expect(last.filter((id) => id === "hold-queued")).toHaveLength(row.runs);
        if (row.runs === 0) {
          expect(sent.join("\n")).not.toContain("hold-queued");
        }
      } finally {
        for (const id of ["hold-predecessor", "hold-queued", "hold-next"]) {
          replies.release(id);
        }
      }
    },
    { maxInvitedAccess: "send", carolRole: "administrator" },
  );
});

it.for<{
  access: string;
  roles: Array<"creator" | "guest">;
  replyEnded?: true;
  failedReads?: number;
  failed?: string;
  runs: string[];
}>([
  { access: "may write", roles: ["creator"], runs: ["hold-first", "hold-second"] },
  { access: "access lost", roles: ["guest"], runs: [] },
  {
    access: "may write, reply ended",
    roles: ["creator"],
    replyEnded: true,
    runs: ["hold-first", "hold-second"],
  },
  {
    access: "may write, reply ended, one failed read",
    roles: ["creator"],
    replyEnded: true,
    failedReads: 1,
    failed: "hold-first",
    runs: ["hold-second"],
  },
  { access: "access lost, reply ended", roles: ["guest"], replyEnded: true, runs: [] },
  {
    access: "access lost and given back, reply ended",
    roles: ["guest", "creator"],
    replyEnded: true,
    runs: ["hold-first", "hold-second"],
  },
])("withdraws direct steers in preparation: $access", async (row, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const { key: sessionKey } = await fixture.sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", visibility: "shared" },
        { signal },
      );
      const proceed = createDeferred();
      const handedOver: string[] = [];
      const outcomes: unknown[] = [];
      using spies = new DisposableStack();
      const begin = messageInjection.beginReplyMessageInjectionTarget;
      spies
        .use(vi.spyOn(messageInjection, "beginReplyMessageInjectionTarget"))
        .mockImplementation(async (target, text, options) => {
          handedOver.push(text);
          await proceed.promise;
          const attempt = await begin(target, text, { ...options, abortSignal: undefined });
          void attempt.outcome.then((outcome) => outcomes.push(outcome));
          return attempt;
        });
      await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
      const sending: Promise<unknown>[] = [];
      try {
        await until(() => replies.held("hold-predecessor"), "predecessor streaming");
        for (const id of ["hold-first", "hold-second"]) {
          sending.push(
            fixture.invited.request(
              "chat.send",
              {
                agentId: "main",
                sessionKey,
                message: `Reply to ${id}`,
                idempotencyKey: id,
                queueMode: "steer",
              },
              { signal },
            ),
          );
          await until(
            () => getRpcSource(id)?.input.injection !== undefined,
            "direct steer in preparation",
          );
        }
        await until(() => handedOver.length === 1, "first steer being prepared");
        if (row.replyEnded) {
          replies.release("hold-predecessor");
          await until(() => !getRpcSource("hold-predecessor"), "running reply over");
        }
        const sentBefore = turnRequests(fixture).length;
        for (const role of row.roles) {
          await fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role },
            { signal },
          );
        }
        failingReads.left = row.failedReads ?? 0;
        proceed.resolve();
        await vi.waitFor(() =>
          expect(outcomes).toMatchObject([{ status: "rejected", reason: "injection_unavailable" }]),
        );
        await Promise.allSettled(sending);
        expect(handedOver).toHaveLength(1);
        replies.release("hold-predecessor");
        const { failed } = row;
        if (failed) {
          await until(
            () => chatEvents(fixture, failed, "sender").some((event) => event.state === "error"),
            "failed start shown in the chat",
          );
        }
        for (const id of row.runs) {
          await until(() => replies.held(id), `${id} running`);
          replies.release(id);
        }
        await until(
          () => !getRpcSource("hold-first") && !getRpcSource("hold-second"),
          "messages settled",
        );
        await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
        await until(() => replies.held("hold-next"), "next message running");
        replies.release("hold-next");
        const sent = turnRequests(fixture).slice(sentBefore);
        const last = sent.map((body) => [...body.matchAll(/Reply to (hold-[a-z-]+)/g)].at(-1)?.[1]);
        expect(last).toEqual([...row.runs, "hold-next"]);
        if (row.runs.length === 0) {
          expect(sent.join("\n")).not.toMatch(/hold-(first|second)/);
        }
      } finally {
        failingReads.left = 0;
        proceed.resolve();
        for (const id of ["hold-predecessor", "hold-first", "hold-second", "hold-next"]) {
          replies.release(id);
        }
      }
    },
    { maxInvitedAccess: "send", carolRole: "administrator" },
  );
});

it("runs steered messages in their old order with their files when the person may still write after a Stop", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const { key: sessionKey } = await fixture.sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main", visibility: "shared" },
        { signal },
      );
      await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
      const later = ["hold-carol-one", "hold-carol-two", "hold-alice-waiting", "hold-carol-later"];
      try {
        await until(() => replies.held("hold-predecessor"), "predecessor streaming");
        await steersIntoRunningTurn(fixture, signal, "invited", sessionKey, "hold-carol-one", {
          attachments: [
            {
              type: "image",
              mimeType: "image/png",
              fileName: "dot.png",
              content: ONE_PIXEL_PNG,
            },
          ],
        });
        await steersIntoRunningTurn(fixture, signal, "sender", sessionKey, "hold-alice-steered");
        await steersIntoRunningTurn(fixture, signal, "invited", sessionKey, "hold-carol-two");
        await fixture.sender.request(
          "chat.send",
          {
            agentId: "main",
            sessionKey,
            message: "Reply to hold-alice-waiting",
            idempotencyKey: "hold-alice-waiting",
            queueMode: "followup",
          },
          { signal },
        );
        await fixture.sender.request(
          "users.setRole",
          { profileId: fixture.carol.id, role: "creator" },
          { signal },
        );
        await vi.waitFor(
          async () =>
            await fixture.invited.request(
              "chat.send",
              {
                agentId: "main",
                sessionKey,
                message: "Reply to hold-carol-later",
                idempotencyKey: "hold-carol-later",
                queueMode: "followup",
              },
              { signal },
            ),
          { timeout: 10_000 },
        );
        replies.release("hold-predecessor");
        await until(() => replies.held("hold-alice-steered"), "Alice's message in the same turn");
        const sameTurn = turnRequests(fixture).at(-1)!;
        expect(sameTurn).not.toContain("hold-carol");
        replies.release("hold-alice-steered");
        const ran: string[] = [];
        for (const id of later) {
          await until(() => replies.held(id), `${id} running`);
          ran.push(id);
          if (id === "hold-carol-one") {
            expect(turnRequests(fixture).at(-1)).toContain(
              `"image_url":"data:image/png;base64,${ONE_PIXEL_PNG}"`,
            );
          }
          expect(later.filter((other) => replies.held(other))).toEqual([id]);
          replies.release(id);
        }
        expect(ran).toEqual(later);
        await until(
          () => later.every((id) => getRpcSource(id) === undefined),
          "every message settled",
        );
        for (const id of later) {
          expect(
            turnRequests(fixture).filter(
              (body) => [...body.matchAll(/Reply to (hold-[a-z-]+)/g)].at(-1)?.[1] === id,
            ),
            id,
          ).toHaveLength(1);
        }
      } finally {
        for (const id of ["hold-predecessor", "hold-alice-steered", ...later]) {
          replies.release(id);
        }
      }
    },
    { maxInvitedAccess: "send", carolRole: "administrator", imageInput: true },
  );
});

it.for([
  { restartedBy: "Stop", order: ["hold-behind"] },
  { restartedBy: "the next message", order: ["hold-queued", "hold-behind", "hold-next"] },
])(
  "stops retrying a queued message whose access check keeps failing until $restartedBy",
  async (row, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const replies = holdReplies(fixture);
        const { key: sessionKey, sessionId } = await fixture.sender.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main", visibility: "shared" }, { signal });
        const queue = (person: "invited" | "sender", runId: string) =>
          fixture[person].request(
            "chat.send",
            {
              agentId: "main",
              sessionKey,
              message: `Reply to ${runId}`,
              idempotencyKey: runId,
              queueMode: "followup",
            },
            { signal },
          );
        await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
        try {
          await until(() => replies.held("hold-predecessor"), "predecessor streaming");
          await queue("invited", "hold-queued");
          await until(() => getRpcSource("hold-queued")?.input.custody.enqueued === true, "queued");
          await queue("sender", "hold-behind");
          const { custody } = getRpcSource("hold-queued")!.input;
          failingReads.left = 1_000;
          replies.release("hold-predecessor");
          await vi.waitFor(
            () => expect(custody.failure).toBeInstanceOf(GatewayOperatorAccessUnavailableError),
            { timeout: 30_000 },
          );
          expect(failingReads.left).toBe(1_000 - 11);
          expect(getRpcSource("hold-queued")?.input.custody).toBe(custody);
          expect(replies.held("hold-queued")).toBe(false);
          expect(replies.held("hold-behind")).toBe(false);
          failingReads.left = 0;
          const waiting = async () => {
            const { pendingInputs } = await fixture.invited.request<{
              pendingInputs?: Awaited<ReturnType<typeof listSessionPendingInputs>>;
            }>("chat.history", { agentId: "main", sessionKey }, { signal });
            const stored = await listSessionPendingInputs({
              agentId: "main",
              sessionKey,
              sessionId,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            });
            return [pendingInputs, stored].map((page) =>
              page?.items.some(
                (item) =>
                  item.state === "queued" && JSON.stringify(item).includes("Reply to hold-queued"),
              ),
            );
          };
          expect(await waiting()).toEqual([true, true]);
          const requests = fixture.providerRequests.length;
          if (row.restartedBy === "Stop") {
            await fixture.invited.request(
              "chat.abort",
              { agentId: "main", sessionKey, runId: "hold-queued" },
              { signal },
            );
            await vi.waitFor(async () => expect(await waiting()).toEqual([false, false]));
          } else {
            await queue("sender", "hold-next");
          }
          for (const runId of row.order) {
            await until(() => replies.held(runId), `${runId} running`);
            expect(row.order.filter(replies.held)).toEqual([runId]);
            replies.release(runId);
          }
          await until(() => row.order.every((runId) => !getRpcSource(runId)), "queue empty");
          expect(
            fixture.providerRequests
              .slice(requests)
              .flatMap((body) => [...body.matchAll(/Reply to (hold-[a-z]+)/g)].at(-1)?.[1] ?? [])
              .filter((runId, index, all) => runId !== all[index - 1]),
          ).toEqual(row.order);
        } finally {
          failingReads.left = 0;
          replies.release("hold-predecessor");
          row.order.forEach((runId) => replies.release(runId));
        }
      },
      { carolRole: "creator" },
    );
  },
);

it("stops nothing on an equal access write or a role upgrade, the lowered session's run on an access downgrade, and every other session on a role downgrade", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const first = await sharedSession(fixture, signal, "First");
      const second = await sharedSession(fixture, signal, "Second");
      const third = await sharedSession(fixture, signal, "Third");
      const runs = ["hold-first", "hold-second", "hold-third"];
      await startHeld(fixture, signal, "invited", first, "hold-first");
      await startHeld(fixture, signal, "invited", second, "hold-second");
      await startHeld(fixture, signal, "invited", third, "hold-third");
      await until(() => runs.every(replies.held), "runs");

      await fixture.sender.request(
        "session.members.setAccess",
        { agentId: "main", sessionKey: first, identityId: fixture.carol.id, access: "send" },
        { signal },
      );
      expect(aborted(fixture, "hold-first")).toBeUndefined();

      await fixture.sender.request(
        "session.members.setAccess",
        { agentId: "main", sessionKey: first, identityId: fixture.carol.id, access: "read" },
        { signal },
      );
      expect(aborted(fixture, "hold-first")).toMatchObject({ stopReason: "access-reduced" });
      for (const runId of runs.slice(1)) {
        expect(aborted(fixture, runId)).toBeUndefined();
      }

      await fixture.sender.request(
        "users.setRole",
        { profileId: fixture.carol.id, role: "administrator" },
        { signal },
      );
      for (const runId of runs.slice(1)) {
        expect(aborted(fixture, runId)).toBeUndefined();
      }

      await fixture.sender.request(
        "users.setRole",
        { profileId: fixture.carol.id, role: "guest" },
        { signal },
      );
      for (const runId of runs.slice(1)) {
        expect(aborted(fixture, runId)).toMatchObject({ stopReason: "access-reduced" });
      }
    },
    { maxInvitedAccess: "send" },
  );
});

it("stops a worker, a woken turn and an automation running with a lowered person's rights, and nobody else's", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const reply = fixture.providerReplies.reply!;
      fixture.providerReplies.reply = (body, response) => {
        const start = /Start (hold-[a-z-]+) in ([a-z0-9:-]+)/.exec(body);
        const automation = /Reply to hold-([a-z]+)-automation/.exec(body);
        if (automation && !body.includes("function_call_output")) {
          writeToolCall(response, "exec", {
            command: `echo ${automation[1]}; sleep 300`,
            background: true,
          });
        } else if (!start || body.includes("Generate a concise session title")) {
          reply(body, response);
        } else if (body.includes("function_call_output")) {
          writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
        } else {
          writeToolCall(response, "sessions_send", {
            sessionKey: start[2],
            message: `Reply to ${start[1]}`,
            timeoutSeconds: 0,
          });
        }
      };
      const automations = new Map<string, string>();
      let gatewayContext: GatewayRequestContext | undefined;
      try {
        for (const [who, name] of [
          ["invited", "carol"],
          ["sender", "alice"],
        ] as const) {
          const create = async () =>
            (
              await fixture[who].request<{ key: string }>(
                "sessions.create",
                { agentId: "main" },
                { signal },
              )
            ).key;
          await fixture[who].request(
            "chat.send",
            {
              agentId: "main",
              sessionKey: await create(),
              message: `Start hold-${name}-worker in ${await create()}`,
              idempotencyKey: `start-${name}`,
            },
            { signal },
          );
          await until(() => replies.held(`hold-${name}-worker`), `${name}'s worker`);
          const [source] = listRpcSourceEntries();
          assert.isDefined(source);
          const resolveGatewayContext = getGatewayContextResolver(source[1].input);
          gatewayContext = resolveGatewayContext?.();
          const sessionKey = await create();
          await withPluginRuntimeGatewayRequestScope(
            {
              resolveGatewayContext,
              isWebchatConnect: () => false,
            },
            async () => {
              enqueueSessionEventForHost(`Reply to hold-${name}-wake`, {
                agentId: "main",
                source: "plugin",
                sessionKey,
              });
            },
          );
          const { id } = await fixture[who].request<{ id: string }>(
            "cron.add",
            {
              name: `${name} automation`,
              agentId: "main",
              schedule: { kind: "every", everyMs: 86_400_000 },
              sessionTarget: "isolated",
              wakeMode: "now",
              delivery: { mode: "none" },
              payload: { kind: "agentTurn", message: `Reply to hold-${name}-automation` },
            },
            { signal },
          );
          automations.set(name, id);
          await fixture[who].request("cron.run", { id, mode: "force" }, { signal });
        }
        const held = (name: string) =>
          ["worker", "wake", "automation"].map((work) => replies.held(`hold-${name}-${work}`));
        const commandRunning = (name: string) =>
          listRunningSessions().some((session) => session.command.includes(`echo ${name}`));
        await until(() => [...held("carol"), ...held("alice")].every(Boolean), "running work");
        await startHeld(fixture, signal, "sender", "agent:main:main", "hold-main-chat");
        await until(() => replies.held("hold-main-chat"), "Alice's reply in the main chat");
        const { id: waitingId } = await fixture.invited.request<{ id: string }>(
          "cron.add",
          {
            name: "carol waiting",
            agentId: "main",
            schedule: { kind: "every", everyMs: 86_400_000 },
            sessionTarget: "main",
            wakeMode: "now",
            payload: { kind: "systemEvent", text: "Reply to hold-carol-waiting" },
          },
          { signal },
        );
        automations.set("waiting", waitingId);
        await fixture.invited.request("cron.run", { id: waitingId, mode: "force" }, { signal });
        await until(
          () => getFollowupQueueDepth("agent:main:main") === 1,
          "Carol's automation waiting for the main chat",
        );
        expect(["carol", "alice"].map(commandRunning)).toEqual([true, true]);

        await fixture.sender.request(
          "users.setRole",
          { profileId: fixture.carol.id, role: "creator" },
          { signal },
        );
        await until(() => !held("carol").some(Boolean), "Carol's work stopped");
        expect(held("alice")).toEqual([true, true, true]);
        await until(() => !commandRunning("carol"), "Carol's background command stopped");
        expect(commandRunning("alice")).toBe(true);
        const lastRun = async (name: string) =>
          (
            await fixture.sender.request<{ entries: { error?: string }[] }>(
              "cron.runs",
              { id: automations.get(name), limit: 1 },
              { signal },
            )
          ).entries[0];
        const expectStopReason = (name: string) =>
          vi.waitFor(
            async () =>
              expect((await lastRun(name))?.error).toContain(
                "the role of the person this automation runs as was lowered",
              ),
            { timeout: 10_000 },
          );
        await expectStopReason("carol");
        expect(await lastRun("alice")).toBeUndefined();
        expect(await lastRun("waiting")).toBeUndefined();

        replies.release("hold-main-chat");
        await until(() => replies.held("hold-carol-waiting"), "the waiting automation to run");
        await fixture.sender.request(
          "users.setRole",
          { profileId: fixture.carol.id, role: "guest" },
          { signal },
        );
        await expectStopReason("waiting");

        const { profile } = await fixture.sender.request<{ profile: { id: string } }>(
          "users.self",
          {},
          { signal },
        );
        await stopWorkStartedBy(gatewayContext!, {
          profileId: profile.id,
          stopReason: "access-removed",
        });
        expect(held("alice")).toEqual([false, false, true]);
        expect(commandRunning("alice")).toBe(true);
      } finally {
        replies.release("hold-main-chat");
        replies.release("hold-carol-waiting");
        for (const name of ["alice", "carol"]) {
          replies.release(`hold-${name}-automation`);
          replies.release(`hold-${name}-worker`);
          replies.release(`hold-${name}-wake`);
        }
        for (const session of listRunningSessions()) {
          getProcessSupervisor().cancel(session.id, "manual-cancel");
        }
      }
    },
    {
      cronEnabled: true,
      carolRole: "administrator",
      invitedScopes: ["operator.admin"],
      tools: {
        profile: "minimal",
        alsoAllow: ["sessions_send", "exec", "process"],
        exec: { host: "gateway", security: "full", ask: "off" },
        sessions: { visibility: "all" },
      },
    },
  );
});

it.skipIf(process.platform === "win32").for([
  { moment: "right after the command finished", queued: false },
  { moment: "while the result waits in a busy chat", queued: true },
])(
  "says that a waiting command result was held back when its requester loses access $moment",
  async ({ queued }, { signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const replies = holdReplies(fixture);
        const reply = fixture.providerReplies.reply!;
        const bodies: string[] = [];
        fixture.providerReplies.reply = (body, response) => {
          bodies.push(body);
          if (body.includes("Start the command") && !body.includes("function_call_output")) {
            writeToolCall(response, "exec", {
              command: "until [ -e access-lost ]; do sleep 0.05; done; echo OUTPUT_'OF'_CAROL",
              background: true,
            });
          } else {
            reply(body, response);
          }
        };
        const { key: sessionKey, sessionId } = await fixture.invited.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main" }, { signal });
        const { runId } = await fixture.invited.request<{ runId: string }>(
          "chat.send",
          { sessionKey, message: "Start the command.", idempotencyKey: "start-command" },
          { signal },
        );
        await vi.waitFor(
          async () =>
            expect(
              await fixture.invited.request("agent.wait", { runId, timeoutMs: 1_000 }),
            ).toMatchObject({ status: "ok" }),
          { timeout: 30_000 },
        );
        const [command] = listRunningSessions();
        assert.isDefined(command?.cwd);
        await startHeld(fixture, signal, "sender", sessionKey, "hold-busy-chat");
        await until(() => replies.held("hold-busy-chat"), "the chat to be busy");
        const release = path.join(command.cwd, "access-lost");
        const results = async () =>
          (
            await listSessionPendingInputs({
              agentId: "main",
              sessionKey,
              sessionId,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            })
          ).items.map(({ state, endCause }) => ({ state, endCause }));
        try {
          writeFileSync(release, "");
          if (queued) {
            await until(() => getFollowupQueueDepth(sessionKey) === 1, "the result to wait");
          } else {
            await vi.waitFor(
              async () =>
                expect(await results()).toEqual([{ state: "queued", endCause: undefined }]),
              { timeout: 10_000, interval: 10 },
            );
          }
          await fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role: "guest" },
            { signal },
          );
          await vi.waitFor(
            async () =>
              expect(await results()).toEqual([{ state: "cancelled", endCause: "revoked" }]),
            { timeout: 10_000 },
          );
        } finally {
          rmSync(release, { force: true });
          replies.release("hold-busy-chat");
        }
        await expect(
          fixture.sender.request("agent.wait", { runId: "hold-busy-chat" }, { signal }),
        ).resolves.toMatchObject({ status: "ok" });
        const history = JSON.stringify(
          await fixture.sender.request("chat.history", { sessionKey }, { signal }),
        );
        expect(history).toContain('"sourceTool":"exec"');
        expect(history).not.toContain("OUTPUT_OF_CAROL");
        expect(bodies.join("\n")).not.toContain("OUTPUT_OF_CAROL");
      },
      {
        carolRole: "administrator",
        invitedScopes: ["operator.admin"],
        tools: {
          profile: "minimal",
          alsoAllow: ["exec", "process"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      },
    );
  },
);

it.skipIf(process.platform === "win32").for([
  {
    name: "stops the turn reading a result when its requester loses access",
    reset: false,
    lost: true,
  },
  { name: "stops that turn after an automatic reset too", reset: true, lost: true },
  { name: "lets that turn finish while its requester keeps access", reset: true, lost: false },
])("$name", { timeout: 120_000 }, async ({ reset, lost }, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const reply = fixture.providerReplies.reply!;
      fixture.providerReplies.reply = (body, response) => {
        if (body.includes("Start the command") && !body.includes("function_call_output")) {
          writeToolCall(response, "exec", {
            command: "until [ -e finish ]; do sleep 0.05; done; echo Reply to hold-'result'",
            background: true,
          });
        } else {
          reply(body, response);
        }
      };
      const { key: sessionKey } = await fixture.invited.request<{ key: string }>(
        "sessions.create",
        { agentId: "main" },
        { signal },
      );
      const ask = async (who: "sender" | "invited", message: string) => {
        const { runId } = await fixture[who].request<{ runId: string }>(
          "chat.send",
          { sessionKey, message, idempotencyKey: message },
          { signal },
        );
        await vi.waitFor(
          async () =>
            expect(
              await fixture[who].request("agent.wait", { runId, timeoutMs: 1_000 }),
            ).toMatchObject({ status: "ok" }),
          { timeout: 30_000 },
        );
      };
      const history = async () =>
        JSON.stringify(await fixture.sender.request("chat.history", { sessionKey }, { signal }));
      await ask("invited", "Start the command.");
      const [command] = listRunningSessions();
      assert.isDefined(command?.cwd);
      const finish = path.join(command.cwd, "finish");
      try {
        if (reset) {
          const { storePath, entry } = await loadSessionEntryAsync(sessionKey);
          const past = Date.now() - 48 * 60 * 60_000;
          await patchSessionEntryCore(
            { agentId: "main", sessionKey, storePath },
            () => ({ sessionStartedAt: past, lastInteractionAt: past }),
            { skipMaintenance: true },
          );
          await ask("sender", "Good morning.");
          expect((await loadSessionEntryAsync(sessionKey)).entry?.lifecycleRevision).not.toBe(
            entry?.lifecycleRevision,
          );
        }
        writeFileSync(finish, "");
        await vi.waitFor(() => expect(replies.held("hold-result")).toBe(true), {
          timeout: 30_000,
        });
        if (lost) {
          await fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role: "guest" },
            { signal },
          );
          await until(() => !replies.held("hold-result"), "the turn to be stopped");
        } else {
          replies.release("hold-result");
          await vi.waitFor(async () => expect(await history()).toContain("partial hold-result"), {
            timeout: 10_000,
          });
        }
      } finally {
        rmSync(finish, { force: true });
        replies.release("hold-result");
      }
    },
    {
      carolRole: "administrator",
      invitedScopes: ["operator.admin"],
      session: { reset: { mode: "idle", idleMinutes: 60 } },
      tools: {
        profile: "minimal",
        alsoAllow: ["exec", "process"],
        exec: { host: "gateway", security: "full", ask: "off" },
      },
    },
  );
});

it.skipIf(process.platform === "win32")(
  "withholds only the result of the person who lost access before an automatic reset was checked",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const bodies: string[] = [];
        fixture.providerReplies.reply = (body, response) => {
          bodies.push(body);
          const { input } = JSON.parse(body) as { input: unknown[] };
          const who = /Start the command of ([A-Z]+)/.exec(JSON.stringify(input.at(-1)))?.[1];
          if (who && !body.includes("Generate a concise session title")) {
            writeToolCall(response, "exec", {
              command: `until [ -e finish ]; do sleep 0.05; done; echo OUTPUT_'OF'_${who}`,
              background: true,
            });
          } else {
            writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
          }
        };
        const { key: sessionKey } = await fixture.sender.request<{ key: string }>(
          "sessions.create",
          { agentId: "main" },
          { signal },
        );
        const ask = async (who: "sender" | "invited", message: string) => {
          const { runId } = await fixture[who].request<{ runId: string }>(
            "chat.send",
            { sessionKey, message, idempotencyKey: message },
            { signal },
          );
          await vi.waitFor(
            async () =>
              expect(
                await fixture[who].request("agent.wait", { runId, timeoutMs: 1_000 }),
              ).toMatchObject({ status: "ok" }),
            { timeout: 30_000 },
          );
        };
        await ask("invited", "Start the command of CAROL.");
        await ask("sender", "Start the command of ALICE.");
        const commands = listRunningSessions();
        expect(commands).toHaveLength(2);
        const [command] = commands;
        assert.isDefined(command?.cwd);
        const finish = path.join(command.cwd, "finish");
        const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
        const past = Date.now() - 48 * 60 * 60_000;
        await patchSessionEntryCore(
          { agentId: "main", sessionKey, storePath },
          () => ({ sessionStartedAt: past, lastInteractionAt: past }),
          { skipMaintenance: true },
        );
        await ask("sender", "Good morning.");
        const { entry } = await loadSessionEntryAsync(sessionKey);
        assert.isDefined(entry);
        const results = async () =>
          (
            await listSessionPendingInputs({
              agentId: "main",
              sessionKey,
              sessionId: entry.sessionId,
              storePath,
            })
          ).items.map(({ state, endCause }) => ({ state, endCause }));
        try {
          writeFileSync(finish, "");
          await vi.waitFor(async () => expect(await results()).toHaveLength(2), {
            timeout: 10_000,
            interval: 10,
          });
          await fixture.sender.request(
            "users.setRole",
            { profileId: fixture.carol.id, role: "guest" },
            { signal },
          );
          await vi.waitFor(() => expect(bodies.join("\n")).toContain("OUTPUT_OF_ALICE"), {
            timeout: 30_000,
          });
          await vi.waitFor(
            async () =>
              expect(await results()).toEqual([{ state: "cancelled", endCause: "revoked" }]),
            { timeout: 10_000 },
          );
          await ask("sender", "What happened?");
          expect(bodies.join("\n")).not.toContain("OUTPUT_OF_CAROL");
        } finally {
          rmSync(finish, { force: true });
        }
      },
      {
        carolRole: "administrator",
        invitedScopes: ["operator.admin"],
        session: { reset: { mode: "idle", idleMinutes: 60 } },
        tools: {
          profile: "minimal",
          alsoAllow: ["exec", "process"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      },
    );
  },
);

const assistantTexts = (events: unknown[]) =>
  events.flatMap((event) => {
    const message = (event as { message?: { role?: string; content?: unknown } }).message;
    return message?.role === "assistant" ? [JSON.stringify(message.content)] : [];
  });

it("keeps a streamed partial when a Stop route cancels the run directly, as a parent cascade does", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const sessionKey = await sharedSession(fixture, signal, "Cancelled directly");
      holdReplies(fixture);
      await startHeld(fixture, signal, "sender", sessionKey, "hold-direct");
      await vi.waitFor(
        () =>
          expect(chatEvents(fixture, "hold-direct")).toContainEqual(
            expect.objectContaining({
              state: "delta",
              message: expect.objectContaining({
                content: [{ type: "text", text: "partial hold-direct" }],
              }),
            }),
          ),
        { timeout: 10_000 },
      );

      const source = getRpcSource("hold-direct");
      assert.isDefined(source);
      expect(requestRpcSourceCancellation(source, createAgentRunDirectAbortError("rpc"))).toBe(
        true,
      );

      await vi.waitFor(
        async () =>
          expect(
            (await historyText(fixture, signal, sessionKey)).split("partial hold-direct").length,
          ).toBe(2),
        { timeout: 10_000 },
      );
      await until(() => getRpcSource("hold-direct") === undefined, "stopped run retired");
      expect(
        (await historyText(fixture, signal, sessionKey)).split("partial hold-direct").length,
      ).toBe(2);
    },
    { maxInvitedAccess: "send" },
  );
});

it("resets during a streaming reply and keeps the partial in the conversation it belonged to", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Reset while streaming");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-reset");
      await until(() => replies.held("hold-reset"), "streaming run");

      await expect(
        fixture.sender.request("sessions.reset", { agentId: "main", key: sessionKey }, { signal }),
      ).resolves.toMatchObject({ ok: true });

      const { storePath, entry } = await loadSessionEntryAsync(sessionKey);
      assert.isDefined(entry);
      const events = await loadTranscriptEvents({
        agentId: "main",
        sessionKey,
        sessionId: entry.sessionId,
        storePath,
      });
      const boundary = events.findIndex((event) => (event as { type?: string }).type === "reset");
      expect(boundary).toBeGreaterThan(-1);
      expect(assistantTexts(events.slice(0, boundary)).join("")).toContain("partial hold-reset");
      expect(assistantTexts(events.slice(boundary)).join("")).not.toContain("partial hold-reset");
      expect(
        chatEvents(fixture, "hold-reset").some(
          (event) => event.stopReason === "aborted-partial-persistence-failed",
        ),
      ).toBe(false);
    },
    { maxInvitedAccess: "send" },
  );
});

it("keeps a streamed partial for a stopped agent RPC run", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Agent RPC Stop");
      await fixture.sender.request(
        "agent",
        {
          agentId: "main",
          sessionKey,
          message: "Reply to hold-agent",
          deliver: false,
          idempotencyKey: "hold-agent",
        },
        { signal },
      );
      await until(() => replies.held("hold-agent"), "streaming agent run");
      await fixture.sender.request(
        "sessions.abort",
        { agentId: "main", key: sessionKey, runId: "hold-agent" },
        { signal },
      );
      await vi.waitFor(
        async () =>
          expect(
            (await historyText(fixture, signal, sessionKey)).split("partial hold-agent").length,
          ).toBe(2),
        { timeout: 10_000 },
      );
      await until(() => getRpcSource("hold-agent") === undefined, "stopped run retired");
      expect(
        (await historyText(fixture, signal, sessionKey)).split("partial hold-agent").length,
      ).toBe(2);
    },
    { maxInvitedAccess: "send" },
  );
});

it("runs the next turn only after the stopped reply's partial is saved", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Next turn after Stop");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-first");
      await until(() => replies.held("hold-first"), "streaming run");
      const enteredGate = createEnteredGate();
      const save = transcriptPersistence.persistAbortedPartial;
      using _ = vi
        .spyOn(transcriptPersistence, "persistAbortedPartial")
        .mockImplementation(async (params) => {
          await enteredGate.hold();
          return await save(params);
        });
      try {
        await fixture.sender.request(
          "chat.abort",
          { agentId: "main", sessionKey, runId: "hold-first" },
          { signal },
        );
        await enteredGate.entered;
        await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
        await new Promise((resolve) => {
          setTimeout(resolve, 2_000);
        });
        expect(replies.held("hold-next")).toBe(false);
        enteredGate.release();
        await until(() => replies.held("hold-next"), "next turn streaming");
        const { storePath, entry } = await loadSessionEntryAsync(sessionKey);
        assert.isDefined(entry);
        const rows = (await loadTranscriptEvents({
          agentId: "main",
          sessionKey,
          sessionId: entry.sessionId,
          storePath,
        })) as Array<{ message?: { role?: string; content?: unknown } }>;
        const partial = rows.findIndex((row) => JSON.stringify(row).includes("partial hold-first"));
        const next = rows.findIndex(
          (row) =>
            row.message?.role === "user" &&
            JSON.stringify(row.message.content).includes("Reply to hold-next"),
        );
        expect(partial).toBeGreaterThan(-1);
        expect(next).toBeGreaterThan(partial);
      } finally {
        enteredGate.release();
        replies.release("hold-next");
      }
    },
    { maxInvitedAccess: "send" },
  );
});

it.skipIf(process.platform === "win32").for([
  { name: "arrives once", role: undefined },
  { name: "is held back at a lower role", role: "guest" },
  { name: "is held back at another writer role", role: "creator" },
])("a linked chat sender's result $name", { timeout: 120_000 }, async ({ role }, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const reply = fixture.providerReplies.reply!;
      const bodies: string[] = [];
      fixture.providerReplies.reply = (body, response) => {
        bodies.push(body);
        if (body.includes("Start the command") && !body.includes("function_call_output")) {
          writeToolCall(response, "exec", {
            command: "until [ -e finish ]; do sleep 0.05; done; echo OUTPUT_'OF'_CAROL",
            background: true,
          });
        } else {
          reply(body, response);
        }
      };
      const { key: sessionKey, sessionId } = await fixture.invited.request<{
        key: string;
        sessionId: string;
      }>("sessions.create", { agentId: "main" }, { signal });
      const { key: other } = await fixture.sender.request<{ key: string }>(
        "sessions.create",
        { agentId: "main" },
        { signal },
      );
      await startHeld(fixture, signal, "sender", other, "hold-other-chat");
      await vi.waitFor(() => expect(replies.held("hold-other-chat")).toBe(true), {
        timeout: 30_000,
      });
      const [source] = listRpcSourceEntries();
      assert.isDefined(source);
      const resolveGatewayContext = getGatewayContextResolver(source[1].input);
      const gateway = resolveGatewayContext?.();
      assert.isDefined(gateway);
      replies.release("hold-other-chat");

      const identity = { channelId: "discord", accountId: "default", senderId: "222" };
      await fixture.sender.request(
        "users.linkChannelIdentity",
        { profileId: fixture.carol.id, identity },
        { signal },
      );
      const host = createHostIngressFixture("discord");
      host.replaceGatewayContext(gateway);
      const message = ingressMessage("discord", sessionKey, "222", {
        messageId: `start-as-${role ?? "administrator"}`,
        message: { rawBody: "Start the command." },
      });
      const channelIngress = await host.ingress.resolveStable(
        ingressInput(message, { identity: { authentication: "verified" } }),
      );
      const ctx = host.buildContext({ ...message, channelIngress });
      await withPluginRuntimeGatewayRequestScope(
        { resolveGatewayContext, isWebchatConnect: () => false },
        () =>
          dispatchInboundMessageWithDispatcher({
            ctx,
            cfg: gateway.getRuntimeConfig(),
            dispatcherOptions: { deliver: async () => {} },
          }),
      );
      const [command] = listRunningSessions();
      assert.isDefined(command?.cwd);
      const results = async () =>
        (
          await listSessionPendingInputs({
            agentId: "main",
            sessionKey,
            sessionId,
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          })
        ).items.map(({ state, endCause }) => ({ state, endCause }));
      if (role) {
        await fixture.sender.request(
          "users.setRole",
          { profileId: fixture.carol.id, role },
          { signal },
        );
      }
      writeFileSync(path.join(command.cwd, "finish"), "");
      const seen = () => bodies.filter((body) => body.includes("OUTPUT_OF_CAROL")).length;
      if (!role) {
        await vi.waitFor(() => expect(seen()).toBe(1), { timeout: 20_000 });
      }
      await vi.waitFor(
        async () => {
          expect(listRunningSessions()).toEqual([]);
          expect((await results()).filter(({ state }) => state !== "cancelled")).toEqual([]);
        },
        { timeout: 20_000 },
      );
      await startHeld(fixture, signal, "sender", sessionKey, "hold-next-turn");
      await vi.waitFor(() => expect(replies.held("hold-next-turn")).toBe(true), {
        timeout: 20_000,
      });
      replies.release("hold-next-turn");
      await expect(
        fixture.sender.request("agent.wait", { runId: "hold-next-turn" }, { signal }),
      ).resolves.toMatchObject({ status: "ok" });
      if (role) {
        expect(bodies.join("\n")).not.toContain("OUTPUT_OF_CAROL");
      }
    },
    {
      carolRole: "administrator",
      invitedScopes: ["operator.admin"],
      tools: {
        profile: "minimal",
        alsoAllow: ["exec", "process"],
        exec: { host: "gateway", security: "full", ask: "off" },
      },
    },
  );
});

it.skipIf(process.platform === "win32").for([
  { name: "arrives once", edit: undefined, turns: ["primary"] },
  { name: "is held back once read-only", edit: "read-only", cause: "revoked" },
  { name: "runs with a model still allowed", edit: "model", turns: ["fallback"] },
  {
    name: "is held back after a late role edit",
    edit: "read-only",
    waits: true,
    cause: "policy-refused",
  },
  { name: "ends if the role changes on the way", edit: "binding", cause: "revoked" },
  { name: "stays out of a chat reset on the way", edit: "reset", cause: "reset" },
  { name: "keeps to a new invitation's tools", edit: "invited", turns: ["primary", "primary"] },
  {
    name: "keeps to an invitation added later",
    edit: "invited",
    waits: true,
    turns: ["primary", "primary"],
  },
  {
    name: "is held back once the chat is private",
    edit: "private",
    waits: true,
    cause: "policy-refused",
  },
  { name: "arrives once after waiting", waits: true, turns: ["primary"] },
  {
    name: "arrives once after a setting changed",
    edit: "setting",
    waits: true,
    turns: ["primary"],
  },
  { name: "arrives after two failed reads", failedReads: 2, waits: true, turns: ["primary"] },
])(
  "a command result of a signed-in person who went offline $name",
  { timeout: 120_000 },
  async ({ edit, waits, failedReads = 0, turns = [], cause }, { signal }) => {
    const fallbackModelId = "still-allowed";
    await withInvitedGuestGateway(
      signal,
      async (fixture) => {
        const requests: Array<{ model: string; body: string }> = [];
        const replies = holdReplies(fixture);
        const reply = fixture.providerReplies.reply!;
        fixture.providerReplies.reply = (body, response) => {
          const { input, model } = JSON.parse(body) as { input: unknown[]; model: string };
          requests.push({ model, body });
          if (
            JSON.stringify(input.at(-1)).includes("Start the command") &&
            !body.includes("Generate a concise session title")
          ) {
            writeToolCall(response, "exec", {
              command: "until [ -e finish ]; do sleep 0.05; done; echo OUTPUT_'OF'_CAROL",
              background: true,
            });
          } else if (
            (edit === "invited" || edit === "private") &&
            body.includes("OUTPUT_OF_CAROL") &&
            !body.includes("_RESULT") &&
            !body.includes("Generate a concise session title")
          ) {
            writeToolCall(response, "exec", { command: "echo RAN_'FOR'_RESULT" });
          } else {
            reply(body.includes("OUTPUT_OF_CAROL") ? "" : body, response);
          }
        };
        const creator = edit === "invited" || edit === "private" ? fixture.sender : fixture.invited;
        const { key: sessionKey, sessionId } = await creator.request<{
          key: string;
          sessionId: string;
        }>("sessions.create", { agentId: "main", visibility: "shared" }, { signal });
        const message = "Start the command.";
        const { runId } = await fixture.invited.request<{ runId: string }>(
          "chat.send",
          { sessionKey, message, idempotencyKey: message },
          { signal },
        );
        await vi.waitFor(
          async () =>
            expect(
              await fixture.invited.request("agent.wait", { runId, timeoutMs: 1_000 }),
            ).toMatchObject({ status: "ok" }),
          { timeout: 30_000 },
        );
        const [command] = listRunningSessions();
        assert.isDefined(command?.cwd);
        await disconnectGatewayClient(fixture.invited);

        const editRole = async (definition: object) => {
          const { hash } = await fixture.sender.request<{ hash: string }>("config.get", {});
          await fixture.sender.request("config.patch", {
            baseHash: hash,
            raw: JSON.stringify({ gateway: { roles: { definitions: { creator: definition } } } }),
            replacePaths: ["gateway.roles.definitions.creator.scopes"],
          });
        };
        using enqueued = vi.spyOn(sessionEventHandoff, "enqueueSessionEventForHost");
        const bind = sessionEventHandoff.captureSessionEventTargetForHost;
        using binding = vi.spyOn(sessionEventHandoff, "captureSessionEventTargetForHost");
        if (edit === "binding" || edit === "reset") {
          binding.mockImplementationOnce(async (...args) => {
            await (edit === "reset"
              ? fixture.sender.request(
                  "sessions.reset",
                  { agentId: "main", key: sessionKey },
                  { signal },
                )
              : fixture.sender.request(
                  "users.setRole",
                  { profileId: fixture.carol.id, role: "guest" },
                  { signal },
                ));
            return bind(...args);
          });
        }
        const applyEdit = async () => {
          if (edit === "model") {
            await editRole({
              modelPolicy: { allow: [`${fixture.model.providerId}/${fallbackModelId}`] },
            });
          } else if (edit === "setting") {
            const { hash } = await fixture.sender.request<{ hash: string }>("config.get", {});
            await fixture.sender.request("config.patch", {
              baseHash: hash,
              raw: JSON.stringify({ messages: { ackReaction: "eyes" } }),
            });
          } else if (edit === "private") {
            await fixture.sender.request("session.visibility.set", {
              agentId: "main",
              sessionKey,
              visibility: "draft",
            });
          } else if (edit === "read-only") {
            await editRole({ scopes: ["operator.read"] });
          } else if (edit === "invited") {
            await editRole({
              sessions: { others: "invited", maxInvitedAccess: "send", invitedTools: ["process"] },
            });
            await fixture.sender.request("session.members.add", {
              agentId: "main",
              sessionKey,
              identityId: fixture.carol.id,
              access: "send",
            });
          }
        };
        if (waits) {
          await startHeld(fixture, signal, "sender", sessionKey, "hold-chat");
          await vi.waitFor(() => expect(replies.held("hold-chat")).toBe(true), {
            timeout: 20_000,
          });
        } else {
          await applyEdit();
        }
        writeFileSync(path.join(command.cwd, "finish"), "");
        if (edit === "binding" || edit === "reset") {
          await vi.waitFor(() => expect(binding).toHaveBeenCalled(), { timeout: 20_000 });
        }
        if (waits) {
          await vi.waitFor(() => expect(getFollowupQueueDepth(sessionKey)).toBe(1), {
            timeout: 20_000,
          });
          await applyEdit();
          failingReads.left = failedReads;
          replies.release("hold-chat");
        }
        const results = async () =>
          (
            await listSessionPendingInputs({
              agentId: "main",
              sessionKey,
              sessionId,
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            })
          ).items.map(({ state, endCause }) => ({ state, endCause }));
        const ranExec = () => requests.some(({ body }) => body.includes("RAN_FOR_RESULT"));
        if (edit === "invited") {
          await denyExecUnlessRan(fixture, ranExec);
        }
        const resultTurns = () =>
          requests
            .filter(
              ({ body }) =>
                body.includes("OUTPUT_OF_CAROL") &&
                !body.includes("Generate a concise session title"),
            )
            .map(
              ({ model }) =>
                ({ [fallbackModelId]: "fallback", [fixture.model.modelId]: "primary" })[model] ??
                model,
            );
        await vi.waitFor(
          async () => {
            expect(listRunningSessions()).toEqual([]);
            expect(enqueued.mock.calls.length + (await results()).length).toBeGreaterThan(0);
            expect((await results()).filter(({ state }) => state !== "cancelled")).toEqual([]);
            await Promise.all(enqueued.mock.results.map(({ value }) => value.settled));
            expect(resultTurns()).toHaveLength(turns.length);
            expect(failingReads.left).toBe(0);
          },
          { timeout: 30_000 },
        );
        expect({
          turns: resultTurns(),
          ranExec: ranExec(),
          results: await results(),
        }).toEqual({
          turns,
          ranExec: false,
          results: cause ? [{ state: "cancelled", endCause: cause }] : [],
        });
      },
      {
        carolRole: "creator",
        fallbackModelId,
        invitedScopes: ["operator.read", "operator.write"],
        tools: {
          profile: "minimal",
          alsoAllow: ["exec", "process"],
          exec: { host: "gateway", security: "full", ask: "off" },
        },
      },
    );
  },
);
