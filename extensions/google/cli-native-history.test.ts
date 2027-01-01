import type { ReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { captureGeminiCliNativeTurn, readGeminiCliNativeHistory } from "./cli-native-history.js";

it("reads full responses from the selected native JSONL turns", async () =>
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
    const file = path.join(chats, "session-2026-12-31T12-00-12345678.jsonl");
    await fs.writeFile(file, rows.map((row) => JSON.stringify(row)).join("\n"));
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
    await fs.appendFile(file, '\n{"$rewindTo":"unknown"}\n');
    expect(await readGeminiCliNativeHistory(request)).toEqual({
      terminalMessageId: undefined,
      toolResults: [],
    });
    await fs.appendFile(
      file,
      JSON.stringify({ $set: { messages: [user, tool("CHECKPOINT"), reply] } }) + "\n",
    );
    const start = await captureGeminiCliNativeTurn({ homeDir, cliSessionId });
    await fs.appendFile(
      file,
      [
        { ...user, id: "later-user" },
        { ...tool("LATER"), id: "later-read" },
        { ...reply, id: "later-reply" },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    expect(await readGeminiCliNativeHistory({ ...request, start, replyIds: undefined })).toEqual({
      terminalMessageId: "later-reply",
      toolResults: [],
    });
    expect(
      (
        await readGeminiCliNativeHistory({ ...request, replyIds: ["later-reply"] })
      )?.toolResults.map((result) => result.text),
    ).toEqual(['{"output":"LATER","extra":{"kept":true}}']);
    expect(
      (await readGeminiCliNativeHistory(request))?.toolResults.map((result) => result.text),
    ).toEqual(['{"output":"CHECKPOINT","extra":{"kept":true}}']);
    await fs.appendFile(file, JSON.stringify({ $set: { messages: [] } }) + "\n");
    expect(await readGeminiCliNativeHistory(request)).toEqual({
      terminalMessageId: undefined,
      toolResults: [],
    });
  }));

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
    const staleName = "session-stale-12345678.json";
    const collisionName = "session-collision-12345678.jsonl";
    const exactName = "session-current-12345678.jsonl";
    await fs.writeFile(path.join(chats, "unrelated"), "");
    await fs.writeFile(
      path.join(chats, staleName),
      JSON.stringify({
        sessionId: cliSessionId,
        messages: [{ id: "stale", type: "gemini", content: "Recorded.", timestamp }],
      }),
    );
    for (const [name, sessionId] of [
      [collisionName, "12345678-different"],
      [exactName, cliSessionId],
    ] as const) {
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
          async *value() {
            try {
              yield entries.get(staleName)!;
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
      expect(await captureGeminiCliNativeTurn({ homeDir, cliSessionId })).toEqual({
        file: path.join(".gemini", "tmp", "project-name", "chats", exactName),
        position: (await fs.stat(path.join(chats, exactName))).size,
      });
    } finally {
      spy.mockRestore();
    }
  }));

