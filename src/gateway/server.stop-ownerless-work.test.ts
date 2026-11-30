import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];

const HELD = /hold-[a-z0-9-]+/;

const messageItem = (id: string) => ({ type: "message", id: `msg-${id}`, role: "assistant" });

/** Keeps each `hold-<id>` reply streaming until released; counts turns and Gateway-closed streams. */
function holdReplies(fixture: Fixture) {
  const open = new Map<string, ServerResponse>();
  const turns = new Map<string, number>();
  const stopped = new Map<string, number>();
  const goalTurn = new Map<string, boolean>();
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
    goalTurn.set(id, body.includes("Advance the active goal"));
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
    /** The held turn is an automatic goal turn, not a person's message. */
    heldGoalTurn: (id: string) => open.has(id) && goalTurn.get(id) === true,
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

      // In alice's session, carol starts a run and stops it with chat.abort.
      const own = await createSession(fixture, "sender", "Member run");
      await addMembers(fixture, own, [fixture.carol.id]);
      await fixture.invited.request("chat.send", {
        agentId: "main",
        sessionKey: own,
        message: "Reply to hold-mine",
        idempotencyKey: "hold-mine",
      });
      await until(() => stream.held("hold-mine"), "member run streaming");
      await fixture.invited.request("chat.abort", { sessionKey: own });
      await until(() => stream.closed("hold-mine"), "member stopped her own run");

      // dave, another member, cannot stop carol's run; carol can, with a typed /stop from her
      // second device.
      const shared = await createSession(fixture, "sender", "Member run, two devices");
      await addMembers(fixture, shared, [fixture.carol.id, fixture.dave.id]);
      const dave = await fixture.connectMember("dave", "dave-device");
      const carolB = await fixture.connectMember("carol", "carol-device-b");
      await fixture.invited.request("chat.send", {
        agentId: "main",
        sessionKey: shared,
        message: "Reply to hold-own",
        idempotencyKey: "hold-own",
      });
      await until(() => stream.held("hold-own"), "member run streaming");
      await expect(typedStop(dave, shared, "dave")).rejects.toThrow("unauthorized");
      expect(stream.held("hold-own")).toBe(true);
      await typedStop(carolB, shared, "carol-b");
      await until(() => stream.closed("hold-own"), "member stopped her own run from device B");
    },
    { cronEnabled: true },
  );
});

type Client = Fixture["sender"];

async function addMembers(fixture: Fixture, sessionKey: string, identityIds: string[]) {
  for (const identityId of identityIds) {
    await fixture.sender.request("session.members.add", {
      agentId: "main",
      sessionKey,
      identityId,
    });
  }
}

const typedStop = (client: Client, sessionKey: string, key: string) =>
  client.request("chat.send", {
    agentId: "main",
    sessionKey,
    message: "/stop",
    idempotencyKey: `stop-${key}`,
  });

const startGoal = (client: Client, sessionKey: string, id: string) =>
  client.request("chat.send", {
    agentId: "main",
    sessionKey,
    message: `Reply to ${id}`,
    idempotencyKey: `${id}-start`,
    intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
  });

/** `client` starts a Goal; resolves while its first continuation turn streams. */
async function holdGoalContinuation(
  stream: ReturnType<typeof holdReplies>,
  client: Client,
  sessionKey: string,
  id: string,
) {
  await startGoal(client, sessionKey, id);
  await until(() => stream.held(id), "goal's first turn streaming");
  stream.release(id);
  // The continuation turn carries the goal's objective, so it holds under the same id.
  await until(() => stream.turns(id) === 2 && stream.held(id), "continuation");
}

it.for([
  { who: "sender", route: "chat.abort" },
  // A member's goal in the owner's session: she starts it, so a typed /stop stops it.
  { who: "invited", route: "/stop" },
] as const)(
  "lets the goal's starter ($who) stop its continuation turn with $route",
  async ({ who, route }, { signal }) => {
    await withInvitedGuestGateway(signal, async (fixture) => {
      const stream = holdReplies(fixture);
      const sessionKey = await createSession(fixture, "sender", "Goal");
      await addMembers(fixture, sessionKey, [fixture.carol.id]);
      await holdGoalContinuation(stream, fixture[who], sessionKey, "hold-goal");

      if (route === "/stop") {
        await typedStop(fixture[who], sessionKey, who);
      } else {
        const stop = await fixture[who].request<{ runIds: string[] }>("chat.abort", { sessionKey });
        expect(stop.runIds).toHaveLength(1);
      }
      await until(() => stream.closed("hold-goal"), "starter stopped the continuation turn");
    });
  },
);

