import path from "node:path";
import { expect, it } from "vitest";
import { suppliedConversationFiles } from "./supplied-conversation-files.js";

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
    ],
  });
  expect([...files]).toEqual([
    ["/incoming/chat", "chat.md"],
    [path.join(workspace, "chat two, January.txt"), "chat two, January.txt"],
    [path.join(workspace, "minutes.txt"), "minutes.txt"],
    [path.join(workspace, "notes/one.md"), "notes/one.md"],
  ]);
});
