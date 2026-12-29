import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import { createOpenClawCodingTools } from "./agent-tools.js";
import { isMemoryFilePath } from "./private-memory-write.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { createHostSandboxFsBridge } from "./test-helpers/host-sandbox-fs-bridge.js";
import { createBaseOnlyToolConstructionPlan } from "./test-helpers/tool-construction-plan.js";

const REFUSAL = "Memory saving is off in this private session (/private off)";

async function withTools(
  options: { sandboxed: boolean; privateSession: boolean },
  run: (context: {
    root: string;
    call: (name: string, args: unknown) => Promise<unknown>;
  }) => Promise<void>,
) {
  await withStateDirEnv("openclaw-private-memory-write-", async ({ tempRoot }) => {
    const root = path.join(tempRoot, "workspace");
    await fs.mkdir(path.join(root, "memory"), { recursive: true });
    await fs.writeFile(path.join(root, "MEMORY.md"), "before\n");
    await fs.writeFile(path.join(root, "notes.txt"), "note\n");
    const tools = createOpenClawCodingTools({
      config: {
        agents: { defaults: { workspace: root } },
        tools: { codeMode: false, toolSearch: false, exec: { applyPatch: { enabled: true } } },
      },
      workspaceDir: root,
      sandbox: options.sandboxed
        ? createSandboxTestContext({
            overrides: {
              workspaceDir: root,
              agentWorkspaceDir: root,
              containerWorkdir: "/workspace",
              fsBridge: createHostSandboxFsBridge(root),
            },
          })
        : undefined,
      senderIsOwner: true,
      agentId: "main",
      sessionKey: "agent:main:private:sealed",
      privateSession: options.privateSession,
      modelProvider: "openai",
      modelId: "gpt-4.1",
      toolConstructionPlan: { ...createBaseOnlyToolConstructionPlan(), includeShellTools: true },
    });
    await run({
      root,
      call: async (name, args) => {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool).toBeDefined();
        return await tool!.execute(`call-${name}`, args);
      },
    });
  });
}

const patch = (body: string) => ({ input: `*** Begin Patch\n${body}\n*** End Patch` });

describe.each([
  { place: "host", sandboxed: false },
  { place: "sandbox", sandboxed: true },
])("private session memory writes on the $place", ({ sandboxed }) => {
  it.each([
    ["write", { path: "MEMORY.md", content: "after\n" }],
    ["write", { path: "memory/2026-01-01.md", content: "after\n" }],
    ["edit", { path: "MEMORY.md", edits: [{ oldText: "before", newText: "after" }] }],
    ["apply_patch", patch("*** Update File: MEMORY.md\n@@\n-before\n+after")],
    ["apply_patch", patch("*** Add File: memory/2026-01-01.md\n+after")],
    [
      "apply_patch",
      patch("*** Update File: notes.txt\n*** Move to: memory/2026-01-01.md\n@@\n-note\n+after"),
    ],
    ["write", { path: "memory/.dreams/2026-01-01.md", content: "after\n" }],
    ["apply_patch", patch("*** Add File: memory/.dreams/2026-01-01.md\n+after")],
    ["apply_patch", patch("*** Delete File: MEMORY.md")],
    ["apply_patch", patch("*** Add File: added.txt\n+added\n*** Delete File: MEMORY.md")],
    [
      "apply_patch",
      patch("*** Update File: MEMORY.md\n*** Move to: moved.txt\n@@\n-before\n+after"),
    ],
  ])("refuses %s %j", async (name, args) => {
    await withTools({ sandboxed, privateSession: true }, async ({ root, call }) => {
      await expect(call(name, args)).rejects.toThrow(REFUSAL);
      expect(await fs.readFile(path.join(root, "MEMORY.md"), "utf8")).toBe("before\n");
      expect(await fs.readFile(path.join(root, "notes.txt"), "utf8")).toBe("note\n");
      expect(await fs.readdir(path.join(root, "memory"))).toEqual([]);
      expect((await fs.readdir(root)).toSorted()).toEqual(["MEMORY.md", "memory", "notes.txt"]);
    });
  });

  it("still writes files outside memory", async () => {
    await withTools({ sandboxed, privateSession: true }, async ({ root, call }) => {
      await call("write", { path: "todo.txt", content: "todo\n" });
      await call("edit", { path: "notes.txt", edits: [{ oldText: "note", newText: "edited" }] });
      await call("apply_patch", patch("*** Add File: added.txt\n+added"));
      await call("apply_patch", patch("*** Add File: gone.txt\n+gone"));
      await call("apply_patch", patch("*** Delete File: gone.txt"));
      await expect(fs.access(path.join(root, "gone.txt"))).rejects.toThrow("ENOENT");
      expect(await fs.readFile(path.join(root, "todo.txt"), "utf8")).toBe("todo\n");
      expect(await fs.readFile(path.join(root, "notes.txt"), "utf8")).toBe("edited\n");
      expect(await fs.readFile(path.join(root, "added.txt"), "utf8")).toBe("added\n");
    });
  });

  it("leaves memory writes alone in a normal session", async () => {
    await withTools({ sandboxed, privateSession: false }, async ({ root, call }) => {
      await call("write", { path: "MEMORY.md", content: "after\n" });
      expect(await fs.readFile(path.join(root, "MEMORY.md"), "utf8")).toBe("after\n");
    });
  });
});

it("refuses a write that reaches a memory file through a linked directory", async () => {
  await withTools({ sandboxed: false, privateSession: true }, async ({ root, call }) => {
    await fs.symlink(path.join(root, "memory"), path.join(root, "alias"), "dir");
    await expect(
      call("write", { path: "alias/2026-01-01.md", content: "after\n" }),
    ).rejects.toThrow(REFUSAL);
    expect(await fs.readdir(path.join(root, "memory"))).toEqual([]);
  });
});

it.each([
  "Memory/2026-01-01.md",
  "memory/2026-01-01.MD",
  "User.md",
  "Users/juno/user.md",
  "memory/.dreams/a.md",
])("treats %s as a memory file whatever its letter case", async (relativePath) => {
  await withStateDirEnv("openclaw-private-memory-case-", async ({ tempRoot }) => {
    await expect(
      isMemoryFilePath({ root: tempRoot }, path.join(tempRoot, relativePath)),
    ).resolves.toBe(true);
  });
});
