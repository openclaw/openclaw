import { codeModeScriptUsesTools } from "./event-projector-code-mode.js";
import * as fixture from "./event-projector.compact.test-support.js";
import {
  describe,
  registerCodexEventProjectorTestLifecycle,
  expect,
  it,
  createProjector,
  createParams,
  vi,
} from "./event-projector.test-harness.js";
import * as h from "./event-projector.test-harness.js";
import {
  createTranscriptMirrorTestHarness,
  readMirrorMessages,
} from "./transcript-mirror.test-harness.js";

function execOutput(callId: string, error: string) {
  return {
    type: "custom_tool_call_output",
    call_id: callId,
    output: ["Script failed\nWall time 6.0 seconds\nOutput:\n", error].map((text) => ({
      type: "input_text",
      text,
    })),
  };
}

registerCodexEventProjectorTestLifecycle();

describe("Codex Code Mode transcript projection", () => {
  it("groups identified subtools without reporting their successful exec transport as a fourth tool", async () => {
    const onToolResult = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      messageChannel: "matrix",
      groupedToolProgress: true,
      verboseLevel: "on",
      onToolResult,
    });
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: {
        type: "custom_tool_call",
        call_id: "outer",
        name: "exec",
        input: "text(await tools.lookup({}))",
      },
    });
    for (const id of [nestedId(0), nestedId(1), nestedId(2)]) {
      projector.recordDynamicToolCall({ callId: id, tool: "lookup", arguments: {} });
      projector.recordDynamicToolResult({
        callId: id,
        tool: "lookup",
        success: id !== nestedId(1),
        contentItems: [],
      });
    }
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: {
        type: "custom_tool_call_output",
        call_id: "outer",
        output: [
          { type: "input_text", text: "Script completed\nWall time 1.0 seconds\nOutput:\n" },
        ],
      },
    });
    expect(
      onToolResult.mock.calls.map(([p]) => [
        p.channelData?.openclawToolProgressId,
        p.channelData?.openclawToolActivity?.outcome,
      ]),
    ).toEqual([
      [`tool:${nestedId(0)}`, "running"],
      [`tool:${nestedId(0)}`, "done"],
      [`tool:${nestedId(1)}`, "running"],
      [`tool:${nestedId(1)}`, "failed"],
      [`tool:${nestedId(2)}`, "running"],
      [`tool:${nestedId(2)}`, "done"],
    ]);
    expect(fixture.result(projector).messagesSnapshot).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: "outer" }),
    );
  });
  it.each([
    { verboseLevel: "off", groupedToolProgress: true, statuses: [], output: false },
    {
      verboseLevel: "full",
      groupedToolProgress: true,
      statuses: ["running", "failed"],
      output: true,
    },
    { verboseLevel: "on", groupedToolProgress: false, statuses: [undefined], output: false },
  ] as const)(
    "retains ordinary policy and diagnostics: $verboseLevel, grouped $groupedToolProgress",
    async ({ verboseLevel, groupedToolProgress, statuses, output }) => {
      const onToolResult = vi.fn();
      const projector = await createProjector({
        ...(await createParams()),
        messageChannel: groupedToolProgress ? "matrix" : "telegram",
        verboseLevel,
        groupedToolProgress,
        onToolResult,
      });
      projector.recordDynamicToolCall({ callId: "f", tool: "lookup", arguments: {} });
      projector.recordDynamicToolResult({
        callId: "f",
        tool: "lookup",
        success: false,
        contentItems: [{ type: "inputText", text: "unique lookup diagnostic" }],
      });
      const payloads = onToolResult.mock.calls.map(([p]) => p);
      expect(
        payloads.filter((p) => !p.isError).map((p) => p.channelData?.openclawToolActivity?.outcome),
      ).toEqual(statuses);
      expect(
        payloads.some(
          (p) =>
            p.isError &&
            !p.channelData?.openclawToolActivity &&
            p.text.includes("unique lookup diagnostic"),
        ),
      ).toBe(output);
    },
  );

  it("retains failed or unrecognized code-mode envelopes rather than swallowing diagnostics", async () => {
    const onToolResult = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      messageChannel: "matrix",
      verboseLevel: "full",
      groupedToolProgress: true,
      onToolResult,
    });
    for (const [id, body] of [
      ["one", "Script failed\nWall time 0.0 seconds\nOutput:\nunique rejection"],
      ["two", "unrecognized runtime diagnostic"],
    ]) {
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: { type: "custom_tool_call", call_id: id, name: "exec", input: "unknown()" },
      });
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: { type: "custom_tool_call_output", call_id: id, output: body },
      });
    }
    const outputs = onToolResult.mock.calls.map(([p]) => p);
    expect(
      outputs.map((p) => p.channelData?.openclawToolActivity?.outcome).filter(Boolean),
    ).toEqual(["running", "failed", "running", "unknown"]);
    expect(outputs.filter((p) => !p.channelData?.openclawToolActivity).map((p) => p.text)).toEqual([
      expect.stringContaining("unique rejection"),
      expect.stringContaining("unrecognized runtime diagnostic"),
    ]);
  });

  it("in full mode skips only empty cell envelopes and keeps original diagnostic output", async () => {
    const onToolResult = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      messageChannel: "matrix",
      verboseLevel: "full",
      groupedToolProgress: true,
      onToolResult,
    });
    for (const [id, text] of [
      ["empty", ""],
      ["detail", "separate cell diagnostic"],
    ]) {
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: { type: "custom_tool_call", call_id: id, name: "exec", input: "text(0)" },
      });
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: {
          type: "custom_tool_call_output",
          call_id: id,
          output: "Script completed\nWall time 0.1 seconds\nOutput:\n" + text,
        },
      });
    }
    const payloads = onToolResult.mock.calls.map(([p]) => p);
    expect(
      payloads
        .filter((p) => p.channelData?.openclawToolActivity)
        .map((p) => [
          p.channelData?.openclawToolProgressId,
          p.channelData?.openclawToolActivity?.outcome,
        ]),
    ).toEqual([
      ["tool:empty", "running"],
      ["tool:empty", "done"],
      ["tool:detail", "running"],
      ["tool:detail", "done"],
    ]);
    expect(payloads.map((p) => p.text).join("\n")).toContain("separate cell diagnostic");
  });

  it("ignores local data named tools when classifying standalone cells", () => {
    expect(codeModeScriptUsesTools("const summary = { tools: 3 }; text(summary.tools);")).toBe(
      false,
    );
    expect(codeModeScriptUsesTools("const summary = { tools }; text(summary.tools);")).toBe(true);
    expect(codeModeScriptUsesTools("const summary = { [tools]: 3 }; text(summary);")).toBe(true);
    expect(codeModeScriptUsesTools("text(await tools.lookup({}))")).toBe(true);
    expect(
      codeModeScriptUsesTools(
        "function count(tools) { return tools.count; } text(count({ count: 3 }));",
      ),
    ).toBe(false);
    expect(
      codeModeScriptUsesTools(
        "function count(tools) { return tools.count; } text(await tools.lookup({}));",
      ),
    ).toBe(true);
  });

  it("reports standalone cells whose only tools name is local data", async () => {
    const onToolResult = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      messageChannel: "matrix",
      verboseLevel: "on",
      groupedToolProgress: true,
      onToolResult,
    });
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: {
        type: "custom_tool_call",
        call_id: "standalone-local-tools",
        name: "exec",
        input: "const summary = { tools: 3 }; text(summary.tools);",
      },
    });
    expect(
      onToolResult.mock.calls.map(([p]) => [
        p.channelData?.openclawToolProgressId,
        p.channelData?.openclawToolActivity?.outcome,
      ]),
    ).toEqual([["tool:standalone-local-tools", "running"]]);
  });

  it("associates re-yielding Wait updates with the original Exec cell", async () => {
    const onToolResult = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      messageChannel: "matrix",
      verboseLevel: "on",
      groupedToolProgress: true,
      onToolResult,
    });
    const yielded = [
      {
        type: "input_text",
        text: "Script running with cell ID 7\nWall time 10.0 seconds\nOutput:\n",
      },
    ];
    await startCell(projector, "call_first");
    runShell(projector, nestedId(0), "printf late");
    await raw(projector, {
      type: "custom_tool_call_output",
      call_id: "call_first",
      output: yielded,
    });
    await raw(projector, {
      type: "function_call",
      call_id: "call_wait",
      name: "wait",
      arguments: JSON.stringify({ cell_id: "7" }),
    });
    await raw(projector, {
      type: "function_call_output",
      call_id: "call_wait",
      output: yielded,
    });
    expect(
      onToolResult.mock.calls.some(
        ([p]) => p.channelData?.openclawToolProgressId === "tool:call_wait",
      ),
    ).toBe(false);
  });

  it.each(["completed", "failed"] as const)(
    "settles a yielded standalone Exec notice under its original ID when Wait %ss",
    async (status) => {
      const onToolResult = vi.fn();
      const projector = await createProjector({
        ...(await createParams()),
        messageChannel: "matrix",
        verboseLevel: "on",
        groupedToolProgress: true,
        onToolResult,
      });
      const yielded = [
        {
          type: "input_text",
          text: "Script running with cell ID 7\nWall time 10.0 seconds\nOutput:\n",
        },
      ];
      await raw(projector, {
        type: "custom_tool_call",
        call_id: "call_yield",
        name: "exec",
        input: "text(0)",
      });
      await raw(projector, {
        type: "custom_tool_call_output",
        call_id: "call_yield",
        output: yielded,
      });
      expect(
        onToolResult.mock.calls.map(([p]) => [
          p.channelData?.openclawToolProgressId,
          p.channelData?.openclawToolActivity?.outcome,
        ]),
      ).toEqual([["tool:call_yield", "running"]]);
      await raw(projector, {
        type: "function_call",
        call_id: "call_wait",
        name: "wait",
        arguments: JSON.stringify({ cell_id: "7" }),
      });
      await raw(projector, {
        type: "function_call_output",
        call_id: "call_wait",
        output: cellOutput(status),
      });
      expect(
        onToolResult.mock.calls.map(([p]) => [
          p.channelData?.openclawToolProgressId,
          p.channelData?.openclawToolActivity?.outcome,
        ]),
      ).toEqual([
        ["tool:call_yield", "running"],
        ["tool:call_yield", status === "failed" ? "failed" : "done"],
      ]);
      expect(fixture.result(projector).messagesSnapshot).toContainEqual(
        expect.objectContaining({ role: "toolResult", toolCallId: "call_wait" }),
      );
    },
  );

  it("reports standalone Code Mode cells while they run before any result arrives", async () => {
    const onToolResult = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      messageChannel: "matrix",
      verboseLevel: "on",
      groupedToolProgress: true,
      onToolResult,
    });
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: {
        type: "custom_tool_call",
        call_id: "standalone-running",
        name: "exec",
        input: "text(1 + 1)",
      },
    });
    expect(
      onToolResult.mock.calls.map(([p]) => [
        p.channelData?.openclawToolProgressId,
        p.channelData?.openclawToolActivity?.outcome,
      ]),
    ).toEqual([["tool:standalone-running", "running"]]);
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: {
        type: "custom_tool_call_output",
        call_id: "standalone-running",
        output: "Script completed\nWall time 0.1 seconds\nOutput:\n2",
      },
    });
    expect(
      onToolResult.mock.calls.map(([p]) => [
        p.channelData?.openclawToolProgressId,
        p.channelData?.openclawToolActivity?.outcome,
      ]),
    ).toEqual([
      ["tool:standalone-running", "running"],
      ["tool:standalone-running", "done"],
    ]);
  });

  it("recognizes the supported cell-overhead timing suffix in wrapper envelopes", async () => {
    const onToolResult = vi.fn();
    const projector = await createProjector({
      ...(await createParams()),
      messageChannel: "matrix",
      verboseLevel: "full",
      groupedToolProgress: true,
      onToolResult,
    });
    const overheadHeader =
      "\nWall time 1.250 seconds (code-mode 0.750 seconds; overhead 0.500 seconds)\nOutput:\n";
    const signedHeader =
      "\nWall time 1.250 seconds (code-mode 1.251 seconds; overhead -0.001 seconds)\nOutput:\n";
    for (const id of ["signed-empty", "signed-failed"]) {
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: { type: "custom_tool_call", call_id: id, name: "exec", input: "text(0)" },
      });
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: {
          type: "custom_tool_call_output",
          call_id: id,
          output:
            (id === "signed-failed" ? "Script failed" : "Script completed") +
            signedHeader +
            (id === "signed-failed" ? "signed overhead failure" : ""),
        },
      });
    }
    for (const [id, text] of [
      ["empty", "Script completed" + overheadHeader],
      ["detail", "Script completed" + overheadHeader + "overhead diagnostic"],
      ["failed", "Script failed" + overheadHeader + "overhead failure"],
    ]) {
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: { type: "custom_tool_call", call_id: id, name: "exec", input: "text(0)" },
      });
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: { type: "custom_tool_call_output", call_id: id, output: text },
      });
    }
    const outputs = onToolResult.mock.calls.map(([p]) => p);
    const texts = outputs.map((p) => p.text);
    expect(texts.some((text) => text.includes("overhead diagnostic"))).toBe(true);
    expect(texts.some((text) => text.includes("overhead failure"))).toBe(true);
    expect(texts.filter((text) => text.includes("Script completed"))).toHaveLength(3);
    expect(texts.some((text) => text.includes("signed overhead failure"))).toBe(true);
    expect(outputs.find((p) => p.text.includes("overhead failure"))?.isError).toBe(true);
    expect(outputs.find((p) => p.text.includes("signed overhead failure"))?.isError).toBe(true);
  });

  it("keeps the canonical apply_patch item when it fails", async () => {
    const projector = await createProjector();
    const outerCallId = "code-mode-patch-exec";
    const nativeCallId = "code-mode-patch-file-change";
    const patchInput =
      "*** Begin Patch\n*** Add File: runtime-tool-fixture-patch.txt\n+runtime patch\n*** End Patch\n";

    await fixture.notify(projector, "rawResponseItem/completed", {
      item: {
        type: "custom_tool_call",
        call_id: outerCallId,
        name: "exec",
        input: `const result = await tools.apply_patch(${JSON.stringify(patchInput)});\ntext(result);\n`,
      },
    });
    await fixture.complete(projector, {
      type: "fileChange",
      id: nativeCallId,
      changes: [{ path: "runtime-tool-fixture-patch.txt", kind: { type: "add" } }],
      status: "failed",
    });
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: execOutput(outerCallId, "Script error: patch failed"),
    });

    const result = fixture.result(projector);
    const patchCalls = result.messagesSnapshot.flatMap((message) => {
      if (message.role !== "assistant" || !Array.isArray(message.content)) {
        return [];
      }
      return message.content.filter(
        (block) => block.type === "toolCall" && "name" in block && block.name === "apply_patch",
      );
    });
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toMatchObject({ id: nativeCallId, name: "apply_patch" });
    expect(
      result.messagesSnapshot.filter(
        (message) => message.role === "toolResult" && message.toolName === "apply_patch",
      ),
    ).toEqual([expect.objectContaining({ toolCallId: nativeCallId, isError: true })]);
    expect(result.messagesSnapshot).toContainEqual(
      expect.objectContaining({
        role: "toolResult",
        toolCallId: outerCallId,
        toolName: "exec",
        __openclaw: expect.objectContaining({
          toolOutput: { source: "provider-response", modelInput: "unverified" },
        }),
      }),
    );
    expect(result.toolMetas).toEqual([
      expect.objectContaining({ toolName: "apply_patch", isError: true }),
    ]);
  });

  it.each(["code-mode", "custom", "function"] as const)(
    "retains a rejected %s patch in counts after a successful retry",
    async (mode) => {
      const projector = await createProjector();
      const callId = "rejected-patch";
      const input = "*** Begin Patch\n*** Add File: example.txt\ninvalid hunk\n*** End Patch";
      const rejection = "apply_patch verification failed: invalid hunk at line 3";
      await fixture.notify(projector, "rawResponseItem/completed", {
        item: {
          type: mode === "function" ? "function_call" : "custom_tool_call",
          call_id: callId,
          name: mode === "code-mode" ? "exec" : "apply_patch",
          ...(mode === "function"
            ? { arguments: JSON.stringify({ input }) }
            : {
                input:
                  mode === "code-mode"
                    ? `text(await tools.apply_patch(${JSON.stringify(input)}));`
                    : input,
              }),
        },
      });
      const output =
        mode === "code-mode"
          ? execOutput(callId, `Script error: ${rejection}`)
          : {
              type: mode === "function" ? "function_call_output" : "custom_tool_call_output",
              call_id: callId,
              output: rejection,
            };
      await fixture.notify(projector, "rawResponseItem/completed", { item: output });
      await fixture.notify(projector, "rawResponseItem/completed", { item: output });
      await fixture.complete(projector, {
        type: "fileChange",
        id: "corrected-patch",
        changes: [{ path: "example.txt", kind: { type: "add" } }],
        status: "completed",
      });

      const result = fixture.result(projector);
      expect(result.toolMetas).toEqual([
        expect.objectContaining({ toolName: "apply_patch", isError: true }),
        expect.objectContaining({ toolName: "apply_patch", isError: false }),
      ]);
      expect(
        result.messagesSnapshot.filter(
          (message) => message.role === "toolResult" && message.toolCallId === callId,
        ),
      ).toEqual([expect.objectContaining({ toolName: "apply_patch", isError: true })]);
      expect(result.lastToolError).toBeUndefined();
    },
  );

  it.each([
    {
      label: "a mismatched input variable",
      source: 'const args = {cmd: "exit 1"}; text(await tools.exec_command(other));',
    },
    {
      label: "a command template interpolation",
      source: "text(await tools.exec_command({cmd: `exit ${code}`}));",
    },
    {
      label: "a prototype setter",
      source: 'text(await tools.exec_command({__proto__: null, cmd: "exit 1"}));',
    },
  ])("keeps $label as an outer exec", async ({ source }) => {
    const projector = await createProjector();
    const callId = "not-an-isolated-code-mode-patch";

    await fixture.notify(projector, "rawResponseItem/completed", {
      item: { type: "custom_tool_call", call_id: callId, name: "exec", input: source },
    });
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: execOutput(
        callId,
        "Script error:\npatch rejected: writing outside of the project; rejected by user approval settings",
      ),
    });

    const result = fixture.result(projector);
    expect(result.messagesSnapshot.filter((message) => message.role === "toolResult")).toEqual([
      expect.objectContaining({ toolCallId: callId, toolName: "exec", isError: true }),
    ]);
  });
});

