import type { ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];

const HELD = /hold-[a-z0-9-]+/;

const messageItem = (id: string) => ({ type: "message", id: `msg-${id}`, role: "assistant" });

/** Keeps each `hold-<id>` reply streaming until released; counts turns and Gateway-closed streams. */
function holdReplies(fixture: Fixture) {
  const open = new Map<string, ServerResponse>();
  const turns = new Map<string, number>();
  const stopped = new Map<string, number>();
  fixture.providerReplies.reply = (body, response: ServerResponse) => {
    const id = body.includes("Generate a concise session title") ? undefined : HELD.exec(body)?.[0];
    if (!id) {
      writeOpenAiResponsesText(response, { text: "Done.", messageId: "m", responseId: "r" });
      return;
    }
    const item = messageItem(id);
    response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
    response.write(
      `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } })}\n\n`,
    );
    open.set(id, response);
    turns.set(id, (turns.get(id) ?? 0) + 1);
    response.on("close", () => {
      if (open.get(id) === response) {
        open.delete(id);
        stopped.set(id, (stopped.get(id) ?? 0) + 1);
      }
    });
  };
  return {
    held: (id: string) => open.has(id),
    closed: (id: string) => (stopped.get(id) ?? 0) > 0,
    turns: (id: string) => turns.get(id) ?? 0,
    release(id: string) {
      const response = open.get(id);
      open.delete(id);
      const message = {
        ...messageItem(id),
        status: "completed",
        content: [{ type: "output_text", text: "Working.", annotations: [] }],
      };
      for (const event of [
        { type: "response.output_item.done", output_index: 0, item: message },
        {
          type: "response.completed",
          response: {
            id: `r-${id}`,
            status: "completed",
            output: [message],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]) {
        response?.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      response?.end("data: [DONE]\n\n");
    },
  };
}

const until = (predicate: () => boolean, what: string) =>
  vi.waitFor(() => expect(predicate(), what).toBe(true), { timeout: 15_000 });

async function createSession(fixture: Fixture, who: "sender" | "invited", label: string) {
  const { key } = await fixture[who].request<{ key: string }>("sessions.create", {
    agentId: "main",
    label,
    visibility: "shared",
  });
  return key;
}

/** alice (administrator) schedules a turn into the session: work with no recorded requester. */
async function holdScheduledTurn(fixture: Fixture, sessionKey: string, id: string) {
  const job = await fixture.sender.request<{ id: string }>("cron.add", {
    name: id,
    agentId: "main",
    schedule: { kind: "every", everyMs: 86_400_000 },
    sessionTarget: `session:${sessionKey}`,
    payload: { kind: "agentTurn", message: `Reply to ${id}` },
    delivery: { mode: "none" },
  });
  await fixture.sender.request("cron.run", { id: job.id, mode: "force" });
}

it("keeps a session member from stopping the owner's scheduled turn, while the owner can", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const stream = holdReplies(fixture);
      // carol is an uncapped invitee with operator.write: she may send in alice's session.
      const sessionKey = await createSession(fixture, "sender", "Owner schedule");
      await fixture.sender.request("session.members.add", {
        agentId: "main",
        sessionKey,
        identityId: fixture.carol.id,
      });
      await holdScheduledTurn(fixture, sessionKey, "hold-scheduled");
      await until(() => stream.held("hold-scheduled"), "scheduled turn streaming");

      await expect(fixture.invited.request("chat.abort", { sessionKey })).rejects.toThrow(
        "unauthorized",
      );
      await expect(fixture.invited.request("sessions.abort", { key: sessionKey })).rejects.toThrow(
        "unauthorized",
      );
      // Both refusals arrive after the plan ran; a stopped turn would already be closing.
      expect(stream.held("hold-scheduled")).toBe(true);

      await expect(fixture.sender.request("chat.abort", { sessionKey })).resolves.toMatchObject({
        aborted: true,
      });
      await until(() => stream.closed("hold-scheduled"), "owner stopped the scheduled turn");
    },
    { cronEnabled: true },
  );
});

it("lets a non-admin creator stop scheduled work in their session and a member stop their own run", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const stream = holdReplies(fixture);
      // carol (non-admin) creates the session; alice schedules a turn into it.
      const sessionKey = await createSession(fixture, "invited", "Creator schedule");
      await holdScheduledTurn(fixture, sessionKey, "hold-creator");
      await until(() => stream.held("hold-creator"), "scheduled turn streaming");
      await expect(fixture.invited.request("chat.abort", { sessionKey })).resolves.toMatchObject({
        aborted: true,
      });
      await until(() => stream.closed("hold-creator"), "creator stopped the scheduled turn");

      // In alice's session, carol starts a run and stops it herself.
      const shared = await createSession(fixture, "sender", "Member run");
      await fixture.sender.request("session.members.add", {
        agentId: "main",
        sessionKey: shared,
        identityId: fixture.carol.id,
      });
      await fixture.invited.request("chat.send", {
        agentId: "main",
        sessionKey: shared,
        message: "Reply to hold-own",
        idempotencyKey: "hold-own",
      });
      await until(() => stream.held("hold-own"), "member run streaming");
      await expect(
        fixture.invited.request("chat.abort", { sessionKey: shared }),
      ).resolves.toMatchObject({ aborted: true });
      await until(() => stream.closed("hold-own"), "member stopped her own run");
    },
    { cronEnabled: true },
  );
});

it.each([
  { who: "sender", route: "chat.abort" },
  // A member's goal in the owner's session: she starts it, so a typed /stop stops it.
  { who: "invited", route: "/stop" },
] as const)(
  "lets the goal's starter ($who) stop its continuation turn with $route",
  async ({ who, route }, { signal }) => {
    await withInvitedGuestGateway(signal, async (fixture) => {
      const stream = holdReplies(fixture);
      const sessionKey = await createSession(fixture, "sender", "Goal");
      await fixture.sender.request("session.members.add", {
        agentId: "main",
        sessionKey,
        identityId: fixture.carol.id,
      });
      await fixture[who].request("chat.send", {
        agentId: "main",
        sessionKey,
        message: "Reply to hold-goal",
        idempotencyKey: "hold-goal-start",
        intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
      });
      await until(() => stream.held("hold-goal"), "goal's first turn streaming");
      stream.release("hold-goal");
      // The continuation turn carries the goal's objective, so it holds under the same id.
      await until(
        () => stream.turns("hold-goal") === 2 && stream.held("hold-goal"),
        "continuation",
      );

      if (route === "/stop") {
        await fixture[who].request("chat.send", {
          agentId: "main",
          sessionKey,
          message: "/stop",
          idempotencyKey: "stop",
        });
      } else {
        const stop = await fixture[who].request<{ runIds: string[] }>("chat.abort", { sessionKey });
        expect(stop.runIds).toHaveLength(1);
      }
      await until(() => stream.closed("hold-goal"), "starter stopped the continuation turn");
    });
  },
);