it("applies native amendments without losing or duplicating response batches", async () =>
  withTempDir("gemini-native-history-", async (homeDir) => {
    const chats = path.join(homeDir, ".gemini", "tmp", "project", "chats");
    await fs.mkdir(chats, { recursive: true });
    const cliSessionId = "12345678-1234-4234-8234-123456789abc";
    const timestamp = "2026-12-31T12:00:00.000Z";
    const response = (id: string, output: string) => ({
      functionResponse: { id, name: "read_file", response: { output } },
    });
    const calls = {
      id: "calls",
      type: "gemini",
      toolCalls: [
        { id: "a", name: "read_file", result: [response("a", "OLD-A")] },
        { id: "b", name: "read_file", result: [response("b", "OLD-B")] },
      ],
    };
    const file = path.join(chats, "session-2026-12-31T12-00-12345678.jsonl");
    const append = async (...rows: unknown[]) =>
      fs.appendFile(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await append(
      { sessionId: cliSessionId, projectHash: "project" },
      { id: "user", type: "user", content: "Read both files." },
      calls,
      {
        id: "responses",
        type: "user",
        content: [{ text: "Tool responses" }, response("a", "OLD-A"), response("b", "OLD-B")],
      },
      { id: "reply", type: "gemini", content: "Recorded.", timestamp },
    );
    const request = {
      homeDir,
      cliSessionId,
      terminalText: "Recorded.",
      startedAt: Date.parse(timestamp),
      replyIds: ["reply"],
      maxChars: 1024,
    };
    const recovered = async () =>
      (await readGeminiCliNativeHistory(request))?.toolResults.map((result) => [
        result.toolCallId,
        result.text,
      ]);
    const original = [
      ["a", '{"output":"OLD-A"}'],
      ["b", '{"output":"OLD-B"}'],
    ];
    expect(await recovered()).toEqual(original);
    const batch = [response("a", "NEW-A"), { text: "Tool responses" }, response("b", "NEW-B")];
    await append({
      $patch: {
        updates: [
          {
            id: "calls",
            toolCalls: [
              { id: "a", result: batch },
              { id: "b", result: batch },
              { id: "absent", result: [response("absent", "UNRELATED")] },
            ],
          },
          { id: "responses", content: batch },
          { id: "reply", content: "Revised." },
        ],
      },
    });
    expect(await recovered()).toEqual([
      ["a", '{"output":"NEW-A"}'],
      ["b", '{"output":"NEW-B"}'],
    ]);
    expect((await readGeminiCliNativeHistory(request))?.terminalMessageId).toBeUndefined();
    expect(
      (await readGeminiCliNativeHistory({ ...request, terminalText: "Revised." }))
        ?.terminalMessageId,
    ).toBe("reply");
    await append({ $patch: { id: "calls", toolCalls: [{ id: "a", result: null }] } });
    expect(await recovered()).toEqual([["b", '{"output":"NEW-B"}']]);
    await append(calls);
    expect(await recovered()).toEqual(original);
    await append({ $patch: { id: "responses", content: "A new user request." } });
    expect(await recovered()).toEqual([]);
    await append({ $patch: { orderIds: ["user", "responses", "calls", "reply"] } });
    expect(await recovered()).toEqual(original);
    await append({ $patch: { removeIds: ["calls"] } });
    expect(await recovered()).toEqual([]);
  }));

it("links a resumed reply without reading the old recording body", async () =>
  withTempDir("gemini-native-history-", async (homeDir) => {
    const chats = path.join(homeDir, ".gemini", "tmp", "project", "chats");
    await fs.mkdir(chats, { recursive: true });
    const cliSessionId = "12345678-1234-4234-8234-123456789abc";
    const file = path.join(chats, "session-2026-12-31T12-00-12345678.jsonl");
    const header = { sessionId: cliSessionId, projectHash: "project" };
    await fs.writeFile(
      file,
      [header, { id: "old", type: "gemini", content: "x".repeat(2 * 1024 * 1024) }]
        .map((row) => JSON.stringify(row))
        .join("\n") + "\n",
    );
    const previousSize = (await fs.stat(file)).size;
    const streams: ReadStream[] = [];
    const open = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      const createReadStream = handle.createReadStream.bind(handle);
      vi.spyOn(handle, "createReadStream").mockImplementation((options) => {
        const stream = createReadStream(options);
        streams.push(stream);
        return stream;
      });
      return handle;
    });
    try {
      const start = await captureGeminiCliNativeTurn({ homeDir, cliSessionId });
      expect(start).toEqual({
        file: path.join(".gemini", "tmp", "project", "chats", path.basename(file)),
        position: previousSize,
      });
      const timestamp = "2026-12-31T12:00:00.000Z";
      await fs.appendFile(
        file,
        [
          { $set: { sessionId: cliSessionId } },
          { id: "user", type: "user", content: "Read the file." },
          { id: "reply", type: "gemini", content: "Recorded.", timestamp },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      const request = {
        homeDir,
        cliSessionId,
        start,
        terminalText: "Recorded.",
        startedAt: Date.parse(timestamp),
        maxChars: 1024,
      };
      expect(await readGeminiCliNativeHistory(request)).toEqual({
        terminalMessageId: "reply",
        toolResults: [],
      });
      expect(streams.length).toBeGreaterThan(0);
      expect(streams.reduce((bytes, stream) => bytes + stream.bytesRead, 0)).toBeLessThan(
        previousSize,
      );
      await fs.writeFile(file, JSON.stringify(header) + "\n");
      expect(await readGeminiCliNativeHistory(request)).toBeUndefined();
      expect(await captureGeminiCliNativeTurn({ homeDir })).toEqual({ position: 0 });
      await fs.unlink(file);
      const legacy = {
        ...header,
        messages: [{ id: "old", type: "gemini", content: "Earlier." }],
      };
      await fs.writeFile(file.slice(0, -1), JSON.stringify(legacy));
      const createdDuringResume = await captureGeminiCliNativeTurn({ homeDir, cliSessionId });
      expect(createdDuringResume).toBeDefined();
      await fs.writeFile(
        file,
        [
          header,
          ...legacy.messages,
          { id: "converted-user", type: "user", content: "Read the file." },
          {
            id: "converted-read",
            type: "gemini",
            toolCalls: [
              {
                id: "converted-call",
                name: "read_file",
                result: [{ functionResponse: { response: { output: "AFTER-CONVERSION" } } }],
              },
            ],
          },
          { id: "converted-reply", type: "gemini", content: "Converted.", timestamp },
        ]
          .map((row) => JSON.stringify(row))
          .join("\n") + "\n",
      );
      expect(
        await readGeminiCliNativeHistory({
          ...request,
          start: createdDuringResume,
          terminalText: "Converted.",
          replyIds: ["converted-reply"],
        }),
      ).toMatchObject({
        terminalMessageId: "converted-reply",
        toolResults: [{ text: '{"output":"AFTER-CONVERSION"}' }],
      });
    } finally {
      spy.mockRestore();
    }
  }));
