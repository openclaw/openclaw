import type { ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";
import type * as AbortedPartialPersistence from "./server-methods/chat-aborted-partial-persistence.js";

/**
 * Holds the partial reply that a stopped producer saves after it finishes. Unless stuck, the save
 * opens once the owner that a Stop awaits (`persistAbortedPartials`) is still waiting for it a full
 * event-loop turn later. A Stop that does not wait for the save returns while it is still held.
 */
const heldSave = vi.hoisted(() => ({ gate: Promise.resolve(), stuck: false, open: () => {} }));

function holdSave(stuck = false) {
  const { promise, resolve } = Promise.withResolvers<void>();
  Object.assign(heldSave, { gate: promise, stuck, open: resolve });
}

vi.mock("./server-methods/chat-aborted-partial-persistence.js", async (importOriginal) => {
  const original = await importOriginal<typeof AbortedPartialPersistence>();
  return {
    ...original,
    // Only the producer's handed-off save calls this export with producerSettled.
    persistAbortedPartial: async (params: Parameters<typeof original.persistAbortedPartial>[0]) => {
      if (params.producerSettled) {
        await heldSave.gate;
      }
      return await original.persistAbortedPartial(params);
    },
    persistAbortedPartials: (params: Parameters<typeof original.persistAbortedPartials>[0]) => {
      const saved = original.persistAbortedPartials(params);
      if (!heldSave.stuck && params.snapshots.some((s) => s.ok && s.settlement.deferred)) {
        const turn = Promise.withResolvers<boolean>();
        setImmediate(() => turn.resolve(true));
        const done = saved.then(
          () => false,
          () => false,
        );
        void Promise.race([done, turn.promise]).then((waiting) => waiting && heldSave.open());
      }
      return saved;
    },
  };
});

afterEach(() => {
  heldSave.open();
  heldSave.stuck = false;
  vi.useRealTimers();
});

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type ChatEvent = { runId?: string; state?: string; stopReason?: string };

const HELD = /hold-[a-z-]+/;

/** Streams partial text for each `hold-<id>` prompt and keeps the reply open until released. */
function holdReplies(fixture: Fixture) {
  const open = new Map<string, () => void>();
  fixture.providerReplies.reply = (body, response: ServerResponse) => {
    const id = body.includes("Generate a concise session title") ? undefined : HELD.exec(body)?.[0];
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

function chatEvents(fixture: Fixture, runId: string): ChatEvent[] {
  return fixture.events.sender.flatMap((event) =>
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

async function transcript(fixture: Fixture, signal: AbortSignal, sessionKey: string) {
  const history = await fixture.sender.request<{ messages: unknown[] }>(
    "chat.history",
    { agentId: "main", sessionKey, limit: 50 },
    { signal },
  );
  return JSON.stringify(history.messages);
}

const STOPPED_CAROL = "Stopped 1 run started by Carol: their access to this session changed.";

/** Waits for `text` in the session's history and returns that history. */
async function untilTranscript(
  fixture: Fixture,
  signal: AbortSignal,
  sessionKey: string,
  text: string,
) {
  let current = "";
  await vi.waitFor(
    async () => {
      current = await transcript(fixture, signal, sessionKey);
      expect(current).toContain(text);
    },
    { timeout: 10_000 },
  );
  return current;
}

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

      holdSave();
      await fixture.sender.request(
        "session.members.remove",
        { agentId: "main", sessionKey: removedFrom, identityId: fixture.carol.id },
        { signal },
      );
      // The owner's next message, sent as soon as the removal returns.
      await fixture.sender.request(
        "chat.send",
        {
          agentId: "main",
          sessionKey: removedFrom,
          message: "Next after the stop",
          idempotencyKey: "owner-next",
        },
        { signal },
      );

      expect(aborted(fixture, "hold-carol-removed")).toMatchObject({
        stopReason: "access-removed",
        message: { content: [{ type: "text", text: "partial hold-carol-removed" }] },
      });
      await fixture.sender.request("agent.wait", { runId: "owner-next" }, { signal });
      // The partial reply lands first, then the notice, then the next message.
      const removedTranscript = await untilTranscript(fixture, signal, removedFrom, STOPPED_CAROL);
      const order = ["partial hold-carol-removed", STOPPED_CAROL, "Next after the stop"].map(
        (text) => removedTranscript.indexOf(text),
      );
      expect(order[0]).toBeGreaterThanOrEqual(0);
      expect(order).toEqual(order.toSorted((a, b) => a - b));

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

it("returns an exact Stop only after the stopped run's partial reply is saved", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Exact stop");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-exact");
      await until(() => replies.held("hold-exact"), "streaming run");

      holdSave();
      await fixture.sender.request(
        "chat.abort",
        { agentId: "main", sessionKey, runId: "hold-exact" },
        { signal },
      );
      expect(await transcript(fixture, signal, sessionKey)).toContain("partial hold-exact");
    },
    { maxInvitedAccess: "send" },
  );
});

it("replies to an exact Stop at the Stop bound when the stopped run's save is stuck", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Exact stuck");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-exact-stuck");
      await until(() => replies.held("hold-exact-stuck"), "streaming run");

      holdSave(true);
      // No injectable clock reaches this bound; fake setTimeout jumps to it.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      const stop = fixture.sender.request(
        "chat.abort",
        { agentId: "main", sessionKey, runId: "hold-exact-stuck" },
        { signal },
      );
      void stop.catch(() => {});
      await until(() => aborted(fixture, "hold-exact-stuck") !== undefined, "stopped run");
      // The existing Stop acknowledgment bound (SESSION_CONTROLLER_DRAIN_TIMEOUT_MS).
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(stop).rejects.toThrow("cleanup is still pending");
    },
    { maxInvitedAccess: "send" },
  );
});

