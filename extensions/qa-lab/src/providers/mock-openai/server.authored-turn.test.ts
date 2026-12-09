import { expect, it } from "vitest";
import { functionCall, respondOpenAi, userInputs } from "./server.fixtures.test-support.js";
import {
  createMockServerTestHarness,
  readDebugRequest,
  makeToolOutputWithCallId as toolResult,
  outputItems,
  outputText,
  outputToolArgsFromItem,
  outputToolCall,
} from "./server.test-harness.js";

const { startMockServer } = createMockServerTestHarness();
const missingPath = "qa-failed-terminal-missing-file.txt";

it("keeps the voice freeze checkpoint before the requested write", async () => {
  const server = await startMockServer();
  const prompt = "voice_custody_freeze=frozen-wake";
  const tools = ["read", "write"].map((name) => ({
    type: "function",
    name,
    parameters: { type: "object" },
  }));
  const first = await respondOpenAi(server, userInputs(prompt), { tools });
  const read = outputToolCall(first, "read");
  expect(outputToolArgsFromItem(read)).toEqual({ path: "QA_KICKOFF_TASK.md" });
  const next = await respondOpenAi(
    server,
    userInputs(prompt, read, toolResult(String(read.call_id), "QA mission loaded")),
    { tools },
  );
  expect(outputToolArgsFromItem(outputToolCall(next, "write"))).toEqual({
    path: "voice-custody-frozen-wake.txt",
    content: "frozen-wake\n",
  });
});

it.each([
  {
    tool: "voice_call",
    directive: "voice_custody_to=+15550001234",
    args: {
      action: "initiate_call",
      to: "+15550001234",
      message: "QA custody call",
      mode: "conversation",
    },
  },
  {
    tool: "write",
    directive: "voice_custody_marker=restricted-wake",
    args: {
      path: "voice-custody-restricted-wake.txt",
      content: "restricted-wake\n",
    },
  },
])(
  "offers the requested voice-custody $tool effect to the real tool gate",
  async ({ tool, directive, args }) => {
    const server = await startMockServer();
    const payload = await respondOpenAi(
      server,
      userInputs(`tool search qa check target=${tool} ${directive}`),
      { tools: [{ type: "function", name: tool, parameters: { type: "object" } }] },
    );
    expect(outputToolArgsFromItem(outputToolCall(payload, tool))).toEqual(args);
  },
);

function projected(history: string, request: string) {
  return `<conversation_context>\n${history}\n</conversation_context>\n\nCurrent user request:\n${request}`;
}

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

const stalledTurn =
  "[System] Your previous turn was interrupted. Continue the user's request from the transcript and any newer message. Reconcile pending actions before retrying; do not repeat completed work. Finish and verify the remaining work, or explain the blocker.";

