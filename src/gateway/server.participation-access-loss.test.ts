import type { ServerResponse } from "node:http";
import { afterEach, assert, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { createAgentRunDirectAbortError } from "../agents/run-termination.js";
import * as descendants from "../agents/subagents/cancel-descendants.js";
import * as agentExecution from "../auto-reply/reply/agent-runner-execution.js";
import { loadTranscriptEvents } from "../config/sessions/session-accessor.js";
import * as withdrawal from "../config/sessions/session-pending-input-withdrawal.js";
import type * as TranscriptLease from "../config/sessions/transcript-lease.js";
import { waitForAbortSignal } from "../infra/abort-signal.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import {
  getRpcSource,
  getRpcSourceStartedAt,
  requestRpcSourceCancellation,
} from "../sessions/session-controller.rpc-sources.js";
import { hasReplyOperationExecutionStarted } from "../sessions/session-controller.state.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../shared/transcript-only-openclaw-assistant.js";
import type * as ChatAbortLifecycle from "./chat-abort-lifecycle-internal.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as abortMetadata from "./server-methods/chat-aborted-partial.js";
import * as ChatInject from "./server-methods/chat-inject.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import * as transcriptPersistence from "./server-methods/chat-transcript-persistence.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";

// Holds the background access-loss notice at one step so a test can order it around a reset:
// `wait` before the notice task starts, `inject` after it took its hold on the conversation.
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
      // One-shot: armed just before the access removal, so it holds that notice's step only.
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
vi.mock("./server-methods/chat-inject.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ChatInject>();
  return {
    ...actual,
    injectGatewayAssistantMessage: async (
      ...args: Parameters<typeof actual.injectGatewayAssistantMessage>
    ) =>
      // Only the host-authored notice is literal; other injects pass through unobserved.
      args[1].literal
        ? await settles(() => gated("inject", () => actual.injectGatewayAssistantMessage(...args)))
        : await actual.injectGatewayAssistantMessage(...args),
  };
});
// A notice that the conversation's reset retired ends at its lease instead of the inject. Only a
// rejected acquire ends it; a granted lease still has to reach the inject, which settles it there.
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

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type ChatEvent = { runId?: string; state?: string; stopReason?: string };

// The newest held prompt names the reply; history still carries the older ones.
const HELD = /Reply to (hold-[a-z-]+)/g;