it("keeps members from stopping a goal someone else started", async ({ signal }) => {
  await withInvitedGuestGateway(signal, async (fixture) => {
    const stream = holdReplies(fixture);
    const dave = await fixture.connectMember("dave", "dave-device");
    const refused = async (client: Client, sessionKey: string, id: string, key: string) => {
      await expect(client.request("chat.abort", { sessionKey })).rejects.toThrow("unauthorized");
      await expect(typedStop(client, sessionKey, key)).rejects.toThrow("unauthorized");
      // Both refusals arrive after the plan ran; a stopped turn would already be closing.
      expect(stream.held(id)).toBe(true);
      await fixture.sender.request("chat.abort", { sessionKey });
      await until(() => stream.closed(id), "administrator stopped the continuation");
    };

    // carol's goal in alice's session: dave, a member with write access, cannot stop it.
    const carolsGoal = await createSession(fixture, "sender", "Carol's goal");
    await addMembers(fixture, carolsGoal, [fixture.carol.id, fixture.dave.id]);
    await holdGoalContinuation(stream, fixture.invited, carolsGoal, "hold-carol");
    await refused(dave, carolsGoal, "hold-carol", "dave");

    // alice's goal in her own session: carol, a member, cannot stop it.
    const alicesGoal = await createSession(fixture, "sender", "Alice's goal");
    await addMembers(fixture, alicesGoal, [fixture.carol.id]);
    await holdGoalContinuation(stream, fixture.sender, alicesGoal, "hold-alice");
    await refused(fixture.invited, alicesGoal, "hold-alice", "carol");
  });
});

/** Lets each held person's turn finish until an automatic goal turn holds. */
async function untilGoalTurn(stream: ReturnType<typeof holdReplies>, id: string) {
  for (let turns = stream.turns(id); !stream.heldGoalTurn(id); turns = stream.turns(id)) {
    if (stream.held(id)) {
      stream.release(id);
    }
    // History carries the goal's objective, so every later turn holds under the goal's id.
    await until(() => stream.turns(id) > turns && stream.held(id), "next turn");
  }
}

/** A turn queued behind the held goal turn runs before the goal's next turn. */
async function turnInBetween(
  stream: ReturnType<typeof holdReplies>,
  client: Client,
  sessionKey: string,
  id: string,
  message: string,
) {
  const turns = stream.turns(id);
  await client.request("chat.send", {
    agentId: "main",
    sessionKey,
    message,
    idempotencyKey: `${id}-between-${turns}`,
    queueMode: "followup",
  });
  stream.release(id);
  await untilGoalTurn(stream, id);
  expect(stream.turns(id), "a turn ran in between").toBeGreaterThan(turns + 1);
}

it("keeps the goal's starter able to stop it after other turns in between", async ({ signal }) => {
  await withInvitedGuestGateway(signal, async (fixture) => {
    const stream = holdReplies(fixture);
    const dave = await fixture.connectMember("dave", "dave-device");
    const goalBy = async (label: string, id: string) => {
      const sessionKey = await createSession(fixture, "sender", label);
      await addMembers(fixture, sessionKey, [fixture.carol.id, fixture.dave.id]);
      await startGoal(fixture.invited, sessionKey, id);
      await until(() => stream.held(id), "goal's first turn streaming");
      return sessionKey;
    };

    const own = await goalBy("Her follow-up", "hold-own-goal");
    await turnInBetween(stream, fixture.invited, own, "hold-own-goal", "One more thing");
    await fixture.invited.request("chat.abort", { sessionKey: own });
    await until(() => stream.closed("hold-own-goal"), "starter stopped it after her message");

    // dave's /goal set, message and steer never make him the starter. His /goal set queues
    // behind the goal turn and runs before its next turn: it cannot replace an unfinished goal.
    const other = await goalBy("His message", "hold-other-goal");
    await dave.request("chat.send", {
      agentId: "main",
      sessionKey: other,
      message: "/goal set A different objective",
      idempotencyKey: "dave-goal-set",
      queueMode: "followup",
    });
    await turnInBetween(stream, dave, other, "hold-other-goal", "One more note");
    await expect(dave.request("chat.abort", { sessionKey: other })).rejects.toThrow("unauthorized");
    await dave.request("chat.send", {
      agentId: "main",
      sessionKey: other,
      message: "Steer note",
      idempotencyKey: "dave-steer",
      queueMode: "steer",
    });
    // His Stop can withdraw only a steer still waiting as his own run, never the goal turn.
    await dave.request("chat.abort", { sessionKey: other }).catch(() => undefined);
    expect(stream.heldGoalTurn("hold-other-goal")).toBe(true);
    await fixture.invited.request("chat.abort", { sessionKey: other });
    await until(() => stream.closed("hold-other-goal"), "starter stopped it after his turns");
  });
});

