import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { describe, expect, it } from "vitest";
import { readQaScenarioById } from "./scenario-catalog.js";
import { runLoadedScenarioFlow } from "./scenario-flow-runner.test-support.js";
import { subagentResultTurn } from "./subagent-result-fixture.js";

const childKey = "agent:qa:subagent:private-first";
const nonce = "QA-PARENT-PRIVATE-CHILD1-0123456789ABCDEF0123456789ABCDEF";
const media = "MEDIA:./qa-private-result.png";

function privateResult(result = `${nonce}\n${media}`, sessionKey = childKey) {
  return { title: "qa-terminal-private-first", result, sessionKey };
}

function user(content: string) {
  return { role: "user", content };
}

function replay(input: unknown[]) {
  const scenario = readQaScenarioById("subagent-completion-direct-fallback");
  const guarded = scenario.execution.flow?.steps[0]?.actions
    .map((action) => (isRecord(action) ? action.try : undefined))
    .find(isRecord);
  if (!Array.isArray(guarded?.actions)) {
    throw new Error("missing terminal scenario body");
  }
  const start = guarded.actions.findIndex(
    (action) => isRecord(action) && action.set === "privateCompletionProjection",
  );
  if (start < 0) {
    throw new Error("missing private completion projection");
  }
  return runLoadedScenarioFlow(scenario.id, {
    flow: {
      steps: [
        { name: "private completion request", actions: guarded.actions.slice(start, start + 2) },
      ],
    },
    api: { privateSpawns: [{}, { body: { input } }], privateRuns: [{ childSessionKey: childKey }] },
  });
}

describe("terminal private completion request", () => {
  it.each(["developer", "system", "user"])(
    "accepts one private result after %s runtime context",
    async (role) => {
      await expect(
        replay([
          {
            role,
            content: [
              {
                type: "input_text",
                text: "OpenClaw runtime context:\n## Active Subagents\nnone\nEnd OpenClaw runtime context.",
              },
            ],
          },
          user(subagentResultTurn(privateResult())),
        ]),
      ).resolves.toMatchObject({ status: "pass" });
    },
  );

  it.each([
    ["a missing nonce", [user(subagentResultTurn(privateResult(media)))]],
    ["a missing media reference", [user(subagentResultTurn(privateResult(nonce)))]],
    [
      "another child's result",
      [user(subagentResultTurn(privateResult(undefined, "agent:qa:subagent:other")))],
    ],
    [
      "a second result in the turn",
      [
        user(
          subagentResultTurn(privateResult(), {
            title: "qa-terminal-private-second",
            result: "QA-PARENT-PRIVATE-CHILD2-DONE",
          }),
        ),
      ],
    ],
    [
      "a previous turn's result",
      [
        user(subagentResultTurn(privateResult())),
        { role: "assistant", content: [{ type: "output_text", text: "Previous turn finished." }] },
        user("A different request"),
      ],
    ],
    ["an unmarked private result", [user(`${nonce}\n${media}`)]],
  ])("rejects %s", async (_name, input) => {
    await expect(replay(input)).rejects.toThrow("The parent did not read exactly one private");
  });
});
