import fs from "node:fs/promises";
import path from "node:path";
import type { CliBackendForkHistoryTurn } from "openclaw/plugin-sdk/cli-backend";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { visitGeminiCliForkHistory } from "./cli-native-history.js";

const nativeId = "12345678-1234-4234-8234-123456789abc";
const epoch = Date.parse("2026-12-31T12:00:00.000Z");
const timestamp = (offset: number) => new Date(epoch + offset).toISOString();
const selected = [{ index: 7, startedAt: epoch + 10, completedAt: epoch + 20 }];

async function withRecording(
  run: (fixture: {
    homeDir: string;
    chats: string;
    file: string;
    write: (rows: unknown[]) => Promise<void>;
    append: (...rows: unknown[]) => Promise<void>;
    read: (
      turns?: readonly CliBackendForkHistoryTurn[],
      id?: string,
    ) => Promise<{
      complete: boolean;
      texts: unknown[];
      replies: number[];
    }>;
  }) => Promise<void>,
) {
  await withTempDir("gemini-fork-history-", async (homeDir) => {
    const chats = path.join(homeDir, ".gemini", "tmp", "workspace", "chats");
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, "session-2026-12-31T12-00-12345678.jsonl");
    const serialize = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
    await run({
      homeDir,
      chats,
      file,
      write: (rows) =>
        fs.writeFile(
          file,
          serialize([{ sessionId: nativeId, projectHash: "native-project" }, ...rows]),
        ),
      append: (...rows) => fs.appendFile(file, serialize(rows)),
      read: async (turns = selected, id = nativeId) => {
        const texts: string[] = [];
        const replies: number[] = [];
        const complete = await visitGeminiCliForkHistory(
          { nativeId: id, env: { GEMINI_CLI_HOME: homeDir }, turns },
          (replyIndex, result) => {
            texts.push(result.text);
            replies.push(replyIndex);
          },
        );
        return { complete, texts, replies };
      },
    });
  });
}

it("recovers selected completed turns across continuations, growth, rewinds and checkpoints", async () =>
  withRecording(async ({ write, append, read }) => {
    const user = { id: "user", type: "user", content: "Read the file.", timestamp: timestamp(10) };
    const tool = (output: string) => ({
      id: "read",
      type: "gemini",
      content: "",
      timestamp: timestamp(11),
      toolCalls: [
        {
          id: "call",
          name: "read_file",
          status: "success",
          resultDisplay: "",
          result: [{ functionResponse: { response: { output } } }],
        },
      ],
    });
    const continuation = {
      id: "continuation",
      type: "user",
      content: [{ text: "System: Please continue." }],
      timestamp: timestamp(12),
    };
    const reply = {
      id: "reply",
      type: "gemini",
      content: "\u001b[32mRecorded.\u001b[0m",
      timestamp: timestamp(13),
    };
    await write([
      {
        id: "old",
        type: "gemini",
        toolCalls: [
          {
            id: "large",
            result: [{ functionResponse: { response: "x".repeat(5 * 1024 * 1024) } }],
          },
        ],
      },
      user,
      tool("CURRENT"),
      continuation,
      reply,
      { id: "future-user", type: "user", content: "Next task", timestamp: timestamp(21) },
      { ...tool("FUTURE"), id: "future-read", timestamp: timestamp(22) },
      { ...reply, id: "future-reply", timestamp: timestamp(23) },
    ]);
    expect(await read()).toEqual({ complete: true, texts: ['{"output":"CURRENT"}'], replies: [7] });
    await append(tool("UPDATED"));
    expect((await read()).texts).toEqual(['{"output":"UPDATED"}']);
    await append({ $rewindTo: "future-user" });
    expect((await read()).texts).toEqual(['{"output":"UPDATED"}']);
    await append({ $set: { messages: [user, tool("CHECKPOINT"), continuation, reply] } });
    expect((await read()).texts).toEqual(['{"output":"CHECKPOINT"}']);
    await append({ $rewindTo: "missing" });
    expect(await read()).toEqual({ complete: false, texts: [], replies: [] });
    await append({ $set: { messages: [user, tool("RESTORED"), continuation, reply] } });
    await append({ $set: { messages: [] } });
    expect((await read()).texts).toEqual([]);
  }));

