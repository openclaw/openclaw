import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { makeProviderModel } from "../../../packages/ai/src/providers/provider-model.test-support.js";
import { processResponsesStream } from "../../../packages/ai/src/transports/openai-responses-stream-internal.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { assistantText, withSessionState } from "./session-manager-fixtures.test-support.js";
import { SessionManager } from "./session-manager.js";

it("keeps request timing out of reopened assistant messages without dropping existing diagnostics", () =>
  withSessionState("snapshot-timing", async ({ scope, state }) => {
    const manager = await SessionManager.openAsync(scope, state.workspaceDir);
    const diagnostics = [{ type: "reasoning_suppressed", timestamp: 1 }];
    const output = { ...assistantText(""), content: [], diagnostics: [...diagnostics] };
    const item = {
      type: "message",
      role: "assistant",
      id: "sample",
      content: [{ type: "output_text", text: "Reply", annotations: [] }],
    };
    async function* wire() {
      yield { type: "response.output_item.added", output_index: 0, item };
      yield { type: "response.output_item.done", output_index: 0, item };
      yield {
        type: "response.completed",
        response: { id: "sample", status: "completed", output: [item] },
      };
    }
    await processResponsesStream(
      wire(),
      output,
      { push() {} },
      makeProviderModel("openai-responses", "synthetic", "sample"),
    );
    const id = await manager.appendMessageAsync(output);
    assert(id);
    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
    const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
    const stored = reopened.getEntry(id);
    assert(stored?.type === "message" && stored.message.role === "assistant");
    expect(stored.message.content).toMatchObject([{ type: "text", text: "Reply" }]);
    expect(stored.message.diagnostics).toEqual([
      ...diagnostics,
      {
        type: "openai_responses_terminal",
        timestamp: expect.any(Number),
        details: { eventType: "response.completed", stopReason: "stop", endTurn: "absent" },
      },
    ]);
  }));

it("preserves deep tool details and append parents across reopening", () =>
  withSessionState("deep-details", async ({ scope, state }) => {
    const manager = guardSessionManager(
      await SessionManager.openAsync(scope, state.workspaceDir),
      {},
    );
    await manager.appendMessageAsync(makeUserMessage("run it", 1));
    await manager.appendMessageAsync({
      ...assistantText(""),
      content: [{ type: "toolCall", id: "call-1", name: "probe", arguments: {} }],
      stopReason: "toolUse",
    });
    const details: unknown = JSON.parse(`${"[".repeat(1100)}1${"]".repeat(1100)}`);
    const toolId = await manager.appendMessageAsync({
      ...makeTextToolResult("call-1", "probe", "done", false, 3),
      details,
    });
    const nextId = await manager.appendMessageAsync(makeUserMessage("next turn", 4));
    assert(toolId && nextId);
    expect(manager.getEntry(nextId)?.parentId).toBe(toolId);
    const context = await SessionManager.openModelContextAsync(scope, {
      limits: { maxBytes: 2048, maxEvents: 8 },
    });
    expect(context.buildSessionContext().messages).toHaveLength(4);

    await closeOpenClawAgentDatabaseByPathAsync(scope.storePath);
    const reopened = await SessionManager.openAsync(scope, state.workspaceDir);
    const afterRestart = await reopened.appendMessageAsync(makeUserMessage("after reopen", 5));
    assert(afterRestart);
    expect(reopened.getEntry(afterRestart)?.parentId).toBe(nextId);
    const stored = reopened.getEntry(toolId);
    assert(stored?.type === "message" && stored.message.role === "toolResult");
    expect(JSON.stringify(stored.message.details)).toBe(JSON.stringify(details));
  }));
