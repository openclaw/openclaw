import type { ServerResponse } from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { stripInternalRuntimeContext } from "../agents/internal-runtime-context.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { withInvitedGuestGateway } from "./guest-session-access.test-support.js";

type Fixture = Parameters<Parameters<typeof withInvitedGuestGateway>[1]>[0];
type Client = Fixture["sender"];

const HELD = /hold-[a-z0-9-]+/;
const WAKE = "WAKE-GOAL review the module with a child";
const text = (response: ServerResponse, value: string) =>
  writeOpenAiResponsesText(response, { text: value, messageId: "m", responseId: "r" });

function isGoalRequest(body: string): boolean {
  const request: unknown = JSON.parse(body);
  const input = isRecord(request) && Array.isArray(request.input) ? request.input : [];
  for (const item of input.toReversed()) {
    if (!isRecord(item) || item.role !== "user") {
      continue;
    }
    const content =
      typeof item.content === "string"
        ? item.content
        : (Array.isArray(item.content) ? item.content : [])
            .flatMap((block) =>
              isRecord(block) && block.type === "input_text" && typeof block.text === "string"
                ? [block.text]
                : [],
            )
            .join("\n");
    const prompt = stripInternalRuntimeContext(content).trim();
    if (prompt) {
      // Older goal prompts in history do not identify the current request.
      return prompt.includes("Advance the active goal");
    }
  }
  return false;
}

/** Leaves each `hold-<id>` model request unanswered until released; scripts the child-wake goal. */
function holdReplies(fixture: Fixture) {
  const open = new Map<string, ServerResponse>();
  const turns = new Map<string, number>();
  const closed = new Set<string>();
  const goalTurn = new Map<string, boolean>();
  const hold = (id: string, isGoalTurn: boolean, response: ServerResponse) => {
    open.set(id, response);
    closed.delete(id);
    turns.set(id, (turns.get(id) ?? 0) + 1);
    goalTurn.set(id, isGoalTurn);
    response.on("close", () => open.get(id) === response && open.delete(id) && closed.add(id));
  };
  fixture.providerReplies.reply = (body, response) => {
    const id = HELD.exec(body)?.[0];
    const isGoalTurn = isGoalRequest(body);
    if (body.includes("Generate a concise session title")) {
      text(response, "Done.");
    } else if (!body.includes(WAKE)) {
      return id ? hold(id, isGoalTurn, response) : text(response, "Done.");
    } else if (isGoalTurn) {
      // The goal spawns a child, yields, and its next goal turn holds after the child's result.
      hold("hold-wake", isGoalTurn, response);
    } else if (!body.includes("function_call_output")) {
      writeToolCall(response, "sessions_spawn", {
        task: "Return the review hold-wakechild",
        context: "isolated",
        runtime: "subagent",
        completionTarget: "parent",
      });
    } else {
      return body.includes("Working.")
        ? text(response, "Done.")
        : writeToolCall(response, "sessions_yield", {});
    }
  };
  return {
    held: (id: string) => open.has(id),
    closed: (id: string) => closed.has(id),
    turns: (id: string) => turns.get(id) ?? 0,
    heldGoalTurn: (id: string) => open.has(id) && goalTurn.get(id) === true,
    release(id: string, status: 200 | 503 = 200) {
      const response = open.get(id);
      open.delete(id);
      if (response) {
        if (status === 503) {
          response.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
          response.end(
            JSON.stringify({ error: { message: "Retry this request", type: "server_error" } }),
          );
        } else {
          text(response, "Working.");
        }
      }
    },
  };
}

const until = (predicate: () => boolean, what: string) =>
  vi.waitFor(() => expect(predicate(), what).toBe(true), { timeout: 30_000 });

type Stream = ReturnType<typeof holdReplies>;
type Ctx = { fixture: Fixture; stream: Stream; key: string; people: Record<Person, () => Client> };
type Person = "alice" | "carol" | "carolB" | "dave";
type Attempt = `${Person} ${"chat.abort" | "sessions.abort" | "/stop"}`;

const send = (client: Client, sessionKey: string, message: string, extra = {}) =>
  client.request("chat.send", {
    agentId: "main",
    sessionKey,
    message,
    idempotencyKey: `${message}-${Math.random()}`,
    ...extra,
  });

/** Lets each held person's turn finish until an automatic goal turn holds. */
async function untilGoalTurn(stream: Stream, id: string) {
  for (let turns = stream.turns(id); !stream.heldGoalTurn(id); turns = stream.turns(id)) {
    if (stream.held(id)) {
      stream.release(id);
    }
    // History carries the goal's objective, so every later turn holds under the goal's id.
    await until(() => stream.turns(id) > turns && stream.held(id), `${id} next turn`);
  }
}

/** `who` starts a goal with /goal; resolves with `id` once a goal turn holds. */
async function goal(ctx: Ctx, who: Person, id: string, ...between: `${Person} ${string}`[]) {
  const { stream, key, people } = ctx;
  await send(people[who](), key, `/goal start Reply to ${id}`);
  await until(() => stream.held(id), `${id} first turn`);
  // Messages queued behind the goal's first turn run before its next goal turn.
  for (const queued of between) {
    const [sender, ...words] = queued.split(" ");
    await send(people[sender as Person](), key, words.join(" "), { queueMode: "followup" });
  }
  await untilGoalTurn(stream, id);
  return id;
}

