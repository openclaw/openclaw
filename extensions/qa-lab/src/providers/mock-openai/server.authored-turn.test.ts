import { expect, it } from "vitest";
import { respondOpenAi, userInputs } from "./server.fixtures.test-support.js";
import {
  createMockServerTestHarness,
  readDebugRequest,
  outputItems,
  outputText,
  outputToolArgsFromItem,
  outputToolCall,
} from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();

it.each([
  {
    tool: "ls",
    prompt:
      'tool search qa failure target=ls. Call ls exactly once with path="runtime-tool-fixture-missing-directory" to exercise the missing-directory failure. Do not create the directory or retry.',
    args: { path: "runtime-tool-fixture-missing-directory" },
  },
  {
    tool: "sessions_spawn",
    prompt:
      'QA routing marker: tool search qa failure target=sessions_spawn. Call sessions_spawn directly exactly once with task="". Do not repair, omit, replace, or retry the empty task. Do not call tool_search. Summarize the actual rejection.',
    args: { task: "" },
  },
])(
  "plans the new invalid $tool call despite older output and negated retry",
  async ({ tool, prompt, args }) => {
    const server = await startMockServer();
    const payload = await respondOpenAi(
      server,
      userInputs(
        "Read the setup file.",
        { type: "function_call", name: "read", call_id: "setup-read", arguments: "{}" },
        { type: "function_call_output", call_id: "setup-read", output: "Setup is complete." },
        `<conversation_context>
[user]
Continue the earlier task.
</conversation_context>

Current user request:
${prompt}`,
      ),
      { tools: [{ type: "function", name: tool, parameters: { type: "object" } }] },
    );
    expect(outputToolArgsFromItem(outputToolCall(payload, tool))).toEqual(args);
  },
);

// stalled-turn-recovery.ts -> transcript-followup-run.ts -> formatSystemTurnPrompt.
it("does not reissue a completed call after a producer-shaped stalled recovery", async () => {
  const server = await startMockServer();
  const payload = await respondOpenAi(
    server,
    userInputs(
      "tool search qa check target=ls. Call ls exactly once and then summarize.",
      { type: "function_call", name: "ls", call_id: "completed-ls", arguments: '{"path":"."}' },
      { type: "function_call_output", call_id: "completed-ls", output: "synthetic-result.txt" },
      "[System] Your previous turn was interrupted. Continue the user's request from the transcript and any newer message. Reconcile pending actions before retrying; do not repeat completed work. Finish and verify the remaining work, or explain the blocker.",
    ),
    { tools: [{ type: "function", name: "ls", parameters: { type: "object" } }] },
  );
  expect(outputItems(payload)).not.toContainEqual(
    expect.objectContaining({ type: "function_call" }),
  );
  expect(outputText(payload)).toContain("synthetic-result.txt");
});

it("keeps a failed read tied to its own marker and tool result", async () => {
  const server = await startMockServer();
  const failedTurn = userInputs(
    `<conversation_context>
[user]
Reply with exact marker: \`OLD-MARKER\`.
</conversation_context>

Current user request:
Failed tool terminal recovery QA check: read the missing file, then respond with exact marker: CURRENT-MARKER.`,
    {
      type: "function_call",
      name: "read",
      call_id: "missing-read",
      arguments: '{"path":"missing.txt"}',
    },
    { type: "function_call_output", call_id: "missing-read", output: "ENOENT: missing.txt" },
  );
  const expected = "The requested file could not be read: ENOENT. CURRENT-MARKER";
  const answer = await respondOpenAi(server, failedTurn);
  expect(outputText(answer)).toBe(expected);
  expect((await readDebugRequest(server)).toolOutputCallId).toBe("missing-read");
});

it("does not revive a finished image request after a different authored task", async () => {
  const server = await startMockServer();
  const response = await respondOpenAi(
    server,
    userInputs(
      "/tool image_generate action=generate prompt=lighthouse",
      "Summarize the ferry timetable.",
      "Continue with the QA scenario plan and report worked, failed, and blocked items.",
    ),
    { tools: [{ type: "function", name: "image_generate", parameters: { type: "object" } }] },
  );
  expect(outputItems(response)).not.toContainEqual(
    expect.objectContaining({ type: "function_call", name: "image_generate" }),
  );
});

it("does not replay a tool-search instruction from a previous request", async () => {
  const server = await startMockServer();
  const payload = await respondOpenAi(
    server,
    userInputs(
      "Tool search QA check target=ls. List the workspace files.",
      "Reply with only this exact marker: `CURRENT-REQUEST-OK`.",
    ),
    { tools: [{ type: "function", name: "ls", parameters: { type: "object" } }] },
  );
  expect(outputText(payload)).toBe("CURRENT-REQUEST-OK");
});
