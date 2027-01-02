import { expect, it } from "vitest";
import { subagentResultTurn } from "../../subagent-result-fixture.js";
import { streamText } from "./server.fixtures.test-support.js";
import { createMockServerTestHarness } from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();

it.each([
  ["visible", "QA-SUBAGENT-TERMINAL-VISIBLE-OK", "QA-SUBAGENT-TERMINAL-VISIBLE-OK"],
  ["fallback", "QA-SUBAGENT-TERMINAL-FALLBACK-OK", "QA-SUBAGENT-TERMINAL-FALLBACK-OK"],
  ["restart", "QA-SUBAGENT-TERMINAL-RESTART-OK", "QA-SUBAGENT-TERMINAL-RESTART-OK"],
  ["race", "QA-SUBAGENT-TERMINAL-RACE-OK", "QA-SUBAGENT-TERMINAL-RACE-OK"],
  ["silent", "(no output)", "QA-SUBAGENT-TERMINAL-SILENT-REPRESENTED"],
  ["empty", "(no output)", "The child run ended. Report its outcome to the requester."],
  ["private", "QA-PARENT-PRIVATE-CHILD2-DONE", "Private review complete."],
])("answers the %s result turn", async (terminalCase, result, answer) => {
  const server = await startMockServer();
  const stream = await streamText(
    server,
    subagentResultTurn({ title: `qa-terminal-${terminalCase}`, result }),
  );
  const completed = stream
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line): unknown => JSON.parse(line.slice(6)))
    .at(-1);
  expect(completed).toMatchObject({
    type: "response.completed",
    response: { status: "completed", output: [{ content: [{ text: answer }] }] },
  });
});
