import { expect, it } from "vitest";
import { projectTranscriptForModel } from "../../../shared/transcript-model-context.js";
import type { AgentMessage } from "../../runtime/index.js";
import { createCompactionRequestBudget } from "../../sessions/compaction/request-budget.js";
import { boundForkWorkingContext, projectCopiedForkMessages } from "./fork-working-context.js";

const user = (text: string, timestamp: number) =>
  ({ role: "user", content: text, timestamp }) as AgentMessage;
const assistant = (text: string, timestamp: number, extra: Record<string, unknown> = {}) =>
  ({
    role: "assistant",
    api: "openai-responses",
    provider: "openai",
    model: "gpt",
    content: [{ type: "text", text }],
    stopReason: "stop",
    timestamp,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    ...extra,
  }) as AgentMessage;

it("drops an inherited prefix that holds a quoted scheduler notice", () => {
  const notice = assistant("PAUSED_FLEET_JOB was paused.", 1_000, {
    api: "openclaw-transcript",
    provider: "openclaw",
    model: "delivery-mirror",
    openclawDeliveryMirror: { kind: "plugin-notice", pluginId: "cron", type: "system-notice" },
  });
  const inherited = [
    notice,
    user("Fix it", 2_000),
    ...Array.from({ length: 6 }, (_, index) => [
      user(`INHERITED_${index} ${"word ".repeat(2_000)}`, 3_000 + index * 2),
      assistant(`ANSWER_${index} ${"word ".repeat(2_000)}`, 3_001 + index * 2),
    ]).flat(),
  ];
  const own = [user("CHILD_REQUEST", 9_000), assistant("CHILD_ANSWER", 9_001)];
  const messages = projectCopiedForkMessages([...inherited, ...own], new WeakSet(inherited));
  const bounded = boundForkWorkingContext(
    messages,
    createCompactionRequestBudget({ contextWindow: 16_000, reserveTokens: 1_000 }),
    1_000,
    [...projectTranscriptForModel(messages)],
  );
  const text = JSON.stringify(bounded);
  expect(bounded.length).toBeLessThan(messages.length);
  expect(text).not.toContain("PAUSED_FLEET_JOB");
  expect(text).toContain("CHILD_REQUEST");
  expect(text).toContain("CHILD_ANSWER");
});