/** Streams partial text for each `hold-<id>` prompt and keeps the reply open until released. */
function holdReplies(fixture: Fixture) {
  const open = new Map<string, () => void>();
  fixture.providerReplies.reply = (body, response: ServerResponse) => {
    const id = body.includes("Generate a concise session title")
      ? undefined
      : [...body.matchAll(HELD)].at(-1)?.[1];
    if (!id) {
      writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
      return;
    }
    const item = { type: "message", id: `msg-${id}`, role: "assistant" };
    response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
    for (const event of [
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      {
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: `partial ${id}`,
      },
    ]) {
      response.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    open.set(id, () => {
      const message = {
        ...item,
        status: "completed",
        content: [{ type: "output_text", text: `partial ${id}`, annotations: [] }],
      };
      for (const event of [
        { type: "response.output_item.done", output_index: 0, item: message },
        {
          type: "response.completed",
          response: {
            id: `response-${id}`,
            status: "completed",
            output: [message],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]) {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
      open.delete(id);
    });
  };
  return {
    release(id: string) {
      open.get(id)?.();
    },
    held: (id: string) => open.has(id),
  };
}

function chatEvents(
  fixture: Fixture,
  runId: string,
  client: "sender" | "invited" = "sender",
): ChatEvent[] {
  return fixture.events[client].flatMap((event) =>
    event.event === "chat" && (event.payload as ChatEvent)?.runId === runId
      ? [event.payload as ChatEvent]
      : [],
  );
}

// The Gateway reports these transitions as events; wait for the event, not a fixed delay.
const until = (predicate: () => boolean, what: string) =>
  vi.waitFor(() => expect(predicate(), what).toBe(true), { timeout: 10_000 });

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

async function startHeld(
  fixture: Fixture,
  signal: AbortSignal,
  who: "sender" | "invited",
  sessionKey: string,
  id: string,
) {
  await fixture[who].request(
    "chat.send",
    { agentId: "main", sessionKey, message: `Reply to ${id}`, idempotencyKey: id },
    { signal },
  );
}

const aborted = (fixture: Fixture, runId: string) =>
  chatEvents(fixture, runId).find((event) => event.state === "aborted");

it("stops only the removed person's runs in that session, keeps partial output and tells the session", async ({
  signal,
}) => {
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
      await until(
        () => ["hold-carol-removed", "hold-carol-kept", "hold-owner"].every(replies.held),
        "three streaming runs",
      );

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
    { maxInvitedAccess: "send" },
  );
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(noticeGate, { at: undefined, hold: undefined, reached: false, settled: false });
});

const STOPPED_CAROL = "Stopped 1 run started by Carol: their access to this session changed.";

/** Keeps the run's producer executing after Stop, which holds back its own partial-reply save. */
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

/** Provider input items of a raw request body, with each item's text. */
function providerInput(body: string) {
  const { input } = JSON.parse(body) as { input: Array<{ role?: string; content?: unknown }> };
  return input.map((item) => ({ role: item.role, text: JSON.stringify(item.content ?? "") }));
}

/** Sends `message` and returns the raw provider request that carries it. */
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
      // Responses sends one assistant item per text block: the partial is sent once, its tag
      // follows it, and both sit between the question and the new message.
      expect(input.filter((item) => item.text.includes("partial hold-stopped"))).toHaveLength(1);
      expect(input[partial + 1]).toEqual({
        role: "assistant",
        text: expect.stringContaining(STOPPED_PARTIAL_MODEL_TAG),
      });
      expect(at("user", "Reply to hold-stopped")).toBeLessThan(partial);
      expect(partial + 1).toBeLessThan(at("user", "please continue"));
      // The chat shows the reply as streamed; only the model sees the tag.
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

        // No injectable clock reaches the Stop acknowledgment bound
        // (SESSION_CONTROLLER_DRAIN_TIMEOUT_MS, 15 s); fake setTimeout jumps to it.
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

        // The retained producer sends the notice to its background task; the gate holds it there.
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

        // Reset keeps the transcript id; the notice describes the conversation it retired.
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

      // Delete stops the reply; the stopped run then saves its partial and usage. That
      // save must not make delete refuse its own session as "changed before deletion".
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
            const entered = createDeferred();
            const refuse = createDeferred();
            using _ = vi
              .spyOn(withdrawal, "discardSessionPendingInput")
              .mockImplementationOnce(async () => {
                entered.resolve();
                await refuse.promise;
                return false;
              });
            const removal = fixture.invited.request(
              "chat.abort",
              { agentId: "main", sessionKey, runId, discardPendingInput: true },
              { signal },
            );
            try {
              await withinTest(
                awaitGateBeforeSettlement(entered.promise, removal, "withdrawal was not attempted"),
                signal,
              );
              expect(source.input.withdrawalHolds).toBe(1);
              await downgrade();
            } finally {
              refuse.resolve();
              await expect(removal).resolves.toMatchObject({ aborted: false, runIds: [] });
            }
            expect(source.input.withdrawalHolds).toBe(0);
          } else if (order === "after a reset without a notice pin") {
            using failedSnapshot = vi.spyOn(abortMetadata, "prepareChatAbortSessionSnapshot");
            failedSnapshot.mockResolvedValueOnce({
              ok: false,
              error: new Error("unavailable notice snapshot"),
            });
            const entered = createDeferred();
            const resume = createDeferred();
            const inject = ChatInject.injectGatewayAssistantMessage;
            using delayedNotice = vi.spyOn(ChatInject, "injectGatewayAssistantMessage");
            delayedNotice.mockImplementationOnce(async (...args) => {
              entered.resolve();
              await resume.promise;
              return await inject(...args);
            });
            const change = downgrade();
            try {
              // A preparing send has no producer save: the writer either finishes without a
              // notice or has reached the inject. Reset before permitting an attempted inject.
              await withinTest(Promise.race([change, entered.promise]), signal);
              release.resolve();
              await handoff;
              await fixture.sender.request(
                "sessions.reset",
                { agentId: "main", key: sessionKey },
                { signal },
              );
            } finally {
              resume.resolve();
              await change;
            }
            expect(await historyText(fixture, signal, sessionKey)).not.toContain(STOPPED_CAROL);
          } else if (order === "after claiming but before starting execution") {
            const claimed = createDeferred();
            const start = createDeferred();
            const execute = agentExecution.executeAgentTurn;
            using delayedStart = vi.spyOn(agentExecution, "executeAgentTurn");
            delayedStart.mockImplementationOnce(async (params) => {
              // Dispatch has admitted and claimed the turn; its agent has not started.
              claimed.resolve();
              await start.promise;
              return await execute(params);
            });
            release.resolve();
            try {
              await withinTest(
                awaitGateBeforeSettlement(claimed.promise, handoff, "send never claimed its turn"),
                signal,
              );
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
                start.resolve();
                await withinTest(waitForAbortSignal(source.input.abortSignal, handoff), signal);
              } finally {
                proceed.resolve();
                await change;
              }
            } finally {
              start.resolve();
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
              // The writer publishes this only after committing. Do not wait for the RPC
              // response (or require the notice to read a snapshot at all).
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

it("refuses a queued message when access is downgraded before its turn", async ({ signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Queued downgrade");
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
            queueMode: "followup",
          },
          { signal },
        );
        // An ACK alone does not prove queuing; observe the admitted input before the write.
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
        const queuedSource = getRpcSource("hold-queued");
        assert.isDefined(queuedSource);
        const queuedCustody = queuedSource.input.custody;
        await fixture.sender.request(
          "session.members.setAccess",
          { agentId: "main", sessionKey, identityId: fixture.carol.id, access: "read" },
          { signal },
        );
        replies.release("hold-predecessor");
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
        replies.release("hold-predecessor");
        replies.release("hold-queued");
      }
    },
    { maxInvitedAccess: "send" },
  );
});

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
      // A streaming run passed admission, which recorded Carol as its requester. Accepted edge
      // (chat-abort-stop-work.ts): a run admitted in the same instant as a write is not recorded
      // yet and finishes; no test pins that window.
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
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Cancelled directly");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-direct");
      await until(() => replies.held("hold-direct"), "streaming run");

      // Child cascade and reset cancel the controller source directly, with no Stop-side capture.
      const source = getRpcSource("hold-direct");
      assert.isDefined(source);
      expect(requestRpcSourceCancellation(source, createAgentRunDirectAbortError())).toBe(true);

      await vi.waitFor(
        async () =>
          expect(
            (await historyText(fixture, signal, sessionKey)).split("partial hold-direct").length,
          ).toBe(2),
        { timeout: 10_000 },
      );
      // Count again once the run has retired, so a late duplicate would show.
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

      // The save is source work, so the reset rotated only after the partial landed.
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
      const entered = createDeferred();
      const release = createDeferred();
      const save = transcriptPersistence.persistAbortedPartial;
      using _ = vi
        .spyOn(transcriptPersistence, "persistAbortedPartial")
        .mockImplementation(async (params) => {
          entered.resolve();
          await release.promise;
          return await save(params);
        });
      try {
        await fixture.sender.request(
          "chat.abort",
          { agentId: "main", sessionKey, runId: "hold-first" },
          { signal },
        );
        await entered.promise;
        // Accepted while the save is held. An unordered successor reaches the model within this
        // window (it did in every probe run with the gate removed); an ordered one waits.
        await startHeld(fixture, signal, "sender", sessionKey, "hold-next");
        await new Promise((resolve) => {
          setTimeout(resolve, 2_000);
        });
        expect(replies.held("hold-next")).toBe(false);
        release.resolve();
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
        release.resolve();
        replies.release("hold-next");
      }
    },
    { maxInvitedAccess: "send" },
  );
});
