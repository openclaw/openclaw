import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { installGatewayTestHooks, rpcReq, testState, writeSessionStore } from "../test-helpers.js";
import { installConnectedControlUiServerSuite } from "../test-with-server.js";

installGatewayTestHooks({ scope: "suite" });

let ws: WebSocket;
installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
});

const OVERSIZED_PLACEHOLDER = "[chat.history omitted: message too large]";
const PARSE_LINE_LIMIT = 256 * 1024;
const TRANSPORT = { channel: "slack", messageId: "1793736900.000001" };
const WRONG_TRANSPORT = { channel: "wrong", messageId: "wrong" };

describe("chat.history oversized reset-archive correlation", () => {
  const tempDirs = useSessionStoreTempDirs(afterAll, "openclaw-chat-history-archive-");

  test.each([
    { label: "metadata transport", nested: false },
    { label: "nested lookalike before the metadata", nested: true },
  ])(
    "keeps transport correlation for an oversized archived row ($label)",
    { timeout: 180_000 },
    async ({ nested }) => {
      const sessionId = `archive-oversized-${nested ? "nested" : "plain"}`;
      const sessionKey = `agent:main:${sessionId}`;
      const dir = tempDirs.make();
      testState.sessionStorePath = path.join(dir, "sessions.json");
      const sessionsDir = path.dirname(testState.sessionStorePath);

      try {
        await writeSessionStore({
          entries: { [sessionKey]: { sessionId, updatedAt: Date.now() } },
        });
        // Only a reset archive exists: the SQLite projection is empty, so chat.history must
        // take the archive fallback that the oversized-row recovery lives behind.
        const huge = "x".repeat(PARSE_LINE_LIMIT * 2);
        const row = {
          type: "message",
          id: "huge",
          parentId: null,
          timestamp: "2026-07-12T17:59:00.000Z",
          message: {
            role: "user",
            content: nested
              ? [
                  { type: "tool_result", __openclaw: { transport: WRONG_TRANSPORT } },
                  { type: "text", text: huge },
                ]
              : huge,
            __openclaw: { transport: TRANSPORT },
          },
        };
        await fs.mkdir(sessionsDir, { recursive: true });
        const archivePath = path.join(
          sessionsDir,
          `${sessionId}.jsonl.reset.2026-07-12T18-00-00.000Z`,
        );
        await fs.writeFile(
          archivePath,
          `${JSON.stringify({ type: "session", version: 3, id: sessionId })}\n${JSON.stringify(row)}\n`,
        );

        const response = await rpcReq<{ messages?: unknown[] }>(
          ws,
          "chat.history",
          { sessionKey, limit: 100 },
          60_000,
        );
        expect(response.ok, JSON.stringify(response.error)).toBe(true);
        const messages = (response.payload?.messages ?? []).map((value) =>
          expectDefined(asOptionalRecord(value), "history message"),
        );
        expect(messages).toHaveLength(1);

        const [message] = messages;
        const meta = expectDefined(asOptionalRecord(message["__openclaw"]), "message metadata");
        expect(meta.truncated).toBe(true);
        expect(meta.reason).toBe("oversized");
        expect(meta.transport).toEqual(TRANSPORT);

        // The bounded stand-in is served, not the 512 KiB payload.
        const text = JSON.stringify(message.content);
        expect(text).toContain(OVERSIZED_PLACEHOLDER);
        expect(text).not.toContain(huge.slice(0, 64));
      } finally {
        testState.sessionStorePath = undefined;
      }
    },
  );
});
