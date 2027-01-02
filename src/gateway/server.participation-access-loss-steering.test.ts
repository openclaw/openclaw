import { assert, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { listSessionPendingInputs } from "../config/sessions/session-pending-input-history.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import * as messageInjection from "../sessions/session-controller.message-injection.js";
import { getRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import {
  chatEvents,
  holdReplies,
  startHeld,
  until,
  type Fixture,
  createSharedSession,
  setCarolRole,
  runNextMessage,
  releaseQueuedReplies,
  steersIntoRunningTurn,
  turnRequests,
} from "./server.participation-access-loss.test-support.js";

const { failingReads } = await vi.hoisted(
  () => import("./server.participation-access-loss.mocks.js"),
);

const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function queueFollowup(
  fixture: Fixture,
  signal: AbortSignal,
  who: "sender" | "invited",
  sessionKey: string,
  id: string,
) {
  return fixture[who].request(
    "chat.send",
    {
      agentId: "main",
      sessionKey,
      message: `Reply to ${id}`,
      idempotencyKey: id,
      queueMode: "followup",
    },
    { signal },
  );
}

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
        const { key: sessionKey, sessionId } = await createSharedSession(fixture, signal);
        const lowerRole = () => setCarolRole(fixture, signal, row.restart ? "invited" : "guest");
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
            await queueFollowup(fixture, signal, "invited", sessionKey, "hold-queued");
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
          await runNextMessage(fixture, signal, sessionKey, replies);
          expect(turnRequests(fixture).join("\n")).not.toContain("Reply to hold-queued");
          if (!row.restart) {
            expect(input.custody.failure).toMatchObject({
              message: `Session "${sessionKey}" was not found.`,
            });
          }
        } finally {
          releaseQueuedReplies(replies);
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
        const { key: sessionKey } = await createSharedSession(fixture, signal);

        await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
        try {
          await until(() => replies.held("hold-predecessor"), "predecessor streaming");
          if (row.steered) {
            await steersIntoRunningTurn(fixture, signal, "invited", sessionKey, "hold-queued");
          } else {
            await queueFollowup(fixture, signal, "invited", sessionKey, "hold-queued");
            await until(
              () => getRpcSource("hold-queued")?.input.custody.enqueued === true,
              "message waiting",
            );
          }
          await setCarolRole(fixture, signal, "creator");
          const sentBefore = turnRequests(fixture).length;
          await fixture.restart();
          for (const id of ["hold-predecessor", "hold-queued"]) {
            await until(() => replies.held(id), `${id} running after the restart`);
            replies.release(id);
          }
          await runNextMessage(fixture, signal, sessionKey, replies);
          const last = turnRequests(fixture)
            .slice(sentBefore)
            .map((body) => [...body.matchAll(/Reply to (hold-[a-z-]+)/g)].at(-1)?.[1]);
          expect(last.filter((id) => id === "hold-queued")).toHaveLength(1);
        } finally {
          releaseQueuedReplies(replies);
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
  let inputSettled: Promise<unknown> | undefined;
  using spies = new DisposableStack();
  if (row.event === "Stop") {
    const startDispatch = chatDispatch.startChatDispatch;
    spies.use(vi.spyOn(chatDispatch, "startChatDispatch")).mockImplementation((params) => {
      const completion = startDispatch(params);
      if (params.session.clientRunId === "hold-queued") {
        inputSettled = completion.then(() =>
          params.userTurn.recorder.waitForPendingInputSettlement?.(),
        );
        void inputSettled.catch(() => {});
      }
      return completion;
    });
  }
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
      const { key: sessionKey, sessionId } = await createSharedSession(fixture, signal);
      const scope = { agentId: "main", sessionKey };
      const lowerRole = () => setCarolRole(fixture, signal, row.role);
      await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
      try {
        await until(() => replies.held("hold-predecessor"), "predecessor streaming");
        if (row.noFallback) {
          const { target } = await fixture.invited.request<{ target: { runId: string } }>(
            "sessions.steerTarget",
            scope,
            { signal },
          );
          inputSettled = fixture.invited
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
          assert.isDefined(inputSettled);
          await withinTest(inputSettled, signal);
          const { pendingInputs } = await fixture.sender.request<{
            pendingInputs?: { items: unknown[] };
          }>("chat.history", { ...scope, limit: 50 }, { signal });
          expect(pendingInputs?.items).toMatchObject([
            { runId: "hold-queued", state: "cancelled", endCause: row.ended },
          ]);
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
        await runNextMessage(fixture, signal, sessionKey, replies);
        const sent = turnRequests(fixture).slice(sentBefore);
        const last = sent.map((body) => [...body.matchAll(/Reply to (hold-[a-z-]+)/g)].at(-1)?.[1]);
        expect(last.filter((id) => id === "hold-queued")).toHaveLength(row.runs);
        if (row.runs === 0) {
          expect(sent.join("\n")).not.toContain("hold-queued");
        }
      } finally {
        releaseQueuedReplies(replies);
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
      const { key: sessionKey } = await createSharedSession(fixture, signal);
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
          await setCarolRole(fixture, signal, role);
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
        await runNextMessage(fixture, signal, sessionKey, replies);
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
      const { key: sessionKey } = await createSharedSession(fixture, signal);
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
        await queueFollowup(fixture, signal, "sender", sessionKey, "hold-alice-waiting");
        await setCarolRole(fixture, signal, "creator");
        await vi.waitFor(
          async () =>
            await queueFollowup(fixture, signal, "invited", sessionKey, "hold-carol-later"),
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
        const { key: sessionKey, sessionId } = await createSharedSession(fixture, signal);
        await startHeld(fixture, signal, "sender", sessionKey, "hold-predecessor");
        try {
          await until(() => replies.held("hold-predecessor"), "predecessor streaming");
          await queueFollowup(fixture, signal, "invited", sessionKey, "hold-queued");
          await until(() => getRpcSource("hold-queued")?.input.custody.enqueued === true, "queued");
          await queueFollowup(fixture, signal, "sender", sessionKey, "hold-behind");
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
            await queueFollowup(fixture, signal, "sender", sessionKey, "hold-next");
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