const { createSqliteMirrorTarget } = createTranscriptMirrorTestHarness();

type Projector = Awaited<ReturnType<typeof h.createProjector>>;
const CELL = "call_0123456789abcdef";
const nestedId = (n: number) => `exec-1111111${n}-2222-4333-8444-555555555555`;

function raw(projector: Projector, item: Record<string, unknown>) {
  return fixture.notify(projector, "rawResponseItem/completed", { item });
}

function cellOutput(status: "completed" | "failed", ...body: string[]) {
  return [`Script ${status}\nWall time 0.1 seconds\nOutput:\n`, ...body].map((text) => ({
    type: "input_text",
    text,
  }));
}

function runShell(projector: Projector, callId: string, command: string) {
  projector.recordDynamicToolCall({ callId, tool: "exec", arguments: { command } });
  projector.recordDynamicToolResult({
    callId,
    tool: "exec",
    success: true,
    contentItems: [{ type: "inputText", text: command.replace(/^printf /u, "") }],
  });
}

async function createMirroredProjector() {
  const target = await createSqliteMirrorTarget("codex-code-mode-");
  const projector = await h.createProjector({
    ...(await h.createParams()),
    ...target,
    sessionTarget: target,
  });
  return { projector, target };
}

const toolResults = (projector: Projector) =>
  fixture.result(projector).messagesSnapshot.filter((message) => message.role === "toolResult");

