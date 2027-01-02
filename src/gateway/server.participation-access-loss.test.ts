import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { setInternalSteeringPreparation } from "../../packages/agent-core/src/internal-hooks.js";
import { PendingMessageQueue } from "../../packages/agent-core/src/pending-message-queue.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import * as descendants from "../agents/subagents/cancel-descendants.js";
import * as agentExecution from "../auto-reply/reply/agent-runner-execution.js";
import * as withdrawal from "../config/sessions/session-pending-input-withdrawal.js";
import { waitForAbortSignal } from "../infra/abort-signal.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { getRpcSource, getRpcSourceStartedAt } from "../sessions/session-controller.rpc-sources.js";
import { hasReplyOperationExecutionStarted } from "../sessions/session-controller.state.js";
import { STOPPED_PARTIAL_MODEL_TAG } from "../shared/transcript-only-openclaw-assistant.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as abortMetadata from "./server-methods/chat-aborted-partial.js";
import * as ChatInject from "./server-methods/chat-inject.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import * as systemChanges from "./server-methods/system-changes.js";
import {
  chatEvents,
  holdReplies,
  startHeld,
  until,
  type Fixture,
  createSharedSession,
  setCarolRole,
  sharedSession,
  denyExecUnlessRan,
  aborted,
  historyText,
  runNextMessage,
  releaseQueuedReplies,
  steersIntoRunningTurn,
  turnRequests,
} from "./server.participation-access-loss.test-support.js";

const { failingReads, noticeGate } = await vi.hoisted(
  () => import("./server.participation-access-loss.mocks.js"),
);

function removeCarol(fixture: Fixture, signal: AbortSignal, sessionKey: string) {
  return fixture.sender.request(
    "session.members.remove",
    { agentId: "main", sessionKey, identityId: fixture.carol.id },
    { signal },
  );
}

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
        await removeCarol(fixture, signal, removedFrom);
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

const STOPPED_CAROL = "Stopped 1 run started by Carol: their access to this session changed.";

function retainProducer(runId: string) {
  const operation = findSessionControllerOperationByRunId(runId);
  assert.isDefined(operation);
  return operation.retainExecution();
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
      await removeCarol(fixture, signal, sessionKey);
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
        await expect(removeCarol(fixture, signal, sessionKey)).resolves.toMatchObject({ ok: true });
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
          await removeCarol(fixture, signal, sessionKey);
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
        ? (await createSharedSession(fixture, signal)).key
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
          await setCarolRole(fixture, signal, "invited");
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
          roleChange = setCarolRole(fixture, signal, "guest");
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

it.for([
  { moment: "while the turn is taking the message", taken: false },
  { moment: "right after the turn took the message", taken: true },
])("keeps a steered message in one place when access is lost $moment", async (row, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const { key: sessionKey } = await createSharedSession(fixture, signal);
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
      const lowerRole = () => setCarolRole(fixture, signal, "guest");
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
        await runNextMessage(fixture, signal, sessionKey, replies);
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
        releaseQueuedReplies(replies);
      }
    },
    { maxInvitedAccess: "send", carolRole: "creator" },
  );
});