it("keeps the goal's starter able to stop it after a scheduled turn in between", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const stream = holdReplies(fixture);
      const sessionKey = await createSession(fixture, "sender", "Goal and schedule");
      await addMembers(fixture, sessionKey, [fixture.carol.id]);
      const id = "hold-sched-goal";
      await holdGoalContinuation(stream, fixture.invited, sessionKey, id);
      // alice's scheduled turn queues behind the goal turn and runs next; the scheduler owns
      // its own next occurrence, so carol's next message continues the goal.
      await holdScheduledTurn(fixture, sessionKey, "hold-sched-cron");
      stream.release(id);
      // The scheduled turn holds under its own id, or under the goal's id when it carries history.
      const cron = () =>
        stream.held("hold-sched-cron") ? "hold-sched-cron" : stream.heldGoalTurn(id) ? "" : id;
      await until(
        () => stream.turns(id) + stream.turns("hold-sched-cron") >= 3 && stream.held(cron()),
        "scheduled turn",
      );
      stream.release(cron());
      await fixture.invited.request("chat.send", {
        agentId: "main",
        sessionKey,
        message: "Carry on",
        idempotencyKey: "carol-carry-on",
        queueMode: "followup",
      });
      await untilGoalTurn(stream, id);
      await fixture.invited.request("chat.abort", { sessionKey });
      await until(() => stream.closed(id), "starter stopped it after the scheduled turn");
    },
    { cronEnabled: true },
  );
});

it("keeps the goal's starter able to stop it after a child's result wakes the goal", async ({
  signal,
}) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const objective = "Review the module with a child";
      const childTask = "Return the child review.";
      const childResult = "CHILD_REVIEW_DONE";
      let child: ServerResponse | undefined;
      let goalTurn: ServerResponse | undefined;
      let goalTurnClosed = false;
      const text = (response: ServerResponse, value: string) =>
        writeOpenAiResponsesText(response, {
          text: value,
          messageId: `m-${randomUUID()}`,
          responseId: `r-${randomUUID()}`,
        });
      fixture.providerReplies.reply = (body, response) => {
        if (body.includes("Generate a concise session title")) {
          text(response, "Child review");
        } else if (body.includes("Advance the active goal")) {
          // The goal turn after the child's result: hold it until someone stops it.
          goalTurn = response;
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(
            `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...messageItem("goal"), content: [] } })}\n\n`,
          );
          response.on("close", () => (goalTurnClosed = true));
        } else if (body.includes(childTask) && !body.includes(objective)) {
          child = response;
        } else if (!body.includes(objective)) {
          text(response, "Done.");
        } else if (!body.includes("function_call_output")) {
          writeToolCall(response, "sessions_spawn", {
            task: childTask,
            context: "isolated",
            runtime: "subagent",
            completionTarget: "parent",
            cleanup: "keep",
          });
        } else if (!body.includes(childResult)) {
          writeToolCall(response, "sessions_yield", {});
        } else {
          text(response, "Working on it.");
        }
      };
      const sessionKey = await createSession(fixture, "sender", "Goal with a child");
      await addMembers(fixture, sessionKey, [fixture.carol.id]);
      await fixture.invited.request("chat.send", {
        agentId: "main",
        sessionKey,
        message: objective,
        idempotencyKey: "child-goal-start",
        intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
      });
      await until(() => child !== undefined, "child running");
      text(child!, childResult);
      await until(() => goalTurn !== undefined, "goal turn after the child's result");
      await fixture.invited.request("chat.abort", { sessionKey });
      await until(() => goalTurnClosed, "starter stopped it after the child's result");
    },
    {
      // An uncapped non-admin writer: a member of alice's session, not its creator.
      carolRole: "creator",
      tools: {
        allow: ["sessions_spawn", "sessions_yield"],
        toolSearch: false,
        codeMode: { enabled: false },
      },
    },
  );
});

