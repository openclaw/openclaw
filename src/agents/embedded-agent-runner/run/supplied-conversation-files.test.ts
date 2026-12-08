import path from "node:path";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import { createReadTool } from "../../sessions/tools/read.js";
import {
  createSuppliedConversationFileReader,
  suppliedConversationFiles,
} from "./supplied-conversation-files.js";

it("selects current text attachments and explicitly listed workspace transcripts", () => {
  const workspace = path.resolve("task");
  const files = suppliedConversationFiles({
    workspace,
    workspaceInstructions: [
      {
        path: path.join(workspace, "AGENTS.md"),
        content:
          "See private.md.\nThe supplied conversation files are in notes/. Available files: notes/one.md, ../other.md",
      },
      { path: path.join(workspace, "NOTES.md"), content: "Conversation files: private.md" },
    ],
    userContent: "Conversation files: `chat two, January.txt`, minutes.txt.",
    media: [
      { path: "/incoming/chat", fileName: "chat.md", contentType: "text/markdown" },
      { path: "/incoming/old.txt", source: "quote" },
      { path: "/incoming/second", fileName: "chat.md", contentType: "text/markdown" },
    ],
  });
  expect([...files]).toEqual([
    ["/incoming/chat", { path: "chat.md", attachment: 1 }],
    ["/incoming/second", { path: "chat.md", attachment: 2 }],
    [path.join(workspace, "chat two, January.txt"), { path: "chat two, January.txt" }],
    [path.join(workspace, "minutes.txt"), { path: "minutes.txt" }],
    [path.join(workspace, "notes/one.md"), { path: "notes/one.md" }],
  ]);
});

it("visits complete source lines only for the supplied file selection", async () => {
  const workspace = path.resolve("workspace");
  const completeLines = "Gate 9\n" + "Meeting notes.\n".repeat(2_000) + "Revised gate 12\n";
  const bytes = Buffer.from(completeLines + "More meeting notes. ".repeat(15_000));
  const readFile = vi.fn(async () => bytes);
  const [definition] = toToolDefinitions([
    createReadTool(workspace, {
      operations: { access: async () => {}, readFile },
    }),
  ]);
  if (!definition) {
    throw new Error("Expected the core read definition");
  }
  let changeSelection = false;
  let list = "notes.txt";
  const read = createSuppliedConversationFileReader({
    workspace,
    workspaceInstructions: [],
    currentInput: () => ({ userContent: `Conversation files: ${list}` }),
    session: { getActiveToolNames: () => ["read"], getToolDefinition: () => definition },
    context: { runtime: "openclaw", runId: "file-search" },
    getExecutor: () => async (call) => {
      const args = asNonArrayRecord(call.input);
      const result = await definition.execute(
        call.toolCallId,
        changeSelection ? { ...args, path: "renamed.txt" } : args,
        call.signal,
        undefined,
        {} as never,
      );
      return call.acceptResultBeforeProjection(result);
    },
  });
  const visit = vi.fn();
  expect(await read(visit, "original")).toBe(false);
  expect(visit.mock.calls).toEqual([[{ path: "notes.txt" }, completeLines]]);
  changeSelection = true;
  visit.mockClear();
  expect(await read(visit, "changed")).toBe(false);
  expect(visit).not.toHaveBeenCalled();
  expect(readFile).toHaveBeenCalledTimes(1);
  changeSelection = false;
  list = Array.from({ length: 65 }, (_, i) => `empty-${i}.txt`).join(", ");
  readFile.mockClear().mockResolvedValue(Buffer.alloc(0));
  expect(await read(visit, "empty-files")).toBe(false);
  expect(readFile).toHaveBeenCalledTimes(64);
});
