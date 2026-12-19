import { describe, expect, it } from "vitest";
import type { CliNativeReply } from "./cli-output-contracts.js";
import {
  createClaudeParser,
  claudeStopHookFeedback,
  claudeStreamEvent,
  claudeTextDelta,
  joinJsonlFrames,
} from "./cli-output.test-helpers.js";
import { resolveCliAssistantRows } from "./cli-runner/assistant-identity.js";

function claudePartialSnapshot(id: string, content: unknown[]) {
  return { type: "assistant", message: { id, content, stop_reason: null } };
}

describe("Claude CLI assistant snapshots", () => {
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

  it("keeps same-response server-tool commentary separate from the final answer", () => {
    const commentary: string[] = [];
    const tools: string[] = [];
    const phases = new Map<string, string | undefined>();
    const deltas: Array<{ text: string; delta: string }> = [];
    const parser = createClaudeParser({
      onAssistantDelta: ({ text, delta }) => deltas.push({ text, delta }),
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
    expect(deltas).toEqual([{ text: "Done.", delta: "Done." }]);
    expect(parser.getOutput()?.text).toBe("Done.");
    expect(phases).toEqual(
      new Map([
        ["note", "commentary"],
        ["answer", "final_answer"],
      ]),
    );
  });

  it("keeps the full result after a completed snapshot replaces a partial native snapshot", () => {
    const parser = createClaudeParser();
    const snapshot = {
      ...claudePartialSnapshot("msg", [{ type: "text", text: "Hel" }]),
      session_id: "native",
      uuid: "reply",
    };
    parser.push(
      joinJsonlFrames(
        snapshot,
        {
          ...snapshot,
          message: {
            ...snapshot.message,
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Hello" }],
          },
        },
        { type: "result", subtype: "success", result: "Hello" },
      ),
    );
    parser.finish();
    expect(parser.getOutput()?.text).toBe("Hello");
  });

  it.each([false, true])("keeps held reply ownership across acknowledgments (%s)", (native) => {
    const replies: CliNativeReply[] = [];
    const parser = createClaudeParser({
      onNativeReply: (reply) => replies.push(reply),
      onNativeReplyPhase: (ids, phase) => {
        for (const reply of replies) {
          if (ids.includes(reply.externalId)) {
            reply.phase = phase;
          }
        }
      },
    });
    parser.push(
      joinJsonlFrames(
        {
          ...claudePartialSnapshot("note-response", [{ type: "text", text: "Checking." }]),
          session_id: "native",
          uuid: "note",
        },
        claudeStreamEvent({ type: "message_delta", delta: { stop_reason: "tool_use" } }),
        claudeStreamEvent({ type: "message_start", message: { id: "answer-response" } }),
        ...(native
          ? [
              {
                ...claudePartialSnapshot("answer-response", [{ type: "text", text: "Answer." }]),
                session_id: "native",
                uuid: "answer",
              },
            ]
          : []),
        { type: "result", subtype: "success", result: "Answer.", openclaw_interim_result: true },
        "",
      ),
    );
    const heldSource = parser.getOutput()?.replySources;
    parser.push(
      joinJsonlFrames(
        { type: "result", subtype: "success", result: "", openclaw_interim_result: true },
        { type: "result", subtype: "success", result: "Answer." },
      ),
    );
    parser.finish();
    const output = parser.getOutput();
    if (!output) {
      throw new Error("Expected completed CLI output");
    }
    const rows = resolveCliAssistantRows({
      output,
      cliSessionId: "native",
      nativeReplies: replies,
      sourceReplyWasDelivered: false,
    });
    expect(rows.text).toBe("Answer.");
    expect(rows.nativeIdentity).toEqual(
      native ? { cliSessionId: "native", externalId: "answer" } : undefined,
    );
    expect(output.replySources).toBe(heldSource);
    expect(output.replySources).toEqual({
      parts: [
        native
          ? { nativeReplyIds: ["answer"], primaryNativeReplyId: "answer" }
          : { unkeyed: true },
      ],
      currentPartIndex: 0,
    });
    expect(rows.nativeReplies).toMatchObject([
      { text: "Checking.", externalId: "note", phase: "commentary" },
      ...(native ? [{ text: "Answer.", externalId: "answer", phase: "final_answer" }] : []),
    ]);
  });

  it("retains distinct native owners when completed words repeat without live callbacks", () => {
    const parser = createClaudeParser();
    const snapshot = (id: string, uuid: string, text: string) => ({
      ...claudePartialSnapshot(id, [{ type: "text", text }]),
      session_id: "native",
      uuid,
    });
    parser.push(
      joinJsonlFrames(
        snapshot("first", "first-a", "One"),
        snapshot("first", "first-b", "Two"),
        { type: "result", subtype: "success", result: "OneTwo", openclaw_interim_result: true },
        "",
      ),
    );
    const first = parser.getOutput();
    expect(first?.replySources).toEqual({
      parts: [{ nativeReplyIds: ["first-a", "first-b"], primaryNativeReplyId: "first-b" }],
      currentPartIndex: 0,
    });
    parser.push(
      joinJsonlFrames(
        snapshot("second", "second", first!.text),
        { type: "result", subtype: "success", result: first!.text, openclaw_interim_result: true },
        { type: "result", subtype: "success", result: first!.text },
      ),
    );
    parser.finish();
    expect(parser.getOutput()?.text).toBe(first?.text);
    expect(parser.getOutput()?.replySources).toEqual({
      parts: [{ nativeReplyIds: ["first-a", "first-b", "second"], primaryNativeReplyId: "second" }],
      currentPartIndex: 0,
    });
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
    const parser = createClaudeParser({
      onToolUseStart: (tool) => starts.push(tool.followsAssistantText),
    });
    parser.push(
      joinJsonlFrames(
        claudePartialSnapshot("msg", [
          { type: "tool_use", id: "tool-1", name: "Read", input: {} },
          { type: "text", text: "New answer." },
        ]),
      ),
    );
    parser.finish();
    expect(starts).toEqual([undefined]);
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

it("consumes distinct native text blocks once even when their words match", () => {
  const live: string[] = [];
  const parser = createClaudeParser({ onAssistantDelta: ({ text }) => live.push(text) });
  const snapshot = (uuid: string) => ({
    ...claudePartialSnapshot("provider-message", [{ type: "text", text: "Again.\n" }]),
    session_id: "native-session",
    parent_tool_use_id: null,
    uuid,
  });
  parser.push(
    joinJsonlFrames(
      { type: "system", subtype: "init", session_id: "native-session" },
      claudeTextDelta("Again.\n"),
      snapshot("block-one"),
      snapshot("block-one"),
      snapshot("block-two"),
      "",
    ),
  );
  expect(live).toEqual(["Again.\n", "Again.\nAgain.\n"]);
  parser.push(
    joinJsonlFrames(
      { type: "result", subtype: "success", is_error: false, result: "Again.\n" },
      "",
    ),
  );
  parser.finish();
  expect(parser.getOutput()?.text).toBe("Again.\nAgain.");
});