async function scheduled({ fixture, stream, key }: Ctx, id: string) {
  const job = await fixture.sender.request<{ id: string }>("cron.add", {
    name: id,
    agentId: "main",
    schedule: { kind: "every", everyMs: 86_400_000 },
    sessionTarget: `session:${key}`,
    payload: { kind: "agentTurn", message: `Reply to ${id}` },
    delivery: { mode: "none" },
  });
  await fixture.sender.request("cron.run", { id: job.id, mode: "force" });
  await until(() => stream.held(id), `${id} scheduled turn`);
  return id;
}

const ROWS: ReadonlyArray<{
  name: string;
  start: (ctx: Ctx) => Promise<string>;
  refused?: readonly Attempt[];
  stops: Attempt;
}> = [
  {
    name: "the owner's scheduled turn",
    start: (ctx) => scheduled(ctx, "hold-cron"),
    refused: ["carol chat.abort", "carol sessions.abort"],
    stops: "alice chat.abort",
  },
  {
    name: "the owner's goal",
    start: (ctx) => goal(ctx, "alice", "hold-alice-goal"),
    refused: ["carol chat.abort", "carol /stop"],
    stops: "alice chat.abort",
  },
  {
    // /goal set cannot replace an unfinished goal, so dave never becomes its starter.
    name: "her /goal goal, after her follow-up and another member's /goal set and message",
    start: (ctx) => goal(ctx, "carol", "hold-goal", "carol More", "dave /goal set Else", "dave Hi"),
    refused: ["dave chat.abort", "dave /stop"],
    stops: "carolB /stop",
  },
  {
    name: "her goal woken by her child's result",
    start: async ({ stream, key, people }) => {
      await send(people.carol(), key, WAKE, {
        intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
      });
      await until(() => stream.held("hold-wakechild"), "child running");
      stream.release("hold-wakechild");
      await until(() => stream.heldGoalTurn("hold-wake"), "goal turn after the child's result");
      return "hold-wake";
    },
    stops: "carol chat.abort",
  },
  {
    name: "her goal after a Gateway restart and a retried follow-up",
    start: async (ctx) => {
      await goal(ctx, "carol", "hold-restart");
      await ctx.fixture.restart();
      // The restart does not answer the old turn's model request; release it.
      ctx.stream.release("hold-restart");
      const turns = ctx.stream.turns("hold-restart");
      await send(ctx.people.carol(), ctx.key, "Carry on");
      await until(() => ctx.stream.turns("hold-restart") > turns, "her message");
      ctx.stream.release("hold-restart", 503);
      // A retry repeats her input; only the later automatic goal turn has no starter.
      await untilGoalTurn(ctx.stream, "hold-restart");
      return "hold-restart";
    },
    refused: ["carol chat.abort"],
    stops: "alice chat.abort",
  },
];

async function attempt({ key, people }: Ctx, attempted: Attempt) {
  const [who, route] = attempted.split(" ") as [Person, string];
  const sessionScoped = route === "chat.abort" ? { sessionKey: key } : { key };
  return route === "/stop"
    ? send(people[who](), key, "/stop")
    : people[who]().request(route, sessionScoped);
}

it.for(ROWS)("who can stop $name", async (row, { signal }) => {
  await withInvitedGuestGateway(
    signal,
    async (fixture) => {
      const stream = holdReplies(fixture);
      const { key } = await fixture.sender.request<{ key: string }>("sessions.create", {
        agentId: "main",
        label: row.name,
        visibility: "shared",
      });
      for (const identityId of [fixture.carol.id, fixture.dave.id]) {
        await fixture.sender.request("session.members.add", {
          agentId: "main",
          sessionKey: key,
          identityId,
        });
      }
      const carolB = await fixture.connectMember("carol", "carol-device-b");
      const dave = await fixture.connectMember("dave", "dave-device");
      // Read at use: a restart replaces alice's and carol's connections.
      const people = {
        alice: () => fixture.sender,
        carol: () => fixture.invited,
        carolB: () => carolB,
        dave: () => dave,
      };
      const ctx = { fixture, stream, key, people };
      const id = await row.start(ctx);
      for (const refused of row.refused ?? []) {
        await expect(attempt(ctx, refused), refused).rejects.toThrow("unauthorized");
      }
      // Refusals arrive after the plan ran; a stopped turn would already be closing.
      expect(stream.held(id)).toBe(true);
      await attempt(ctx, row.stops);
      await until(() => stream.closed(id), `${row.stops} stopped ${row.name}`);
    },
    {
      cronEnabled: true,
      carolRole: "creator", // uncapped non-admin writers, so a member's goal turn may spawn a child
      tools: {
        allow: ["sessions_spawn", "sessions_yield"],
        toolSearch: false,
        codeMode: { enabled: false },
      },
    },
  );
});
