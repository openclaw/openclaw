import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, it } from "vitest";
import { readGeminiCliNativeHistory } from "./cli-native-history.js";

it.for(["jsonl", "json"] as const)(
  "reads full responses from the selected native turns (%s)",
  async (format) =>
    withTempDir("gemini-native-history-", async (homeDir) => {
      const chats = path.join(homeDir, ".gemini", "tmp", "project-name", "chats");
      await fs.mkdir(chats, { recursive: true });
      const cliSessionId = "12345678-1234-4234-8234-123456789abc";
      const timestamp = "2026-12-31T12:00:00.000Z";
      const user = { id: "user", type: "user", content: "Read the file.", timestamp };
      const tool = (output: string) => ({
        id: "read",
        type: "gemini",
        content: "",
        toolCalls: [
          {
            id: "call",
            name: "read_file",
            status: "success",
            timestamp,
            resultDisplay: "",
            result: [{ functionResponse: { response: { output, extra: { kept: true } } } }],
          },
        ],
      });
      const reply = { id: "reply", type: "gemini", content: [{ text: "Recorded." }], timestamp };
      const metadata = { sessionId: cliSessionId, projectHash: "independent-hash" };
      const rows = [
        metadata,
        user,
        tool("stale"),
        reply,
        tool("CURRENT"),
        { id: "rewound", type: "user", content: "discard" },
        { ...tool("REMOVED"), id: "removed" },
        { $rewindTo: "rewound" },
        { $set: { lastUpdated: timestamp } },
      ];
      const file = path.join(chats, `session-2026-12-31T12-00-12345678.${format}`);
      if (format === "json") {
        await fs.writeFile(
          file,
          JSON.stringify({ ...metadata, messages: [user, tool("CURRENT"), reply] }),
        );
      } else {
        await fs.writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n"));
      }
      const request = {
        homeDir,
        cliSessionId,
        terminalText: "Recorded.",
        startedAt: Date.parse(timestamp),
        replyIds: ["reply"],
        maxBytes: 5 * 1024 * 1024,
      };
      expect(await readGeminiCliNativeHistory(request)).toEqual({
        terminalMessageId: "reply",
        toolResults: [
          {
            externalId: "reply",
            toolCallId: "call",
            toolName: "read_file",
            text: '{"output":"CURRENT","extra":{"kept":true}}',
            timestamp: Date.parse(timestamp),
            isError: false,
          },
        ],
      });
      expect(
        await readGeminiCliNativeHistory({ ...request, cliSessionId: "12345678-different" }),
      ).toBeUndefined();
      expect(
        await readGeminiCliNativeHistory({
          ...request,
          replyIds: ["missing"],
          startedAt: Date.parse(timestamp) + 1,
        }),
      ).toEqual({ terminalMessageId: undefined, toolResults: [] });
      if (format === "jsonl") {
        await fs.appendFile(file, '\n{"$rewindTo":"unknown"}\n');
        expect(await readGeminiCliNativeHistory(request)).toEqual({
          terminalMessageId: undefined,
          toolResults: [],
        });
      }
    }),
);
