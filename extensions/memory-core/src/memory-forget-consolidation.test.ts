import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { createOpenClawCodingTools } from "openclaw/plugin-sdk/agent-harness";
import { describe, expect, it } from "vitest";
import { memoryForgetHarness, memoryOrigin } from "./memory-forget.suite.test-support.js";

const h = memoryForgetHarness();

describe("memory forget", () => {
  const { forget, readText } = h;
  it("warns and preserves historical untraceable highlights in DREAMS.md", async () => {
    await h.seedSession("target");
    await h.recordOrigins([memoryOrigin("historical", "target")]);
    const diaryPath = h.path("DREAMS.md");
    const historical =
      "# Dream Diary\n## Memory Consolidation History\n- Highlights:\n  - `+ <!-- openclaw-memory-promotion:historical -->`\n  - `+ Untraceable historical fact.`\n";
    await fs.writeFile(diaryPath, historical);
    const preview = await forget({ sessionIds: ["target"], dryRun: true });
    expect(preview.refusals).toEqual([expect.stringContaining("review them manually")]);
    expect(preview.artifacts.memoryFiles).toBe(0);
    const report = await forget({ sessionIds: ["target"] });
    expect(report.refusals).toEqual(preview.refusals);
    expect(await readText(diaryPath)).toBe(historical);
    const repeated = await forget({ sessionIds: ["target"], dryRun: true });
    expect(repeated.refusals).toEqual(preview.refusals);
  });

  it("removes only the selected historical session highlight, not its following sibling", async () => {
    await h.seedSession("target");
    const diaryPath = h.path("DREAMS.md");
    const selected =
      "  - `+ Session ID: target; Selected private fact.`\n    Selected continuation.";
    const survivor =
      "  - `+ Keep this unrelated historical fact.`\n<!-- openclaw-memory-promotion:unrelated -->\n- Unrelated adjacent marked entry.";
    const heading = "## Memory Consolidation History\n";
    await fs.writeFile(diaryPath, `${heading}${selected}\n${survivor}\n`);
    const report = await forget({ sessionIds: ["target"] });
    expect(await readText(diaryPath)).toBe(`${heading}${survivor}\n`);
    expect(report.refusals).toEqual([expect.stringContaining("review them manually")]);
  });
});