it("lets a member who starts a goal with /goal stop it, but not the next goal someone else starts", async ({
  signal,
}) => {
  await withInvitedGuestGateway(signal, async (fixture) => {
    const stream = holdReplies(fixture);
    const sessionKey = await createSession(fixture, "sender", "Goal by command");
    await addMembers(fixture, sessionKey, [fixture.carol.id]);
    const id = "hold-cmd-goal";
    await fixture.invited.request("chat.send", {
      agentId: "main",
      sessionKey,
      message: `/goal start Reply to ${id}`,
      idempotencyKey: "carol-goal-command",
    });
    await until(() => stream.held(id), "goal's first turn streaming");
    stream.release(id);
    await until(() => stream.turns(id) === 2 && stream.heldGoalTurn(id), "continuation");
    await fixture.invited.request("chat.abort", { sessionKey });
    await until(() => stream.closed(id), "starter stopped her /goal goal");

    // alice clears it and starts her own goal in the same session: carol is not its starter.
    await fixture.sender.request("chat.send", {
      agentId: "main",
      sessionKey,
      message: "/goal clear",
      idempotencyKey: "alice-goal-clear",
    });
    // The stopped turn settles before the session is idle enough for a new goal start.
    let attempt = 0;
    await vi.waitFor(
      () =>
        fixture.sender.request("chat.send", {
          agentId: "main",
          sessionKey,
          message: "Reply to hold-alice-next",
          idempotencyKey: `alice-goal-start-${++attempt}`,
          intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
        }),
      { timeout: 15_000, interval: 500 },
    );
    // History carries carol's earlier objective first, so alice's turns hold under its id.
    await until(() => stream.turns(id) === 3 && stream.held(id), "alice's goal's first turn");
    stream.release(id);
    await until(() => stream.turns(id) === 4 && stream.heldGoalTurn(id), "alice's goal turn");
    await expect(fixture.invited.request("chat.abort", { sessionKey })).rejects.toThrow(
      "unauthorized",
    );
    await fixture.sender.request("chat.abort", { sessionKey });
    await until(() => !stream.held(id), "alice stopped her goal");
  });
});

it("refuses a member's Stop on a goal turn after a Gateway restart", async ({ signal }) => {
  await withInvitedGuestGateway(signal, async (fixture) => {
    const stream = holdReplies(fixture);
    const sessionKey = await createSession(fixture, "sender", "Goal across restart");
    await addMembers(fixture, sessionKey, [fixture.carol.id]);
    await holdGoalContinuation(stream, fixture.invited, sessionKey, "hold-restart");
    // The restart ends the running goal turn; nothing continues the goal until someone sends.
    await fixture.restart();
    await until(() => stream.closed("hold-restart"), "restart ended the goal turn");

    await fixture.invited.request("chat.send", {
      agentId: "main",
      sessionKey,
      message: "Carry on",
      idempotencyKey: "carol-after-restart",
    });
    await until(() => stream.turns("hold-restart") === 3, "carol's turn after restart");
    stream.release("hold-restart");
    await until(
      () => stream.turns("hold-restart") === 4 && stream.held("hold-restart"),
      "goal turn after restart",
    );
    await expect(fixture.invited.request("chat.abort", { sessionKey })).rejects.toThrow(
      "unauthorized",
    );
    expect(stream.held("hold-restart")).toBe(true);
    await fixture.sender.request("chat.abort", { sessionKey });
    await until(() => stream.closed("hold-restart"), "administrator stopped the goal turn");
  });
});
