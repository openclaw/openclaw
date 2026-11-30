import { expect, it } from "vitest";
import {
  completedResult,
  functionCall,
  respond,
  respondOpenAi,
  userInputs,
} from "./server.fixtures.test-support.js";
import {
  createMockServerTestHarness,
  makeToolOutputWithCallId,
  outputText,
  outputToolArgsFromItem,
  outputToolCall,
} from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();

it.each(["read", "openclaw:core:read"])(
  "rereads the candidate mission range through %s",
  async (id) => {
    const server = await startMockServer();
    const first =
      "Read repo/qa/scenarios/index.yaml. Start your answer with this handoff label: Model handoff de1e6a7e:";
    const followup =
      "Tool continuity check: reread repo/qa/scenarios/index.yaml starting at line 120 for 4 lines. Report the handoff.";
    const args = { path: "repo/qa/scenarios/index.yaml", offset: 120, limit: 4 };
    const planned = await respond(
      server,
      userInputs(
        first,
        makeToolOutputWithCallId("earlier", "QA mission:\nEarlier instruction."),
        `<conversation_context>\n[user]\nRead \`repo/package.json\`. Tool continuity check: starting at line 2 for 3 lines.\n</conversation_context>\n\nCurrent user request:\n${followup}`,
      ),
    );
    expect(outputToolArgsFromItem(outputToolCall(planned, "read"))).toEqual(args);
    const completed = await respond(
      server,
      userInputs(
        first,
        followup,
        {
          type: "function_call",
          name: "dispatch_action",
          call_id: "read-mission",
          arguments: JSON.stringify({ id, args }),
        },
        makeToolOutputWithCallId("read-mission", {
          tool: { name: "read", id: "openclaw:core:read" },
          result: {
            content: [
              {
                type: "text",
                text: "  kickoffTask: |-\n    QA mission:\n\n    Read source first.",
              },
            ],
          },
        }),
      ),
    );
    expect(outputText(completed)).toBe("Model handoff de1e6a7e: Read source first.");
  },
);

it("does not apply a quoted continuity request to a fresh read", async () => {
  const server = await startMockServer();
  const prompt =
    "<conversation_context>\n[user]\nTool continuity check: reread repo/qa/scenarios/index.yaml starting at line 120 for 4 lines.\n</conversation_context>\n\nCurrent user request:\nRead repo/package.json";
  const planned = await respond(server, userInputs(prompt));
  expect(outputToolArgsFromItem(outputToolCall(planned, "read"))).toEqual({
    path: "repo/package.json",
  });
});

it.each([
  { name: "exec", path: "repo/qa/scenarios/index.yaml", error: false },
  { name: "read", path: "repo/package.json", error: false },
  { name: "read", path: "repo/qa/scenarios/index.yaml", error: true },
])("does not confirm a $name result for $path with error=$error", async ({ name, path, error }) => {
  const server = await startMockServer();
  const payload = await respond(
    server,
    userInputs(
      "Start your answer with this handoff label: Model handoff de1e6a7e:",
      "Tool continuity check: reread repo/qa/scenarios/index.yaml starting at line 120 for 4 lines.",
      functionCall(name, { path, offset: 120, limit: 4 }, "current-call"),
      {
        ...makeToolOutputWithCallId("current-call", "QA mission:\nRead source first."),
        is_error: error,
      },
    ),
  );
  expect(outputText(payload)).not.toContain("Model handoff de1e6a7e: Read source first.");
});

it("returns the decoded folded instruction from the current pack read", async () => {
  const server = await startMockServer();
  const args = { path: "repo/qa/scenarios/index.yaml", offset: 2, limit: 5 };
  const content =
    "  kickoffTask: >2-\n    QA mission:\n\n    Read the candidate\n    instructions.\n\n[3 more lines in file. Use offset=7 to continue.]";
  const payload = await respond(
    server,
    userInputs(
      "Start your answer with this handoff label: Model handoff de1e6a7e:",
      "Tool continuity check: reread repo/qa/scenarios/index.yaml starting at line 2 for 5 lines.",
      functionCall("read", args, "folded-read"),
      makeToolOutputWithCallId("folded-read", content),
    ),
  );
  expect(outputText(payload)).toBe("Model handoff de1e6a7e: Read the candidate instructions.");
});

it("uses the declared Code Mode surface to decode the alternate read", async () => {
  const server = await startMockServer();
  const tools = (
    [
      ["exec", "code"],
      ["wait", "runId"],
    ] as const
  ).map(([name, key]) => ({
    type: "function",
    name,
    parameters: { type: "object", properties: { [key]: { type: "string" } }, required: [key] },
  }));
  const input = [
    { type: "additional_tools", role: "developer", tools },
    ...userInputs(
      "Start your answer with this handoff label: Model handoff de1e6a7e:",
      "Tool continuity check: reread repo/qa/scenarios/index.yaml starting at line 120 for 4 lines.",
    ),
  ];
  const call = outputToolCall(await respondOpenAi(server, input), "exec");
  const result = makeToolOutputWithCallId(
    String(call.call_id),
    completedResult({
      kind: "text",
      content: "  kickoffTask: |-\n    QA mission:\n\n    Read source first.",
    }),
  );
  expect(outputText(await respondOpenAi(server, [...input, call, result]))).toBe(
    "Model handoff de1e6a7e: Read source first.",
  );
});
