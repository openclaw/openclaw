import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  replaceSessionEntry,
  resolveSessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAssistantMessageFixture } from "../test-helpers/assistant-message-fixtures.js";
import { createEmbeddedCallGateway } from "./embedded-gateway-stub.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import { readHistoryDetails } from "./sessions-history-tool.test-support.js";

it("recovers bounded text and pages stored rows through the embedded history adapter", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "embedded-history" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const target = await resolveSessionTranscriptRuntimeTarget(scope);
    const manager = await SessionManager.openAsync(target, state.workspaceDir);
    const text = "visible-" + "v".repeat(16_000 - 8);
    await manager.appendMessageAsync({
      role: "user",
      content: [{ type: "text", text }],
      timestamp: 1,
    });
    const tool = createSessionsHistoryTool({
      config,
      agentSessionKey: scope.sessionKey,
      callGateway: createEmbeddedCallGateway(),
    });
    const normal = readHistoryDetails(await tool.execute("default", { sessionKey: "current" }));
    expect(normal).toMatchObject({ contentTruncated: true });
    expect(JSON.stringify(normal.messages)).not.toContain(text);
    const expanded = readHistoryDetails(
      await tool.execute("expanded", { sessionKey: "current", maxChars: 16_000 }),
    );
    expect(expanded).toMatchObject({
      contentTruncated: false,
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    });

    const commentary = "c".repeat(12_000);
    const final = "f".repeat(24_000);
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        stopReason: "stop",
        errorMessage: undefined,
        timestamp: 2,
        content: [
          {
            type: "text",
            text: commentary,
            textSignature: JSON.stringify({ v: 1, id: "part-c", phase: "commentary" }),
          },
          {
            type: "text",
            text: final,
            textSignature: JSON.stringify({ v: 1, id: "part-f", phase: "final_answer" }),
          },
          { type: "toolCall", id: "history-tool-call", name: "read", arguments: {} },
        ],
      }),
    );
    const newest = "n".repeat(50_000);
    await manager.appendMessageAsync({
      role: "user",
      content: [{ type: "text", text: newest }],
      timestamp: 3,
    });
    const first = readHistoryDetails(
      await tool.execute("first-page", { sessionKey: "current", offset: 0, maxChars: 64_000 }),
    );
    expect(first).toMatchObject({ droppedMessages: true, hasMore: true, nextOffset: 1 });
    const second = readHistoryDetails(
      await tool.execute("second-page", {
        sessionKey: "current",
        offset: first.nextOffset,
        maxChars: 64_000,
        conversationOnly: true,
      }),
    );
    expect(second).toMatchObject({ hasMore: false });
    expect(JSON.stringify(second.messages)).not.toContain("history-tool-call");
    const recovered = [second, first].flatMap((page) => {
      expect(Number(page.bytes)).toBeLessThanOrEqual(80 * 1024);
      return (Array.isArray(page.messages) ? page.messages : []).map((message: unknown) => {
        const content = asOptionalRecord(message)?.content;
        return Array.isArray(content) ? asOptionalRecord(content[0])?.text : undefined;
      });
    });
    expect(recovered).toEqual([text, commentary, final, newest]);
  });
});

it("recovers every fragment once across a byte boundary and an intervening append", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config = await captureRuntimeConfigAsyncReader()();
    const scope = { agentId: "main", sessionKey: "agent:main:main", sessionId: "history-paging" };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    const manager = await SessionManager.openAsync(
      await resolveSessionTranscriptRuntimeTarget(scope),
      state.workspaceDir,
    );
    const tool = createSessionsHistoryTool({
      config,
      agentSessionKey: scope.sessionKey,
      callGateway: createEmbeddedCallGateway(),
    });
    const read = async (args: Record<string, unknown>) => {
      const result = await tool.execute("page", { sessionKey: "current", limit: 50, ...args });
      const details = readHistoryDetails(result);
      expect(details.bytes).toBe(Buffer.byteLength(JSON.stringify(details)));
      expect(details.bytes).toBeLessThanOrEqual(80 * 1024);
      return details;
    };
    const commentary = "commentary".padEnd(3900, "c");
    const final = "answer".padEnd(700, "f");
    await manager.appendMessageAsync(
      makeAssistantMessageFixture({
        timestamp: 1,
        stopReason: "stop",
        errorMessage: undefined,
        content: [
          {
            type: "text",
            text: commentary,
            textSignature: JSON.stringify({ v: 1, id: "c", phase: "commentary" }),
          },
          {
            type: "text",
            text: final,
            textSignature: JSON.stringify({ v: 1, id: "f", phase: "final_answer" }),
          },
          { type: "toolCall", id: "call", name: "read", arguments: {} },
        ],
      }),
    );
    const later = Array.from({ length: 19 }, (_, i) => String(i).padEnd(3900, "x"));
    for (const [i, text] of later.entries()) {
      await manager.appendMessageAsync({
        role: "user",
        timestamp: i + 2,
        content: [{ type: "text", text }],
      });
    }
    const texts = (page: Record<string, unknown>) =>
      (page.messages as { content: { text?: string }[] }[]).flatMap((m) =>
        m.content.flatMap((b) => b.text ?? []),
      );
    const ordinary = await read({ offset: 0 });
    const explicit = await read({ offset: 0, maxChars: 4000 });
    expect(ordinary).toEqual(explicit);
    expect(ordinary.olderCursor).toEqual(expect.any(String));
    const numeric = await read({ offset: ordinary.nextOffset });
    expect([...texts(numeric), ...texts(ordinary)]).toEqual([commentary, final, ...later]);
    await manager.appendMessageAsync({
      role: "user",
      timestamp: 30,
      content: [{ type: "text", text: "not in the original window" }],
    });
    const older = await read({ cursor: ordinary.olderCursor });
    expect(older.olderCursor).toBeUndefined();
    expect([...texts(older), ...texts(ordinary)]).toEqual([commentary, final, ...later]);
  });
});
