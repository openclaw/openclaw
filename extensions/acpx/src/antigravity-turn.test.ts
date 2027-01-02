import type { AcpRuntimeEvent, AcpRuntimeTurn } from "acpx/runtime";
import { expect, it } from "vitest";
import { withAgyTurnFailure } from "./antigravity-turn.js";

const CONSTRUCT =
  "failed to construct executor: plan model not specified; you must specify a valid model";
const NOT_FOUND = "NOT_FOUND (code 404): Requested entity was not found.";
const QUOTA = "Individual quota reached. Resets in 53m20s.";
const VERIFICATION = "Antigravity needs Google account verification (HTTP 403).";
const EXHAUSTED_FAILURE = "Antigravity could not finish generating a response after 4 attempts.";
const MARKER = "<!-- GOAL_COMPLETE -->";
const EXHAUSTED = [
  "\n⚠ agent executor error: generating and executing: A response attempt was discarded due to a ",
  "generation error\nOutput retries ex",
  "hausted after 4 att",
  "empts\n",
];

const tool: AcpRuntimeEvent = {
  type: "tool_call",
  text: "Read an example",
  toolCallId: "tool-1",
  status: "completed",
};
const say = (...chunks: string[]): AcpRuntimeEvent[] =>
  chunks.map((text) => ({ type: "text_delta", stream: "output", text }));
const message = (messageId: string, ...chunks: string[]): AcpRuntimeEvent[] =>
  chunks.map((text) => ({ type: "text_delta", stream: "output", text, messageId }));

async function run(output: AcpRuntimeEvent[], stopReason = "end_turn") {
  const source: AcpRuntimeTurn = {
    requestId: "notice",
    promptStarted: Promise.resolve(),
    events: (async function* () {
      yield* output;
    })(),
    result: Promise.resolve({ status: "completed", stopReason }),
    cancel: async () => {},
    closeStream: async () => {},
  };
  const turn = withAgyTurnFailure(source);
  let text = "";
  const events: AcpRuntimeEvent[] = [];
  for await (const event of turn.events) {
    events.push(event);
    if (event.type === "text_delta") {
      text += event.text;
    }
  }
  return { text, events, result: await turn.result };
}

it.each<{ name: string; output: AcpRuntimeEvent[]; failure: string; answer?: string }>([
  {
    name: "a notice split across chunks",
    output: say("\n", "⚠ NOT_FOUND (code", " 404): Requested entity was not found.\n"),
    failure: NOT_FOUND,
  },
  {
    name: "exhausted retries in their own message",
    output: [...message("step-1", "Partial answer."), ...message("step-2", ...EXHAUSTED)],
    failure: EXHAUSTED_FAILURE,
    answer: "Partial answer.",
  },
  {
    name: "exhausted retries without message IDs",
    output: say("Partial answer.", ...EXHAUSTED),
    failure: EXHAUSTED_FAILURE,
    answer: "Partial answer.",
  },
  {
    name: "an unresolved model",
    output: say(
      "\n⚠ agent executor error: generating and executing: unknown model key ",
      "MODEL_PLACEHOLDER_M123: model not found\n",
    ),
    failure: "Antigravity could not resolve the selected model.",
  },
  {
    name: "a completion marker in the same message",
    output: say(`⚠ ${NOT_FOUND}\n`, "<!-- GOAL_", "COMPLETE -->\n"),
    failure: NOT_FOUND,
  },
  {
    name: "a completion marker in its own message",
    output: [
      ...message("step-1", `⚠ ${NOT_FOUND}`),
      ...message("step-2", "<!-- GOAL_", "COMPLETE -->"),
    ],
    failure: NOT_FOUND,
  },
  {
    name: "a blank trailing message",
    output: [...message("step-1", `⚠ ${CONSTRUCT}\n`), ...message("step-2", "\n")],
    failure: CONSTRUCT,
  },
  { name: "quota after a tool", output: [tool, ...say(`\n⚠ ${QUOTA}\n`)], failure: QUOTA },
  {
    name: "quota after commentary and a tool",
    output: [...say("Checking."), tool, ...say(`\n⚠ ${QUOTA}\n`)],
    failure: QUOTA,
    answer: "Checking.",
  },
  {
    name: "quota after a tool within one message",
    output: [...message("step-1", "Checking."), tool, ...message("step-1", `\n⚠ ${QUOTA}\n`)],
    failure: QUOTA,
    answer: "Checking.",
  },
  {
    name: "account verification",
    output: say("\n⚠ Verification Required\n"),
    failure: VERIFICATION,
  },
])("fails the turn on $name", async ({ output, failure, answer = "" }) => {
  const { text, result } = await run(output);
  expect(result).toMatchObject({
    status: "failed",
    error: { code: "ACP_TURN_FAILED", message: expect.stringContaining(failure) },
  });
  expect(text.trim()).toBe(answer);
});

it.each<{ name: string; output: AcpRuntimeEvent[] }>([
  {
    name: "an exhausted-retries example in the answer",
    output: message("step-2", "The log says:", ...EXHAUSTED),
  },
  {
    name: "an executor error example in the answer",
    output: message("step-2", "The log says:", `\n⚠ ${CONSTRUCT}\n`),
  },
  { name: "quota wording after an answer", output: say("The log says:", `\n⚠ ${QUOTA}\n`) },
  {
    name: "quota wording in a message after the answer",
    output: [...message("step-1", "The log says:"), ...message("step-2", `⚠ ${QUOTA}\n`)],
  },
  {
    name: "verification wording in a message after the answer",
    output: [
      ...message("step-1", "The log says:"),
      ...message("step-2", "⚠ Verification Required\n"),
    ],
  },
  { name: "a notice before an answer", output: say(`\n⚠ ${NOT_FOUND}\n`, "\nThe final answer.") },
  {
    name: "a notice before an answer in the next message",
    output: [...message("step-1", `⚠ ${NOT_FOUND}\n`), ...message("step-2", "The final answer.")],
  },
  {
    name: "a notice in a long open code block",
    output: say("```text\n", "log line\n".repeat(2_000), `⚠ ${NOT_FOUND}\n`),
  },
  { name: "an ordinary warning", output: say("Done.\n", "⚠ Restart the app.\n") },
  { name: "an answer with a completion marker", output: say("Done.\n", MARKER) },
])("keeps the turn completed for $name", async ({ output }) => {
  const { text, result } = await run(output);
  expect(result).toEqual({ status: "completed", stopReason: "end_turn" });
  expect(text).toBe(
    output.map((event) => (event.type === "text_delta" ? event.text : "")).join(""),
  );
});

it("keeps a notice, a tool call and the answer in order", async () => {
  const output = [...say(`⚠ ${NOT_FOUND}\n`), tool, ...say("The final answer.")];
  const { events, result } = await run(output);
  expect(result.status).toBe("completed");
  expect(events).toEqual(output);
});

it("still reports a tool call that follows a failure notice", async () => {
  const { events, result } = await run([...say(`⚠ ${NOT_FOUND}\n`), tool]);
  expect(result.status).toBe("failed");
  expect(events).toEqual([tool]);
});

it("keeps a cancelled turn's output", async () => {
  const { text, result } = await run(say(`⚠ ${NOT_FOUND}\n`), "cancelled");
  expect(result).toEqual({ status: "completed", stopReason: "cancelled" });
  expect(text).toBe(`⚠ ${NOT_FOUND}\n`);
});