// stalled-turn-recovery.ts -> transcript-followup-run.ts -> formatSystemTurnPrompt.
it("does not reissue a completed call after a producer-shaped stalled recovery", async () => {
  const server = await startMockServer();
  const payload = await respondOpenAi(
    server,
    userInputs(
      "tool search qa check target=ls. Call ls exactly once and then summarize.",
      { type: "function_call", name: "ls", call_id: "completed-ls", arguments: '{"path":"."}' },
      { type: "function_call_output", call_id: "completed-ls", output: "synthetic-result.txt" },
      stalledTurn,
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
    functionCall("read", { path: missingPath }, "missing-read"),
    toolResult("missing-read", `ENOENT: ${missingPath}`),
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

it("reads the missing file after an unrelated compaction request", async () => {
  const server = await startMockServer();
  const response = await respondOpenAi(
    server,
    userInputs(
      "Compaction retry mutating tool check.",
      "Failed tool terminal recovery QA check: read the missing file.",
    ),
    {
      tools: ["read", "write"].map((name) => ({
        type: "function",
        name,
        parameters: { type: "object" },
      })),
    },
  );
  expect(outputToolArgsFromItem(outputToolCall(response, "read"))).toEqual({
    path: "qa-failed-terminal-missing-file.txt",
  });
});

const imageRequest = "/tool image_generate action=generate prompt=lighthouse";
const imageHistory = `[user]\n${imageRequest}`;
const imageFailure = JSON.stringify({
  status: "error",
  tool: "image_generate",
  error: "The provider failed before generating an image.",
});
const imageTool = { type: "function", name: "image_generate", parameters: { type: "object" } };
const malformedRetry =
  "You wrote a tool call as text, so nothing ran for that call. Continue from the current state and call the tool natively through the tool interface.";

it.each([
  [
    "stalled timetable request",
    false,
    [imageRequest, "Continue with the ferry timetable summary.", stalledTurn],
  ],
  [
    "delivered image",
    false,
    [
      projected(
        `${imageHistory}\n\n[assistant]\nI generated and delivered the lighthouse image.`,
        "Continue.",
      ),
    ],
  ],
  [
    "projected progress",
    true,
    [projected(`${imageHistory}\n\n[assistant]\nI am preparing the image prompt.`, "Continue.")],
  ],
  ["explicit resume", true, [imageRequest, "Continue from where you left off."]],
  ["compaction continuation", true, [imageRequest, "Continue after compaction."]],
  [
    "unexecuted call",
    true,
    [
      imageRequest,
      { role: "assistant", content: "I attached the reference image.\nMEDIA:/tmp/reference.png" },
      malformedRetry,
    ],
  ],
  [
    "failed image retry",
    true,
    [
      projected(
        `${imageHistory}\n\n[toolResult]\ntool result: img-1 (image_generate)\n${imageFailure}`,
        "Retry.",
      ),
    ],
  ],
] as const)("selects the image task for %s", async (_label, expectsImage, input) => {
  const server = await startMockServer();
  const response = await respondOpenAi(server, userInputs(...input), { tools: [imageTool] });
  expect(
    outputItems(response).some(
      (item) => item.type === "function_call" && item.name === "image_generate",
    ),
  ).toBe(expectsImage);
});

const readTask =
  "Failed tool terminal recovery QA check: read the missing file, then respond with exact marker: `READ-END`.";
const missingReadError = `ENOENT: no such file or directory, open ${missingPath}`;
const readDiagnostic = `File not found: /workspace/${missingPath}.`;
const workerFrame = "\n    at run (openclaw-code-mode:user.js:1:8)";
const failedExec = (error: string) => JSON.stringify({ status: "failed", error });
const readHistory = `[user]\n${readTask}`;

it.each([missingPath, "setup.txt"])("recovers a linked read of %s", async (path) => {
  const server = await startMockServer();
  const input = userInputs(
    readTask,
    functionCall("read", { path }, "read-1"),
    toolResult("read-1", `ENOENT: no such file or directory, open ${path}`),
    stalledTurn,
  );
  const response = await respondOpenAi(server, input);
  if (path === missingPath) {
    expect(outputText(response)).toBe("The requested file could not be read: ENOENT. READ-END");
  } else {
    expect(outputToolArgsFromItem(outputToolCall(response, "read"))).toEqual({ path: missingPath });
  }
});

it.each([
  ["read", "file contents", "BUG-TOOL-DID-NOT-FAIL"],
  ["read", "EACCES: permission denied", "The requested file could not be read: EACCES. READ-END"],
  // dispatch_action returns the target's own output.
  ["dispatch_action", readDiagnostic, "The requested file could not be read: ENOENT. READ-END"],
])("uses the latest %s receipt during recovery: %s", async (wireTool, output, expected) => {
  const server = await startMockServer();
  const retry = outputToolCall(
    await respondOpenAi(server, readTask, { tools: [{ type: "function", name: wireTool }] }),
    wireTool,
  );
  if (typeof retry.call_id !== "string") {
    throw new Error("Expected read retry call ID");
  }
  const history = [
    readHistory,
    `[toolResult]\ntool result: initial (read)\n${missingReadError}`,
    "[user]\nRetry.",
    `[toolResult]\ntool result: ${retry.call_id} (${wireTool})\n${output}`,
  ].join("\n\n");
  const response = await respondOpenAi(server, userInputs(projected(history, stalledTurn)));
  expect(outputText(response)).toBe(expected);
});

it.each([
  [
    "native exec failure",
    "exec",
    JSON.stringify([
      { type: "input_text", text: "Script failed\nWall time 6.0 seconds\nOutput:\n" },
      { type: "input_text", text: `Script error: Error: ${readDiagnostic}${workerFrame}` },
    ]),
    false,
  ],
  ["requested file", "read", missingReadError, false],
  ["unrelated file", "read", "ENOENT: no such file or directory, open setup.txt", true],
  ["quoted error in file contents", "read", `Previous run: ${readDiagnostic}`, true],
  [
    "successful structured read",
    "read",
    JSON.stringify({ status: "completed", value: missingReadError }),
    true,
  ],
  [
    "failed exec with underlying filesystem cause",
    "exec",
    failedExec(
      `Error: ${readDiagnostic} | ENOENT: no such file or directory, stat '/workspace/${missingPath}' | ENOENT${workerFrame}`,
    ),
    false,
  ],
  ["multiline path", "exec", failedExec(`Error: ${readDiagnostic}\nnotes.${workerFrame}`), true],
  [
    "read-tool suggestion",
    "read",
    `File not found: /workspace/setup.txt. Did you mean: ${missingPath}, setup.md?`,
    true,
  ],
] as const)("recovers a projected %s", async (_label, tool, error, needsRead) => {
  const server = await startMockServer();
  const history = `${readHistory}\n\n[toolResult]\ntool result: read-1 (${tool})\n${error}`;
  const response = await respondOpenAi(server, userInputs(projected(history, stalledTurn)));
  if (needsRead) {
    expect(outputToolArgsFromItem(outputToolCall(response, "read"))).toEqual({ path: missingPath });
  } else {
    expect(outputText(response)).toBe("The requested file could not be read: ENOENT. READ-END");
  }
});
