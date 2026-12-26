import { setImmediate } from "node:timers/promises";
import * as fc from "fast-check";
import { Type } from "typebox";
import { beforeEach, expect, it, vi } from "vitest";
import { setInternalBackgroundResults } from "../../../../packages/agent-core/src/internal-hooks.js";
import { buildExecResultUpdate } from "../../../../packages/agent-core/src/operator-messages.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import { onSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { sessionManagerCaptureCustomMessageWrite } from "../../sessions/session-manager-entries.js";

const mocks = vi.hoisted(() => ({ attachRun: vi.fn(), runBeforeFinalizeHook: vi.fn() }));
// mock-isolation: these runs have no host admission, so they register like the sibling tests do.
vi.mock("../runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runs.js")>()),
  attachActiveEmbeddedRun: mocks.attachRun,
}));
vi.mock("../../harness/lifecycle-hook-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../harness/lifecycle-hook-helpers.js")>()),
  runAgentHarnessBeforeAgentFinalizeHook: mocks.runBeforeFinalizeHook,
}));

import { recordEmbeddedToolReceipt } from "../tool-send-receipts.js";
import { prepareCatalogExecutor } from "./attempt-stream-prepare.test-support.js";

registerAgentSessionLoopTestLifecycle();
beforeEach(async () => {
  vi.doUnmock("../runs.js");
  const { registerTestEmbeddedRun } = await import("../runs.test-support.js");
  mocks.attachRun.mockImplementation(registerTestEmbeddedRun);
  mocks.runBeforeFinalizeHook.mockReset();
});

type Action = "nothing" | "result" | "steer" | "abort";
type Write = "saved" | "blocked" | "rewritten" | "hidden";
type Turn = {
  tools: number;
  sends?: { text: string; final: boolean };
  answer: string;
  end: "normal" | "refused" | "cut off" | "failed";
};
type Plan = {
  turns: Turn[];
  hooks: ("continue" | "revise" | "finalize")[];
  notices: number;
  actions: Action[];
  writes: Write[];
};

const answers = fc.constantFrom("All done.", "Nine rows changed.");

const plans: fc.Arbitrary<Plan> = fc.record({
  turns: fc.array(
    fc.record({
      tools: fc.integer({ min: 0, max: 2 }),
      sends: fc.option(fc.record({ text: answers, final: fc.boolean() }), {
        nil: undefined,
        freq: 2,
      }),
      answer: answers,
      end: fc.constantFrom("normal", "normal", "normal", "normal", "refused", "cut off", "failed"),
    }),
    { maxLength: 4, size: "max" },
  ),
  hooks: fc.array(fc.constantFrom("continue", "continue", "revise", "finalize"), {
    minLength: 4,
    maxLength: 4,
  }),
  notices: fc.integer({ min: 0, max: 2 }),
  actions: fc.array(
    fc.oneof(
      { weight: 10, arbitrary: fc.constant("nothing" as const) },
      { weight: 6, arbitrary: fc.constant("result" as const) },
      { weight: 2, arbitrary: fc.constant("steer" as const) },
      { weight: 1, arbitrary: fc.constant("abort" as const) },
    ),
    { minLength: 30, maxLength: 30, size: "max" },
  ),
  writes: fc.array(fc.constantFrom("saved", "saved", "blocked", "rewritten", "hidden"), {
    minLength: 3,
    maxLength: 3,
  }),
});

const textOf = (message: object): string => {
  const content: unknown = Reflect.get(message, "content");
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((block: { text?: string }) => block.text ?? "").join("")
      : "";
};
const isResult = (text: string) => text.includes("Exec completed");