it("applies native amendments without dropping or duplicating response batches", async () =>
  withRecording(async ({ write, append, read }) => {
    const response = (id: string, output: string) => ({
      functionResponse: { id, name: "read_file", response: { output } },
    });
    const calls = {
      id: "calls",
      type: "gemini",
      timestamp: timestamp(11),
      toolCalls: [
        { id: "a", name: "read_file", result: [response("a", "OLD-A")] },
        { id: "b", name: "read_file", result: [response("b", "OLD-B")] },
      ],
    };
    await write([
      { id: "user", type: "user", content: "Read both files.", timestamp: timestamp(10) },
      calls,
      {
        id: "responses",
        type: "user",
        content: [{ text: "Tool responses" }, response("a", "OLD-A"), response("b", "OLD-B")],
      },
      { id: "reply", type: "gemini", content: "Recorded.", timestamp: timestamp(12) },
    ]);
    const original = ['{"output":"OLD-A"}', '{"output":"OLD-B"}'];
    expect((await read()).texts).toEqual(original);
    const batch = [response("a", "NEW-A"), { text: "Tool responses" }, response("b", "NEW-B")];
    await append({
      $patch: {
        updates: [
          {
            id: "calls",
            toolCalls: [
              { id: "a", result: batch },
              { id: "b", result: batch },
            ],
          },
          { id: "responses", content: batch },
        ],
      },
    });
    expect((await read()).texts).toEqual(['{"output":"NEW-A"}', '{"output":"NEW-B"}']);
    await append({ $patch: { id: "calls", toolCalls: [{ id: "a", result: null }] } });
    expect((await read()).texts).toEqual(['{"output":"NEW-B"}']);
    await append(calls);
    expect((await read()).texts).toEqual(original);
    await append({ $patch: { id: "reply", content: "" } });
    expect(await read()).toEqual({ complete: false, texts: [], replies: [] });
    await append({ $patch: { id: "reply", content: "Recorded." } });
    await append({ $patch: { orderIds: ["user", "responses", "reply", "calls"] } });
    expect((await read()).texts).toEqual([]);
    await append({ $patch: { orderIds: ["user", "responses", "calls", "reply"] } });
    expect((await read()).texts).toEqual(original);
    await append({ $patch: { removeIds: ["calls"] } });
    expect((await read()).texts).toEqual([]);
  }));

it("checks full recording identities and stops discovery after the selected session", async () =>
  withRecording(async ({ chats, file, write, read }) => {
    await write([
      {
        id: "reply",
        type: "gemini",
        content: "Recorded.",
        timestamp: timestamp(12),
        toolCalls: [
          {
            id: "read",
            name: "read_file",
            result: [{ functionResponse: { response: "RECORDED" } }],
          },
        ],
      },
    ]);
    const empty = "session-empty-12345678.jsonl";
    await fs.writeFile(
      path.join(chats, empty),
      JSON.stringify({ sessionId: nativeId, projectHash: "native-project" }) + "\n",
    );
    const collision = "session-collision-12345678.jsonl";
    const legacy = "session-stale-12345678.json";
    await fs.writeFile(
      path.join(chats, collision),
      JSON.stringify({ sessionId: "12345678-other", projectHash: "native-project" }) + "\n",
    );
    await fs.writeFile(
      path.join(chats, legacy),
      JSON.stringify({ sessionId: nativeId, messages: [] }),
    );
    await fs.writeFile(path.join(chats, "unrelated"), "");
    const entries = new Map(
      (await fs.readdir(chats, { withFileTypes: true })).map((entry) => [entry.name, entry]),
    );
    const opendir = fs.opendir.bind(fs);
    using discovery = vi.spyOn(fs, "opendir");
    discovery.mockImplementation(async (...args) => {
      const directory = await opendir(...args);
      if (args[0] === chats) {
        Object.defineProperty(directory, Symbol.asyncIterator, {
          async *value() {
            try {
              yield entries.get(legacy)!;
              yield entries.get(collision)!;
              yield entries.get(empty)!;
              for (let index = 0; index < 10_001; index += 1) {
                yield entries.get("unrelated")!;
              }
              yield entries.get(path.basename(file))!;
              throw new Error("Discovery continued after the selected recording");
            } finally {
              await directory.close();
            }
          },
        });
      }
      return directory;
    });
    expect(await read()).toEqual({ complete: true, texts: ["RECORDED"], replies: [7] });
    expect(await read(selected, "12345678-absent")).toEqual({
      complete: false,
      texts: [],
      replies: [],
    });
  }));