describe("memory forget curated writes", () => {
  const forget = (dryRun = false) => h.forget({ sessionIds: ["target"], dryRun });
  async function expectCuratedWrites(
    content: string,
    writes: Awaited<ReturnType<typeof forget>>["curatedWrites"],
  ) {
    const preview = await forget(true);
    expect(preview.curatedWrites).toEqual(writes);
    expect(await h.read("MEMORY.md")).toBe(content);
    const report = await forget();
    expect(report).toEqual({ ...preview, dryRun: false });
    expect(report.artifacts.memoryFiles).toBe(0);
    expect(await h.read("MEMORY.md")).toBe(content);
  }

  const toolCall = (id: string, name: string, args: unknown) => ({
    type: "toolCall",
    id,
    name,
    arguments: args,
  });

  it.each(["Reason", "Source"])(
    "reports a session-memory capture with a %s header",
    async (field) => {
      await h.seedSession("target");
      const capture = (sessionId: string) =>
        `# Session: 2026-08-26 12:34:56 UTC\n\n- **Session Key**: agent:main:${sessionId}\n- **Session ID**: ${sessionId}\n- **${field}**: reset\n\n## Conversation Summary\n\nA captured private fact.\n`;
      await fs.mkdir(h.path("memory"), { recursive: true });
      await h.write("memory/target.md", capture("target"));
      await h.write("memory/survivor.md", capture("survivor"));
      const { mtimeMs: observedAt } = await fs.stat(h.path("memory/target.md"));
      const preview = await forget(true);
      expect(preview.curatedWrites).toEqual([{ relativePath: "memory/target.md", observedAt }]);
      expect(await h.read("memory/target.md")).toBe(capture("target"));
      const report = await forget();
      expect(report.curatedWrites).toEqual(preview.curatedWrites);
      expect(report.artifacts.memoryFiles).toBe(0);
      expect(await h.read("memory/target.md")).toBe(capture("target"));
      expect(await h.read("memory/survivor.md")).toBe(capture("survivor"));
    },
  );

  it.each(["relative", "file-url"])(
    "reports a session-authored %s memory write without deleting unattributable content",
    async (kind) => {
      await h.seedSession("target");
      const curatedContent = "# Long-Term Memory\nThe launch code is violet.\n";
      const writeTool = createOpenClawCodingTools({
        workspaceDir: h.workspaceDir,
        config: h.cfg,
        sessionId: "target",
        sessionKey: "agent:main:target",
        senderIsOwner: true,
      }).find((tool) => tool.name === "write");
      expect(writeTool).toBeDefined();
      const recordedPath =
        kind === "file-url" ? pathToFileURL(h.path("MEMORY.md")).href : "MEMORY.md";
      await writeTool!.execute("write-curated-memory", {
        path: recordedPath,
        content: curatedContent,
      });
      await h.append("target", {
        role: "assistant",
        content: [toolCall("observed-write", "write", { path: recordedPath })],
      });

      await expectCuratedWrites(curatedContent, [
        { relativePath: "MEMORY.md", observedAt: expect.any(Number) },
      ]);
    },
  );

  it("reports harness memory writes from selected live and archived transcripts without observer state", async () => {
    await h.seedSession("survivor");
    await h.seedSession("target");
    const observedAt = Date.parse("2026-08-26T12:34:56.000Z");
    const memoryContent = "# Long-Term Memory\nA harness-authored private fact.\n";
    await fs.mkdir(h.path("memory"), { recursive: true });
    await h.write("MEMORY.md", memoryContent);
    await h.write("USER.md", "# User\n");
    await fs.writeFile(h.path("memory", "profile.md"), "# Profile\n");
    const patchInput = [
      "*** Begin Patch",
      "*** Update File: MEMORY.md",
      "@@",
      "+A harness-authored private fact.",
      "*** Update File: README.md",
      "@@",
      "+Not a memory file.",
      "*** End Patch",
    ].join("\n");
    await h.append("target", {
      role: "assistant",
      timestamp: observedAt,
      content: [
        toolCall("patch", "apply_patch", { input: patchInput }),
        toolCall("profile", "write", { path: "USER.md" }),
        {
          type: "toolCall",
          id: "nested",
          name: "edit",
          input: { file_path: h.path("memory", "profile.md") },
        },
        toolCall("structured", "apply_patch", {
          changes: [{ path: "memory/structured.md" }, { path: "README.md" }],
        }),
        toolCall("ordinary", "write", { path: "README.md" }),
        toolCall("escaping", "edit", { path: "../MEMORY.md" }),
        toolCall("malformed", "apply_patch", { input: 42 }),
        toolCall("read-only", "read", { path: "MEMORY.md" }),
        toolCall("missing", "write", null),
        null,
      ],
    });
    await h.append("survivor", {
      role: "assistant",
      timestamp: observedAt + 1,
      content: [toolCall("unselected", "write", { path: "memory/keep.md" })],
    });
    const archiveDir = path.join(h.stateDir, "agents", "main", "sessions");
    await fs.mkdir(archiveDir, { recursive: true });
    const archivedMessage = {
      type: "message",
      timestamp: new Date(observedAt + 1).toISOString(),
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "archived",
            name: "edit",
            input: { filePath: "memory/archive.md" },
          },
        ],
      },
    };
    await fs.writeFile(
      path.join(archiveDir, "target.jsonl.deleted.2026-08-26T12-35-00.000Z.zst"),
      zstdCompressSync(`${JSON.stringify(archivedMessage)}\n`),
    );

    await expectCuratedWrites(memoryContent, [
      { relativePath: "MEMORY.md", observedAt },
      { relativePath: "memory/archive.md", observedAt: observedAt + 1 },
      { relativePath: "memory/profile.md", observedAt },
      { relativePath: "memory/structured.md", observedAt },
      { relativePath: "USER.md", observedAt },
    ]);
  });
});