async function playRun(plan: Plan, withResults: boolean) {
  const trace: string[] = [];
  const read: string[] = [];
  const pending: Promise<unknown>[] = [];
  const finished: ReturnType<typeof buildExecResultUpdate>[] = [];
  let step = 0;
  let turn = 0;
  let callCount = 0;
  let hook = 0;
  let notices = plan.notices;
  const act = async (point: string) => {
    const action = plan.actions[step++ % plan.actions.length]!;
    if (action === "result" && withResults) {
      finished.push(buildExecResultUpdate(`exec:${step}`, `Exec completed ${step}`));
    } else if (action === "steer" || action === "abort") {
      trace.push(`${point}: ${action}`);
      if (action === "abort") {
        void session.abort();
      } else {
        pending.push(
          prepared.queueHandle
            .queueMessage(`steer ${step}`, { waitForTranscriptCommit: true })
            .then(
              () => trace.push("steer read"),
              () => trace.push("steer refused"),
            ),
        );
      }
    }
    await setImmediate();
    await setImmediate();
    trace.push(
      `${point}: pending ${session.pendingMessageCount} ${session.agent.hasQueuedMessages()} [${session.getSteeringMessages().join(", ")}]`,
    );
  };
  const { session } = await createTestSession({
    customTools: [
      ...["one", "two"].map((name) => ({
        name,
        label: name,
        description: name,
        parameters: Type.Object({}),
        execute: async () => {
          trace.push(`run ${name}`);
          await act(`in ${name}`);
          return { content: [{ type: "text" as const, text: "tool output" }], details: {} };
        },
      })),
      {
        name: "message",
        label: "message",
        description: "message",
        parameters: Type.Object({
          action: Type.String(),
          message: Type.String(),
          final: Type.Boolean(),
        }),
        execute: async (id: string, args: unknown) => {
          recordEmbeddedToolReceipt(
            session.sessionManager,
            id,
            {
              messageDelivery: {
                status: "settled",
                partialDelivery: false,
                createdThreadIds: [],
                sourceReplyDelivered: true,
              },
            },
            true,
          );
          trace.push(`person gets ${(args as { message: string }).message}`);
          await act("in message");
          return { content: [{ type: "text" as const, text: "sent" }], details: {} };
        },
      },
    ],
  });
  streamMocks.streamSimple.mockImplementation((model, context) => {
    const texts = context.messages.map((message) => textOf(message));
    read.push(...texts.filter(isResult));
    trace.push(`request ${JSON.stringify(texts.filter((text) => !isResult(text)))}`);
    const { tools, sends, answer, end }: Turn = plan.turns[turn++] ?? {
      tools: 0,
      answer: `Answer ${turn}.`,
      end: "normal",
    };
    const stream = createAssistantMessageEventStream();
    void (async () => {
      const call = (name: string, args: Record<string, unknown> = {}) => ({
        type: "toolCall" as const,
        id: `call-${++callCount}`,
        name,
        arguments: args,
      });
      const calls = [
        ...["one", "two"].slice(0, tools).map((name) => call(name)),
        ...(sends
          ? [call("message", { action: "send", message: sends.text, final: sends.final })]
          : []),
      ];
      const reason =
        end === "failed"
          ? "error"
          : end === "cut off"
            ? "length"
            : calls.length > 0 && end === "normal"
              ? "toolUse"
              : "stop";
      const message = {
        ...createAssistant(model, reason === "toolUse" ? calls : answer, reason),
        ...(end === "failed" ? { errorMessage: "connection reset" } : {}),
        ...(end === "refused"
          ? {
              diagnostics: [
                {
                  type: "provider_refusal",
                  timestamp: 0,
                  details: { provider: "openai", category: "refusal" },
                },
              ],
            }
          : {}),
      };
      await act(`request ${turn}`);
      stream.push({ type: "start", partial: createAssistant(model, "") });
      if (reason !== "toolUse") {
        stream.push({
          type: "text_delta",
          contentIndex: 0,
          delta: answer,
          partial: createAssistant(model, answer),
        });
      }
      await act(`answer ${turn} streams`);
      if (reason === "error") {
        stream.push({ type: "error", reason, error: message });
      } else {
        stream.push({ type: "done", reason, message });
      }
      stream.end();
    })();
    return stream;
  });
  mocks.runBeforeFinalizeHook.mockImplementation(
    async ({ event }: { event: { lastAssistantMessage: string } }) => {
      const action = plan.hooks[hook++ % plan.hooks.length]!;
      trace.push(`hook "${event.lastAssistantMessage}" -> ${action}`);
      await act("in hook");
      return action === "revise" ? { action, reason: "Improve it" } : { action };
    },
  );
  let writes = 0;
  session.sessionManager[sessionManagerCaptureCustomMessageWrite] = () => (message) => {
    const write = plan.writes[writes++ % plan.writes.length];
    return write === "blocked"
      ? undefined
      : write === "rewritten"
        ? { ...message, content: "redacted" }
        : write === "hidden"
          ? { ...message, customType: "run-failed-before-reply" }
          : message;
  };
  setInternalBackgroundResults(session.agent, {
    take: () => finished.splice(0),
    onTurnAccepted: () => undefined,
  });
  const prepared = prepareCatalogExecutor({
    activeSession: session,
    hookRunner: { hasHooks: (name: string) => name === "before_agent_finalize" } as never,
    onAgentEvent: ({ stream, data }) => {
      if (stream === "lifecycle") {
        trace.push(`lifecycle ${String(data.phase)}`);
      }
    },
    attempt: {
      onPartialReply: ({ text }: { text?: string }) => {
        trace.push(`preview ${String(text)}`);
      },
      spawnedBy: "agent:main:parent",
      completionCheck: {
        uncheckedFileChanges: {
          takeNotice: () => {
            trace.push("check for unfinished work");
            return notices-- > 0 ? "Check your files." : undefined;
          },
        },
      } as never,
    },
  });
  vi.mocked(prepared.input.onBlockReply!).mockImplementation(async (reply) => {
    trace.push(`person gets ${String(reply.text)}`);
  });
  const stopLifecycle = onSessionLifecycleEvent(({ reason }) => trace.push(`event ${reason}`));
  const stopEvents = session.subscribe((event) => {
    if (["queue_update", "agent_end", "agent_settled"].includes(event.type)) {
      trace.push(`session ${event.type}`);
    }
  });
  try {
    await session.prompt("go").catch((error: unknown) => trace.push(`failed ${String(error)}`));
    await prepared.subscription.waitForPendingEvents();
    trace.push(`revision ${prepared.getBeforeAgentFinalizeRevisionReason() ?? "none"}`);
    trace.push(`source reply ${String(prepared.subscription.getSourceReplyDeliveryState())}`);
    trace.push(`left ${session.pendingMessageCount} ${session.agent.hasQueuedMessages()}`);
  } finally {
    stopEvents();
    stopLifecycle();
    prepared.stopAcceptingSteerMessages();
    prepared.subscription.unsubscribe();
    await Promise.all(pending);
    const { testing } = await import("../runs.test-support.js");
    testing.resetActiveEmbeddedRuns();
  }
  return { trace, read };
}

