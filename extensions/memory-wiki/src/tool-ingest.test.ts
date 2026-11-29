import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { expect, it, vi } from "vitest";
import { resolveMemoryWikiConfig } from "./config.js";
import { createMemoryWikiTestHarness } from "./test-helpers.js";
import { createWikiIngestTool } from "./tool-ingest.js";
import { createWikiApplyTool } from "./tool.js";

const { createTempDir } = createMemoryWikiTestHarness();

it("registers only a selected sandbox Markdown file, without overwriting the input or source", async () => {
  const root = await fs.realpath(await createTempDir("wiki-tool-ingest-"));
  const workspaceDir = path.join(root, "workspace");
  const drafts = path.join(workspaceDir, "drafts");
  await fs.mkdir(drafts, { recursive: true });
  const content = "# Synthetic text: café\n";
  const filename = "example.md";
  const file = path.join(drafts, filename);
  await fs.writeFile(file, content);
  await fs.writeFile(path.join(drafts, "large.md"), Buffer.alloc(512 * 1024 + 1, 65));
  await fs.symlink(file, path.join(drafts, "link.md"));
  const vault = path.join(root, "vault");
  const config = {
    ...resolveMemoryWikiConfig({
      vault: { scope: "agent", path: vault },
      ingest: { agentMarkdownDirectories: { research: "drafts" } },
    }),
    agentId: "research",
  };
  let current = true;
  const run = vi.fn<NonNullable<OpenClawPluginToolContext<2>["sandbox"]>["run"]>(
    async ({ argv: [cmd, ...args] }) => {
      try {
        return {
          stdout: execFileSync(cmd, args, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }),
          stderr: "",
          code: 0,
        };
      } catch {
        return { stdout: "", stderr: "", code: 1 };
      }
    },
  );
  const ctx: OpenClawPluginToolContext<2> = {
    agentId: "research",
    sessionKey: "agent:research:main",
    sessionId: "synthetic",
    sandboxed: true,
    sandbox: { workspaceDir, installedSkillRoots: {}, run },
    assertInvocationCurrent() {
      if (!current) throw new Error("Stale invocation");
    },
  };
  expect(createWikiIngestTool(config, { ...ctx, agentId: "other" })).toBeNull();
  expect(createWikiIngestTool(config, { ...ctx, sandboxed: false })).toBeNull();
  const tool = createWikiIngestTool(config, ctx)!;
  await expect(tool.execute("call", { filename: "../example.md" })).rejects.toThrow(/basename/);
  expect(run).not.toHaveBeenCalled();
  await expect(tool.execute("call", { filename: "link.md" })).rejects.toThrow(/regular Markdown/);
  await expect(tool.execute("call", { filename: "large.md" })).rejects.toThrow(/regular Markdown/);
  current = false;
  await expect(tool.execute("call", { filename })).rejects.toThrow(/Stale invocation/);
  await expect(fs.stat(vault)).rejects.toMatchObject({ code: "ENOENT" });
  current = true;
  const result = await tool.execute("call", { filename });
  expect(result.details).toEqual({
    sourceId: expect.stringMatching(/^source\.sandbox-/),
    created: true,
  });
  const page = `${result.details.sourceId.slice("source.".length)}.md`;
  const registered = await fs.readFile(path.join(vault, "sources", page), "utf8");
  expect(registered).toContain(content);
  expect(registered).not.toContain(workspaceDir);
  await createWikiApplyTool(config).execute("citation", {
    op: "create_synthesis",
    title: "Synthetic citation",
    body: "Test only.",
    sourceIds: [result.details.sourceId],
  });
  await expect(
    fs.readFile(path.join(vault, "syntheses", "synthetic-citation.md"), "utf8"),
  ).resolves.toContain(result.details.sourceId);
  await expect(tool.execute("call", { filename })).rejects.toThrow(/already exists/);
  await expect(fs.readFile(file, "utf8")).resolves.toBe(content);
});
