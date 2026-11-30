import { expect, it } from "vitest";
import {
  completedResult,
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

it("rereads the candidate mission range and reports a dispatched result", async () => {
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
      followup,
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
        arguments: JSON.stringify({ id: "read", args }),
      },
      makeToolOutputWithCallId("read-mission", {
        tool: { name: "read" },
        result: {
          content: [
            { type: "text", text: "  kickoffTask: |-\n    QA mission:\n\n    Read source first." },
          ],
        },
      }),
    ),
  );
  expect(outputText(completed)).toBe("Model handoff de1e6a7e: Read source first.");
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