const count = (trace: string[], start: string) =>
  trace.filter((line) => line.startsWith(start)).length;

it.each(["request 1", "answer 1 streams"])(
  "checks the final answer when a background result arrives too late to be read (%s)",
  async (point) => {
    const actions: Action[] = point === "request 1" ? ["result"] : ["nothing", "result"];
    const plan: Plan = {
      turns: [],
      hooks: ["continue"],
      notices: 0,
      writes: ["saved"],
      actions: [...actions, ...Array<Action>(28).fill("nothing")],
    };
    const { trace, read } = await playRun(plan, true);
    expect(read).toEqual([]);
    expect(count(trace, "hook")).toBe(1);
    expect(count(trace, "check for unfinished work")).toBe(1);
    expect(trace).toEqual((await playRun(plan, false)).trace);
  },
);

it.each([
  { answer: "All done.", again: false },
  { answer: "Nine rows changed.", again: true },
])(
  "sends an answer once when a result joins the run after the message tool sent it ($answer)",
  async ({ answer, again }) => {
    const plan: Plan = {
      turns: [
        { tools: 0, sends: { text: "All done.", final: false }, answer, end: "normal" },
        { tools: 0, answer, end: "normal" },
      ],
      hooks: ["continue"],
      notices: 0,
      writes: ["saved"],
      actions: ["result", ...Array<Action>(29).fill("nothing")],
    };
    const { trace, read } = await playRun(plan, true);
    expect(read).toHaveLength(1);
    expect(trace.filter((line) => line.startsWith("person gets"))).toEqual(
      ["All done.", ...(again ? [answer] : [])].map((text) => `person gets ${text}`),
    );
    expect(trace).toEqual((await playRun(plan, false)).trace);
  },
);

it("runs the same checks for the same answers whenever background results arrive", async () => {
  await fc.assert(
    fc.asyncProperty(plans, async (plan) => {
      const { trace } = await playRun(plan, true);
      expect(trace).toEqual((await playRun(plan, false)).trace);
    }),
    { seed: 210_441, numRuns: 300 },
  );
}, 120_000);
