import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it } from "vitest";
import {
  ABOVE_EARLY_MARK,
  ABOVE_TRIGGER,
  createBackgroundCompactionHarness,
  type ToolStep,
} from "./background-compaction.test-support.js";

const {
  fx,
  chat,
  requests,
  answers,
  summaryBodies,
  toolSteps,
  compactions,
  send,
  start,
  useSharedGateway,
  expectReusedPrefix,
} = createBackgroundCompactionHarness();

/** Tool calls in a request that carry no real result yet. */
const openCalls = (body: string) => {
  const blocks = (JSON.parse(body) as { messages: Array<{ content: unknown }> }).messages.flatMap(
    ({ content }) => (Array.isArray(content) ? content.filter(isRecord) : []),
  );
  const answered = new Set(
    blocks
      .filter(
        ({ type, content }) =>
          type === "tool_result" && !JSON.stringify(content).includes("is still running"),
      )
      .map((block) => block.tool_use_id),
  );
  return blocks.filter(({ type, id }) => type === "tool_use" && !answered.has(id));
};

/** Two short turns, then a turn whose tool rounds grow the chat. */
const runLongTurn = async (key: string, steps: ToolStep[]) => {
  await start();
  await send(key, "First question", 1_000);
  await send(key, "Second question", 1_000);
  for (const list of [requests, answers, summaryBodies]) {
    list.length = 0;
  }
  toolSteps.push(...steps);
  fx.measured = 5_000;
  const { runId } = await chat.client.request<{ runId: string }>("chat.send", {
    sessionKey: key,
    message: `Long task ${"detail ".repeat(1_200)}`,
    deliver: false,
    idempotencyKey: randomUUID(),
  });
  const { status } = await chat.client.request<{ status: string }>(
    "agent.wait",
    { runId, timeoutMs: 90_000 },
    { timeoutMs: 95_000 },
  );
  expect(chat.errors).toEqual([]);
  expect(status).toBe("ok");
};

describe("shared gateway", () => {
  useSharedGateway();

  it("writes the summary during a long turn and applies it when that turn reaches the trigger", async () => {
    const key = "agent:main:long-turn";
    fx.summaries = "write";
    await runLongTurn(key, [
      { size: ABOVE_EARLY_MARK, calls: 2 },
      { size: ABOVE_EARLY_MARK + 5_000, before: () => sleep(3_000) },
      { size: ABOVE_TRIGGER },
    ]);

    expect(requests.filter((kind) => kind === "summary")).toHaveLength(1);
    expect(requests.indexOf("summary")).toBeLessThan(3);
    expect(requests.at(-2)).toBe("answer");
    expect(openCalls(summaryBodies[0]!)).toEqual([]);
    expectReusedPrefix(answers[0]!, summaryBodies[0]!);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(openCalls(answers.at(-1)!)).toEqual([]);
    expect(compactions(key)).toBe(1);
  }, 180_000);
});
