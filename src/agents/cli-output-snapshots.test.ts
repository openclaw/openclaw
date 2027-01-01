import { describe, expect, it } from "vitest";
import {
  createClaudeParser,
  claudeMessageStart,
  claudeStopHookFeedback,
  claudeStreamEvent,
  claudeTextDelta,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";

function claudePartialSnapshot(id: string, content: unknown[]) {
  return { type: "assistant", message: { id, content, stop_reason: null } };
}

describe("Claude CLI assistant snapshots", () => {
  it.each([
    ["rate_limit", null],
    ["rate_limit", "stop_sequence"],
    ["server_error", null],
  ] as const)("keeps Claude %s out of replies with stop reason %s", (error, stopReason) => {
    const streamed: string[] = [];
    const mirrored: string[] = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ text }) => streamed.push(text),
      onNativeReply: ({ text }) => mirrored.push(text),
    });
    const diagnostic =
      error === "server_error"
        ? "API Error: 500 Internal server error"
        : "You've hit your 5-hour limit · resets 7am (UTC)";
    const snapshot = claudePartialSnapshot("first", [{ type: "text", text: diagnostic }]);
    parser.push(
      joinJsonlFrames(
        { ...snapshot, session_id: "native", uuid: "answer" },
        {
          type: "assistant",
          error,
          session_id: "native",
          uuid: "failure",
          message: {
            ...snapshot.message,
            id: "second",
            model: "<synthetic>",
            stop_reason: stopReason,
          },
        },
        { type: "result", subtype: "success", is_error: true, result: diagnostic },
      ),
    );
    parser.finish();
    expect(streamed).toEqual([diagnostic]);
    expect(mirrored).toEqual([diagnostic]);
    expect(parser.getOutput()?.errorText).toBe(diagnostic);
  });

  it("keeps earlier prose without streaming or mirroring the sign-in diagnostic", () => {
    const streamed: string[] = [];
    const mirrored: string[] = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ text }) => streamed.push(text),
      onNativeReply: ({ text }) => mirrored.push(text),
    });
    const diagnostic = "Failed to authenticate: OAuth session expired and could not be refreshed";
    const snapshot = (text: string, uuid: string) => ({
      ...claudePartialSnapshot(uuid, [{ type: "text", text }]),
      session_id: "native",
      uuid,
    });
    parser.push(
      joinJsonlFrames(
        snapshot("Earlier reply", "first"),
        { ...snapshot(diagnostic, "second"), error: "authentication_failed" },
        { type: "result", subtype: "success", is_error: true, result: diagnostic },
      ),
    );
    parser.finish();
    expect(streamed).toEqual(["Earlier reply"]);
    expect(mirrored).toEqual(streamed);
    expect(parser.getOutput()?.errorText).toBe(diagnostic);
  });

  it("leaves only streamed text after the last native record as an interrupted tail", () => {
    const replies: unknown[] = [];
    const parser = createClaudeParser({ onNativeReply: (reply) => replies.push(reply) });
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "native" },
        { ...claudePartialSnapshot("msg-1", [{ type: "text", text: "Hello" }]), uuid: "a-1" },
        "",
      ),
    );
    parser.finish();
    expect(replies).toEqual([
      { text: "Hello", cliSessionId: "native", externalId: "a-1", timestamp: expect.any(Number) },
    ]);
    expect(parser.getOutput()?.pendingNativeText).toBeUndefined();

    parser.push(joinJsonlFrames(claudeTextDelta(" and then"), ""));
    parser.finish();
    expect(parser.getOutput()?.pendingNativeText).toBe(" and then");
  });

  it("takes pending text from the visible stream after a short record and later reasoning", () => {
    const parser = createClaudeParser();
    const first = claudePartialSnapshot("first", [{ type: "text", text: "Checking" }]);
    const note = { ...first, session_id: "native", uuid: "note" };
    parser.push(
      joinJsonlFrames(claudeMessageStart("first"), claudeTextDelta("Checking the file."), note, ""),
    );
    expect(parser.getOutput()?.pendingNativeText).toBe(" the file.");
    parser.push(
      joinJsonlFrames(claudeMessageStart("second"), claudeTextDelta("<think>private</think>Two.")),
    );
    parser.finish();
    expect(parser.getOutput()?.pendingNativeText).toBe(" the file.\n\nTwo.");
  });

  it("rejects only the parent draft and keeps a partial rewrite on interruption", () => {
    const replies = new Set<string>();
    const parser = createClaudeParser({
      onNativeReply: ({ externalId }) => replies.add(externalId),
      onNativeReplyRejected: (id) => replies.delete(id),
    });
    const snapshot = (id: string, uuid: string) => ({
      ...claudePartialSnapshot(id, [{ type: "text", text: uuid }]),
      uuid,
    });
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "native" },
        snapshot("prior", "earlier-reply"),
        snapshot("draft", "first-block"),
        {
          type: "stream_event",
          parent_tool_use_id: "child",
          event: { type: "message_start", message: { id: "nested" } },
        },
        snapshot("draft", "second-block"),
        claudeStreamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
        claudeStopHookFeedback,
        { type: "system", subtype: "notification", key: "stop-hook-error" },
        "",
      ),
    );
    expect([...replies]).toEqual(["earlier-reply"]);
    expect(parser.getOutput()).toMatchObject({ text: "", partialOutputRejected: true });
    parser.push(joinJsonlFrames(claudeTextDelta("partial rewrite"), ""));
    const partial = parser.getOutput();
    expect(partial).toMatchObject({
      text: "partial rewrite",
      pendingNativeText: "partial rewrite",
    });
    expect(partial?.resumeCheckpointId).toBeUndefined();
  });

  it("streams cumulative snapshots as incremental deltas", () => {
    const deltas: Array<{ text: string; delta: string }> = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ text, delta }) => deltas.push({ text, delta }),
    });

    parser.push(
      joinJsonlFrames(
        claudePartialSnapshot("msg-1", [{ type: "text", text: "Hello" }]),
        claudePartialSnapshot("msg-1", [{ type: "text", text: "Hello world" }]),
        { type: "result", subtype: "success", result: "Hello world" },
      ),
    );
    parser.finish();

    expect(deltas).toEqual([
      { text: "Hello", delta: "Hello" },
      { text: "Hello world", delta: " world" },
    ]);
    expect(parser.getOutput()?.text).toBe("Hello world");
  });

  it("deduplicates stream-event text repeated by a snapshot", () => {
    const deltas: Array<{ text: string; delta: string }> = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ text, delta }) => deltas.push({ text, delta }),
    });

    parser.push(
      joinJsonlFrames(
        claudeTextDelta("Hi"),
        claudePartialSnapshot("msg-1", [{ type: "text", text: "Hi" }]),
        claudePartialSnapshot("msg-1", [{ type: "text", text: "Hi there" }]),
        { type: "result", subtype: "success", result: "Hi there" },
      ),
    );
    parser.finish();

    expect(deltas).toEqual([
      { text: "Hi", delta: "Hi" },
      { text: "Hi there", delta: " there" },
    ]);
    expect(parser.getOutput()?.text).toBe("Hi there");
  });

  it("keeps commentary, tools, and later assistant text in their lanes", () => {
    const commentary: string[] = [];
    const tools: string[] = [];
    const deltas: Array<{ text: string; delta: string }> = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ text, delta }) => deltas.push({ text, delta }),
      onCommentaryText: (text) => commentary.push(text),
      onToolUseStart: (tool) => tools.push(tool.name),
    });

    parser.push(
      joinJsonlFrames(
        claudePartialSnapshot("msg-before-tool", [{ type: "text", text: "Inspecting now." }]),
        claudePartialSnapshot("msg-before-tool", [
          { type: "text", text: "Inspecting now." },
          { type: "tool_use", id: "tool-1", name: "Read", input: {} },
        ]),
        claudePartialSnapshot("msg-after-tool", [{ type: "text", text: "Done." }]),
        { type: "result", subtype: "success", result: "Done." },
      ),
    );
    parser.finish();

    expect(commentary).toEqual(["Inspecting now."]);
    expect(tools).toEqual(["Read"]);
    expect(deltas).toEqual([{ text: "Done.", delta: "Done." }]);
    expect(parser.getOutput()?.text).toBe("Done.");
  });

  it("keeps same-response server-tool commentary separate from the final answer", () => {
    const commentary: string[] = [];
    const tools: string[] = [];
    const phases = new Map<string, string | undefined>();
    const parser = createClaudeParser({
      onCommentaryText: (text) => commentary.push(text),
      onToolUseStart: (tool) => tools.push(tool.name),
      onNativeReply: ({ externalId, phase }) => phases.set(externalId, phase),
      onNativeReplyPhase: (ids, phase) => {
        for (const id of ids) {
          phases.set(id, phase);
        }
      },
    });
    const snapshot = (uuid: string, content: unknown[]) => ({
      ...claudePartialSnapshot("msg", content),
      session_id: "native",
      uuid,
    });

    parser.push(
      joinJsonlFrames(
        snapshot("note", [{ type: "text", text: "Inspecting now." }]),
        snapshot("tool", [
          { type: "server_tool_use", id: "tool-1", name: "web_search", input: {} },
        ]),
        snapshot("tool-result", [
          { type: "web_search_tool_result", tool_use_id: "tool-1", content: [] },
        ]),
        snapshot("answer", [{ type: "text", text: "Done." }]),
        { type: "result", subtype: "success", result: "Done." },
      ),
    );
    parser.finish();

    expect(commentary).toEqual(["Inspecting now."]);
    expect(tools).toEqual(["web_search"]);
    expect(parser.getOutput()?.text).toBe("Done.");
    expect(phases).toEqual(
      new Map([
        ["note", "commentary"],
        ["answer", undefined],
      ]),
    );
  });

  it("preserves tool-split snapshots when commentary is disabled", () => {
    const boundaries: Array<true | undefined> = [];
    const deltas: Array<{ text: string; delta: string }> = [];
    const parser = createClaudeParser({
      onToolUseStart: (tool) => boundaries.push(tool.followsAssistantText),
      onAssistantDelta: ({ text, delta }) => deltas.push({ text, delta }),
    });

    parser.push(
      joinJsonlFrames(
        claudePartialSnapshot("msg-before-tool", [{ type: "text", text: "Inspecting now." }]),
        claudePartialSnapshot("msg-before-tool", [
          { type: "text", text: "Inspecting now." },
          { type: "tool_use", id: "tool-1", name: "Read", input: {} },
        ]),
        claudePartialSnapshot("msg-after-tool", [{ type: "text", text: "Done." }]),
        { type: "result", subtype: "success", result: "Done." },
      ),
    );
    parser.finish();

    expect(deltas).toEqual([
      { text: "Inspecting now.", delta: "Inspecting now." },
      { text: "Inspecting now.\n\nDone.", delta: "\n\nDone." },
    ]);
    expect(boundaries).toEqual([true]);
    expect(parser.getOutput()?.text).toBe("Inspecting now.\n\nDone.");
  });

  it("does not bind text after a tool in a mixed native snapshot", () => {
    const starts: Array<true | undefined> = [];
    const phases: Array<string | undefined> = [];
    const parser = createClaudeParser({
      onToolUseStart: (tool) => starts.push(tool.followsAssistantText),
      onNativeReply: ({ phase }) => phases.push(phase),
    });
    parser.push(
      joinJsonlFrames({
        ...claudePartialSnapshot("msg", [
          { type: "tool_use", id: "tool-1", name: "Read", input: {} },
          { type: "text", text: "New answer." },
        ]),
        session_id: "native",
        uuid: "mixed",
      }),
    );
    parser.finish();
    expect(starts).toEqual([undefined]);
    expect(phases).toEqual([undefined]);
  });

  it("keeps nested tool-result text out of the visible snapshot", () => {
    const deltas: string[] = [];
    const toolResults: unknown[] = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ delta }) => deltas.push(delta),
      onToolResult: ({ result }) => toolResults.push(result),
    });
    const secret = "private tool result";

    parser.push(
      JSON.stringify(
        claudePartialSnapshot("msg-1", [
          { type: "text", text: "Visible." },
          {
            type: "mcp_tool_result",
            tool_use_id: "tool-1",
            content: [{ type: "text", text: secret }],
          },
        ]),
      ),
    );
    parser.finish();

    expect(deltas).toEqual(["Visible."]);
    expect(toolResults).toEqual([[{ type: "text", text: secret }]]);
    expect(deltas.join("")).not.toContain(secret);
  });

  it("routes leading tagged reasoning before visible snapshot text", () => {
    const thinking: string[] = [];
    const visible: string[] = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ delta }) => visible.push(delta),
      onThinkingDelta: ({ delta }) => thinking.push(delta),
    });

    parser.push(
      joinJsonlFrames(
        claudePartialSnapshot("msg-1", [
          { type: "text", text: "<thinking>Private.</thinking>Visible." },
        ]),
        { type: "result", subtype: "success", result: "<thinking>Private.</thinking>Visible." },
      ),
    );
    parser.finish();

    expect(thinking).toEqual(["Private."]);
    expect(visible).toEqual(["Visible."]);
    expect(parser.getOutput()?.text).toBe("Visible.");
  });

  it.each([
    {
      name: "missing stop reason",
      record: {
        type: "assistant",
        message: { id: "msg-1", content: [{ type: "text", text: "x" }] },
      },
    },
    {
      name: "terminal stop reason",
      record: {
        type: "assistant",
        message: { id: "msg-1", content: [{ type: "text", text: "x" }], stop_reason: "end_turn" },
      },
    },
    {
      name: "subagent parent",
      record: {
        ...claudePartialSnapshot("msg-1", [{ type: "text", text: "x" }]),
        parent_tool_use_id: "tool-parent",
      },
    },
    {
      name: "tool-only snapshot",
      record: claudePartialSnapshot("msg-1", [
        { type: "tool_use", id: "tool-1", name: "Read", input: {} },
      ]),
    },
  ])("does not stream a snapshot with $name", ({ record }) => {
    const deltas: string[] = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ delta }) => deltas.push(delta),
    });

    parser.push(JSON.stringify(record));
    parser.finish();

    expect(deltas).toEqual([]);
  });
});
