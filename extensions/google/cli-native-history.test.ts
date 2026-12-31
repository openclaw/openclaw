import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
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
          JSON.stringify({ ...metadata, messages: [user, tool("CURRENT"), reply] }, null, 2),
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
        maxChars: 256 * 1024,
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

it("keeps small selected results and terminal identities as unrelated history grows", async () =>
  withTempDir("gemini-native-history-", async (homeDir) => {
    const chats = path.join(homeDir, ".gemini", "tmp", "project-name", "chats");
    await fs.mkdir(chats, { recursive: true });
    const cliSessionId = "12345678-1234-4234-8234-123456789abc";
    const timestamp = "2026-12-31T12:00:00.000Z";
    const large = {
      id: "old-result",
      type: "gemini",
      toolCalls: [
        { id: "large", result: [{ functionResponse: { response: "x".repeat(5 * 1024 * 1024) } }] },
      ],
    };
    const file = path.join(chats, "session-2026-12-31T12-00-12345678.jsonl");
    await fs.writeFile(
      file,
      [
        { sessionId: cliSessionId, projectHash: "independent-hash" },
        large,
        { id: "user", type: "user", content: "Read the file." },
        {
          id: "read",
          type: "gemini",
          toolCalls: [
            {
              id: "call",
              name: "read_file",
              resultDisplay: "",
              result: [{ functionResponse: { response: { output: "CURRENT" } } }],
            },
          ],
        },
        { id: "reply", type: "gemini", content: "Recorded.", timestamp },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    const request = {
      homeDir,
      cliSessionId,
      terminalText: "Recorded.",
      startedAt: Date.parse(timestamp),
      replyIds: ["reply"],
      maxChars: 64,
    };
    const toolResults = [
      {
        externalId: "reply",
        toolCallId: "call",
        toolName: "read_file",
        text: '{"output":"CURRENT"}',
        timestamp: 0,
        isError: false,
      },
    ];
    expect(await readGeminiCliNativeHistory(request)).toEqual({
      terminalMessageId: "reply",
      toolResults,
    });
    await fs.appendFile(
      file,
      `\n${JSON.stringify({ ...large, id: "future-result" })}\n{"id":"incomplete"`,
    );
    expect(await readGeminiCliNativeHistory(request)).toEqual({
      terminalMessageId: undefined,
      toolResults,
    });
    expect(await readGeminiCliNativeHistory({ ...request, maxChars: 9 })).toEqual({
      terminalMessageId: undefined,
      toolResults: [{ ...toolResults[0], text: 'CURRENT"}' }],
    });
  }));

it("checks full JSONL identities during discovery without an unrelated-entry cutoff", async () =>
  withTempDir("gemini-native-history-", async (homeDir) => {
    const chats = path.join(homeDir, ".gemini", "tmp", "project-name", "chats");
    await fs.mkdir(chats, { recursive: true });
    const cliSessionId = "12345678-1234-4234-8234-123456789abc";
    const timestamp = "2026-12-31T12:00:00.000Z";
    const legacyName = "session-legacy-12345678.json";
    const collisionName = "session-collision-12345678.jsonl";
    const exactName = "session-current-12345678.jsonl";
    await fs.writeFile(path.join(chats, "unrelated"), "");
    await fs.writeFile(
      path.join(chats, legacyName),
      JSON.stringify({
        sessionId: cliSessionId,
        messages: [{ id: "legacy", type: "gemini", content: "Recorded.", timestamp }],
      }),
    );
    for (const [name, sessionId] of [
      [collisionName, "12345678-different"],
      [exactName, cliSessionId],
    ]) {
      await fs.writeFile(
        path.join(chats, name),
        `${JSON.stringify({ sessionId, projectHash: "hash" })}\n${JSON.stringify({ id: "reply", type: "gemini", content: "Recorded.", timestamp })}\n`,
      );
    }
    const entries = new Map(
      (await fs.readdir(chats, { withFileTypes: true })).map((entry) => [entry.name, entry]),
    );
    const opendir = fs.opendir.bind(fs);
    const spy = vi.spyOn(fs, "opendir").mockImplementation(async (...args) => {
      const directory = await opendir(...args);
      if (args[0] === chats) {
        Object.defineProperty(directory, Symbol.asyncIterator, {
          value: async function* () {
            try {
              yield entries.get(legacyName)!;
              yield entries.get(collisionName)!;
              for (let index = 0; index < 10_001; index += 1) {
                yield entries.get("unrelated")!;
              }
              yield entries.get(exactName)!;
              throw new Error("Discovery continued after the exact JSONL match");
            } finally {
              await directory.close();
            }
          },
        });
      }
      return directory;
    });
    try {
      expect(
        await readGeminiCliNativeHistory({
          homeDir,
          cliSessionId,
          terminalText: "Recorded.",
          startedAt: Date.parse(timestamp),
          maxChars: 64,
        }),
      ).toEqual({ terminalMessageId: "reply", toolResults: [] });
    } finally {
      spy.mockRestore();
    }
  }));
