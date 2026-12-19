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
    for (const id of ["a", "b", "c"]) {
      projector.recordDynamicToolCall({ callId: id, tool: "lookup", arguments: {} });
      projector.recordDynamicToolResult({
        callId: id,
        tool: "lookup",
        success: id !== "b",
        contentItems: [],
      });
    }
    await fixture.notify(projector, "rawResponseItem/completed", {
      item: {
        type: "custom_tool_call",
        call_id: "outer",
        name: "exec",
        input: "text(await tools.lookup({}))",
      },
    });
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
      ["tool:a", "running"],
      ["tool:a", "done"],
      ["tool:b", "running"],
      ["tool:b", "failed"],
      ["tool:c", "running"],
      ["tool:c", "done"],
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
    expect(
      onToolResult.mock.calls.map(([p]) => [p.channelData?.openclawToolProgressId, p.text]),
    ).toEqual([["tool:detail", expect.stringContaining("separate cell diagnostic")]]);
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
    expect(texts.filter((text) => text.includes("Script completed"))).toHaveLength(1);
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