it("removes access at once when the stopped run's save is stuck, and posts the notice at the Stop bound", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Stuck save");
      await startHeld(fixture, signal, "invited", sessionKey, "hold-stuck");
      await until(() => replies.held("hold-stuck"), "streaming run");

      holdSave(true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      // The removal replies with its normal success while the save is held.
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
      expect(await transcript(fixture, signal, sessionKey)).not.toContain(STOPPED_CAROL);

      // The existing Stop acknowledgment bound (SESSION_CONTROLLER_DRAIN_TIMEOUT_MS).
      await vi.advanceTimersByTimeAsync(15_000);
      await untilTranscript(fixture, signal, sessionKey, STOPPED_CAROL);
      heldSave.open();
      await untilTranscript(fixture, signal, sessionKey, "partial hold-stuck");
    },
    { maxInvitedAccess: "send" },
  );
});

// sessions.delete is not covered: its delete mutation waits for the stopped producer to finish
// (runSessionMutation policy "wait"), independently of the partial save.
it("sessions.reset applies without waiting for a stuck save of the stopped run", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Lifecycle");
      await startHeld(fixture, signal, "sender", sessionKey, "hold-lifecycle");
      await until(() => replies.held("hold-lifecycle"), "streaming run");

      holdSave(true);
      await fixture.sender.request(
        "sessions.reset",
        { agentId: "main", key: sessionKey },
        { signal },
      );
      expect(aborted(fixture, "hold-lifecycle")).toBeDefined();
      expect(await transcript(fixture, signal, sessionKey)).not.toContain(
        "Reply to hold-lifecycle",
      );

      // The old run's late save stays out of the new session.
      heldSave.open();
      await fixture.sender.request("agent.wait", { runId: "hold-lifecycle" }, { signal });
      expect(await transcript(fixture, signal, sessionKey)).not.toContain("partial hold-lifecycle");
    },
    { maxInvitedAccess: "send" },
  );
});

it("never runs a message accepted just before a downgrade with the old access", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      holdReplies(fixture);
      const sessionKey = await sharedSession(fixture, signal, "Race");
      // Accepted, not yet executing: its start is admitted again and refused. A turn already
      // executing is stopped instead (first test).
      await startHeld(fixture, signal, "invited", sessionKey, "hold-race");
      await fixture.sender.request(
        "session.members.setAccess",
        { agentId: "main", sessionKey, identityId: fixture.carol.id, access: "read" },
        { signal },
      );
      await until(
        () =>
          chatEvents(fixture, "hold-race").some((event) =>
            ["aborted", "error", "final"].includes(event.state ?? ""),
          ),
        "race outcome",
      );
      const states = chatEvents(fixture, "hold-race").map((event) => event.state);
      expect(states).not.toContain("final");
      await expect(
        fixture.invited.request(
          "chat.send",
          { agentId: "main", sessionKey, message: "as reader", idempotencyKey: "as-reader" },
          { signal },
        ),
      ).rejects.toThrow();
    },
    { maxInvitedAccess: "send" },
  );
});

it("stops nothing on an equal access write or a role upgrade, and every session on a role downgrade", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const replies = holdReplies(fixture);
      const first = await sharedSession(fixture, signal, "First");
      const second = await sharedSession(fixture, signal, "Second");
      await startHeld(fixture, signal, "invited", first, "hold-first");
      await startHeld(fixture, signal, "invited", second, "hold-second");
      await until(() => replies.held("hold-first") && replies.held("hold-second"), "runs");

      await fixture.sender.request(
        "session.members.setAccess",
        { agentId: "main", sessionKey: first, identityId: fixture.carol.id, access: "send" },
        { signal },
      );
      await fixture.sender.request(
        "users.setRole",
        { profileId: fixture.carol.id, role: "administrator" },
        { signal },
      );
      expect(aborted(fixture, "hold-first")).toBeUndefined();
      expect(aborted(fixture, "hold-second")).toBeUndefined();

      await fixture.sender.request(
        "users.setRole",
        { profileId: fixture.carol.id, role: "guest" },
        { signal },
      );
      for (const runId of ["hold-first", "hold-second"]) {
        expect(aborted(fixture, runId)).toMatchObject({ stopReason: "access-reduced" });
      }
    },
    { maxInvitedAccess: "send" },
  );
});