const toolCalls = (projector: Projector) =>
  fixture
    .result(projector)
    .messagesSnapshot.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((block) =>
            block.type === "toolCall"
              ? [{ id: block.id, name: block.name, parent: block.parentToolCallId }]
              : [],
          )
        : [],
    );

function startCell(projector: Projector, callId = CELL) {
  return raw(projector, {
    type: "custom_tool_call",
    call_id: callId,
    name: "exec",
    input: "text(await tools.openclaw_direct__exec({command: 'printf hello'}))",
  });
}

describe("Codex Code Mode nested OpenClaw tools", () => {
  it.each([
    { scenario: "one call", commands: ["printf hello"] },
    { scenario: "several calls", commands: ["printf a", "printf b"] },
  ])("nests $scenario under the cell that ran it", async ({ commands }) => {
    const { projector, target } = await createMirroredProjector();
    await startCell(projector);
    commands.forEach((command, index) => runShell(projector, nestedId(index), command));
    const output = cellOutput("completed", "hello");
    await raw(projector, { type: "custom_tool_call_output", call_id: CELL, output });
    await projector.transcriptCheckpoint.flush();

    expect(toolCalls(projector)).toEqual([
      { id: CELL, name: "exec", parent: undefined },
      ...commands.map((_, index) => ({ id: nestedId(index), name: "exec", parent: CELL })),
    ]);
    expect(toolResults(projector).map((message) => message.toolCallId)).toEqual([
      ...commands.map((_, index) => nestedId(index)),
      CELL,
    ]);
    expect((await readMirrorMessages(target)).at(-1)).toEqual({
      role: "toolResult",
      text: JSON.stringify(output, null, 2),
    });
  });

  it("leaves dynamic calls the model makes directly unlinked", async () => {
    const projector = await h.createProjector();
    await startCell(projector);
    runShell(projector, "call_direct", "printf hello");

    expect(toolCalls(projector).at(-1)).toEqual({
      id: "call_direct",
      name: "exec",
      parent: undefined,
    });
  });

  it("leaves nested calls unlinked when two cells are running", async () => {
    const projector = await h.createProjector();
    await startCell(projector, "call_first");
    await startCell(projector, "call_second");
    runShell(projector, nestedId(0), "printf hello");

    expect(toolCalls(projector).at(-1)).toEqual({
      id: nestedId(0),
      name: "exec",
      parent: undefined,
    });
  });

  it("keeps a yielded cell running until a wait settles it", async () => {
    const projector = await h.createProjector();
    const yielded = [
      {
        type: "input_text",
        text: "Script running with cell ID 7\nWall time 10.0 seconds\nOutput:\n",
      },
    ];
    await startCell(projector, "call_first");
    await raw(projector, {
      type: "custom_tool_call_output",
      call_id: "call_first",
      output: yielded,
    });
    await startCell(projector, "call_second");
    runShell(projector, nestedId(0), "printf late");
    await raw(projector, {
      type: "function_call",
      call_id: "call_wait",
      name: "wait",
      arguments: JSON.stringify({ cell_id: "7" }),
    });
    await raw(projector, {
      type: "function_call_output",
      call_id: "call_wait",
      output: cellOutput("completed"),
    });
    runShell(projector, nestedId(1), "printf hello");

    expect(toolCalls(projector).filter((call) => call.id.startsWith("exec-"))).toEqual([
      { id: nestedId(0), name: "exec", parent: undefined },
      { id: nestedId(1), name: "exec", parent: "call_second" },
    ]);
  });

  it.each(["sessions_yield", "message"])(
    "settles only pending scripts when %s releases the turn and keeps unrelated failures",
    async (tool) => {
      const projector = await h.createProjector();
      for (const id of ["first", "second", "late"]) {
        await startCell(projector, id);
      }
      const release = { callId: nestedId(0), tool, arguments: {} };
      projector.recordDynamicToolCall(release);
      projector.recordDynamicToolCall({ callId: nestedId(1), tool: "exec", arguments: {} });
      projector.recordDynamicToolResult({ ...release, success: true, contentItems: [] });
      projector.locallyReleasedCallId = release.callId;
      await raw(projector, {
        type: "custom_tool_call_output",
        call_id: "late",
        output: cellOutput("failed", "Script error"),
      });

      expect(toolCalls(projector)).toContainEqual({
        id: release.callId,
        name: release.tool,
        parent: undefined,
      });
      expect(toolResults(projector)).toMatchObject([
        { toolCallId: release.callId, isError: false },
        { toolCallId: "late", isError: true },
        ...["first", "second"].map((toolCallId) => ({
          toolCallId,
          details: { status: "interrupted", reason: tool },
          __openclaw: { toolOutput: { outcome: "unknown" } },
        })),
        { toolCallId: nestedId(1), isError: true, details: { reason: "missing_tool_result" } },
      ]);
    },
  );

  it("keeps the missing-result failure when the turn was not released locally", async () => {
    const projector = await h.createProjector();
    await startCell(projector);
    const reply = { callId: nestedId(0), tool: "message", arguments: {} };
    projector.recordDynamicToolCall(reply);
    projector.recordDynamicToolResult({ ...reply, success: true, contentItems: [] });

    const result = projector.buildResult(h.buildEmptyToolTelemetry());
    expect(result.terminal).toMatchObject({ kind: "failed" });
    expect(toolResults(projector)).toContainEqual(
      expect.objectContaining({ toolCallId: CELL, isError: true }),
    );
  });

  it("stops linking once the cell has returned", async () => {
    const projector = await h.createProjector();
    await startCell(projector);
    await raw(projector, {
      type: "custom_tool_call_output",
      call_id: CELL,
      output: cellOutput("completed"),
    });
    runShell(projector, nestedId(0), "printf hello");

    expect(toolCalls(projector).at(-1)).toEqual({
      id: nestedId(0),
      name: "exec",
      parent: undefined,
    });
  });

  it("does not make a script whose id looks nested its own parent", async () => {
    const projector = await h.createProjector();
    await startCell(projector, nestedId(9));
    runShell(projector, nestedId(0), "printf hello");

    expect(toolCalls(projector)).toEqual([
      { id: nestedId(9), name: "exec", parent: undefined },
      { id: nestedId(0), name: "exec", parent: nestedId(9) },
    ]);
  });

  it("saves a recognized wrapper before its native command when the turn stops", async () => {
    const projector = await h.createProjector();
    await raw(projector, {
      type: "custom_tool_call",
      call_id: CELL,
      name: "exec",
      input: 'text(await tools.exec_command({cmd: "sleep 600"}));',
    });
    await projector.handleNotification(h.pendingCommandStarted(nestedId(0)));
    await projector.handleNotification(h.turnWithStatus("interrupted"));

    expect(toolCalls(projector)).toEqual([
      { id: CELL, name: "exec", parent: undefined },
      { id: nestedId(0), name: "bash", parent: CELL },
    ]);
    expect(toolResults(projector)).toContainEqual(
      expect.objectContaining({ toolCallId: CELL, toolName: "exec", isError: true }),
    );
  });

  it("closes an interrupted cell whose nested call already ran", async () => {
    const projector = await h.createProjector();
    await startCell(projector);
    runShell(projector, nestedId(0), "printf hello");
    await projector.handleNotification(h.turnWithStatus("interrupted"));

    expect(toolResults(projector)).toEqual([
      expect.objectContaining({ toolCallId: nestedId(0), toolName: "exec", isError: false }),
      expect.objectContaining({ toolCallId: CELL, toolName: "exec", isError: true }),
    ]);
  });
});
