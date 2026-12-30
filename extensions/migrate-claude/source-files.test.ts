import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { resolvePreferredOpenClawTmpDir, tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildClaudeMigrationProvider } from "./provider.js";
import { makeContext, writeFile } from "./test/provider-helpers.js";

let workspace: Awaited<ReturnType<typeof tempWorkspace>>;
let ctx: ReturnType<typeof makeContext>;
const provider = buildClaudeMigrationProvider();
const posixIt = it.skipIf(process.platform === "win32");
const at = (...parts: string[]) => path.join(workspace.dir, ...parts);

beforeEach(async () => {
  workspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-claude-source-files-",
  });
  ctx = makeContext({
    source: at("project"),
    workspaceDir: at("target"),
    stateDir: at("state"),
    reportDir: at("report"),
  });
});

afterEach(() => workspace.cleanup());

async function withFifoContents(file: string, content: string, run: () => Promise<void>) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  execFileSync("mkfifo", [file]);
  const writer = spawn(
    process.execPath,
    ["-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", file, content],
    { stdio: "ignore" },
  );
  const closed = new Promise<void>((resolve, reject) => {
    writer.once("error", reject);
    writer.once("close", () => resolve());
  });
  try {
    await run();
  } finally {
    writer.kill("SIGKILL");
    await closed;
  }
}

posixIt("ignores a FIFO in place of optional Claude settings", async () => {
  await writeFile(at("project", "CLAUDE.md"), "# Instructions\n");
  await withFifoContents(
    at("project", ".claude/settings.json"),
    '{"env":{"FROM_FIFO":"must not import"}}',
    async () => {
      const plan = await provider.plan(ctx);
      expect(plan.items.map((item) => item.id)).toEqual(["workspace:CLAUDE.md"]);
    },
  );
});

posixIt.each([
  ["CLAUDE.md", "AGENTS.md"],
  [".claude/commands/review.md", "skills/claude-command-review/SKILL.md"],
])(
  "rejects a FIFO replacing planned %s without changing the destination",
  async (sourcePath, targetPath) => {
    const source = at("project", sourcePath);
    const target = at("target", targetPath);
    await writeFile(source, "# Reviewed source\n");
    const plan = await provider.plan(ctx);
    await writeFile(target, "# Existing operator content\n");
    await fs.unlink(source);
    await withFifoContents(source, "# Pipe content must not be imported\n", async () => {
      const result = await provider.apply({ ...ctx, overwrite: true }, plan);
      expect(result.summary).toMatchObject({ migrated: 0, errors: 1 });
      expect(result.items[0]).toMatchObject({
        status: "error",
        reason: expect.stringContaining("regular file"),
      });
      expect(await fs.readFile(target, "utf8")).toBe("# Existing operator content\n");
      await expect(fs.access(at("report", "item-backups"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
);

posixIt("imports ordinary source files through symlinks", async () => {
  const instructions = await workspace.write("instructions.md", "# Linked instructions\n");
  const settings = await workspace.write("settings.json", '{"env":{"EXAMPLE":"value"}}');
  await fs.mkdir(at("project", ".claude"), { recursive: true });
  await fs.symlink(instructions, at("project", "CLAUDE.md"));
  await fs.symlink(settings, at("project", ".claude/settings.json"));
  const result = await provider.apply(ctx);
  expect(result.summary).toMatchObject({ migrated: 1, errors: 0 });
  expect(result.items.some((item) => item.kind === "manual")).toBe(true);
  expect(await fs.readFile(at("target", "AGENTS.md"), "utf8")).toContain("# Linked instructions\n");
  expect(await fs.readFile(instructions, "utf8")).toBe("# Linked instructions\n");
});

posixIt("imports skill folders through symlinks and skips links to anything else", async () => {
  const content = "# Linked skill\n";
  const linked = at("shared/review-v2/SKILL.md");
  await writeFile(linked, content);
  const notes = await workspace.write("notes.md", "# Not a skill\n");
  const skills = at("project", ".claude/skills");
  await writeFile(path.join(skills, "review-v2/SKILL.md"), "# Own skill\n");
  await fs.mkdir(at("shared/no-skill-file/SKILL.md"), { recursive: true });
  await fs.symlink(at("shared/no-skill-file"), path.join(skills, "no-skill-file"));
  await fs.symlink(path.dirname(linked), path.join(skills, "review"));
  await fs.symlink(notes, path.join(skills, "notes"));
  await fs.symlink(at("missing"), path.join(skills, "broken"));

  const result = await provider.apply(ctx);

  const items = result.items.toSorted((a, b) => a.id.localeCompare(b.id));
  expect(items.map((item) => [item.id, item.source, item.status])).toEqual([
    ["skill:review", path.join(skills, "review"), "migrated"],
    ["skill:review-v2", path.join(skills, "review-v2"), "migrated"],
  ]);
  const target = at("target", "skills/review");
  expect((await fs.lstat(target)).isDirectory()).toBe(true);
  expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe(content);
  expect(await fs.readFile(linked, "utf8")).toBe(content);
});

posixIt(
  "copies links inside a read-only linked skill as files and can overwrite them",
  async () => {
    const skills = at("project", ".claude/skills");
    const shared = at("shared/review");
    await writeFile(path.join(shared, "docs/review.md"), "# First\n");
    await fs.symlink("docs/review.md", path.join(shared, "SKILL.md"));
    await writeFile(path.join(shared, "lib/check.sh"), "check\n");
    await fs.symlink("lib", path.join(shared, "scripts"));
    await fs.mkdir(skills, { recursive: true });
    await fs.symlink(shared, path.join(skills, "review"));
    await fs.chmod(shared, 0o555);

    const first = await provider.apply(ctx);
    await fs.writeFile(path.join(shared, "docs/review.md"), "# Second\n");
    const second = await provider.apply({ ...ctx, overwrite: true });
    await fs.chmod(shared, 0o755);
    await fs.rm(shared, { recursive: true });

    expect([first.items[0]?.status, second.items[0]?.status]).toEqual(["migrated", "migrated"]);
    const target = at("target", "skills/review");
    expect((await fs.lstat(path.join(target, "SKILL.md"))).isFile()).toBe(true);
    expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe("# Second\n");
    expect(await fs.readFile(path.join(target, "scripts/check.sh"), "utf8")).toBe("check\n");
    const backupPath = String(second.items[0]?.details?.backupPath);
    expect(await fs.readFile(path.join(backupPath, "SKILL.md"), "utf8")).toBe("# First\n");
  },
);

posixIt("does not overwrite through a workspace skill that is itself a link", async () => {
  const skills = at("project", ".claude/skills");
  await writeFile(at("shared/review/SKILL.md"), "# Incoming\n");
  await fs.mkdir(skills, { recursive: true });
  await fs.symlink(at("shared/review"), path.join(skills, "review"));
  const elsewhere = at("elsewhere/SKILL.md");
  await writeFile(elsewhere, "# Keep\n");
  await fs.mkdir(at("target", "skills"), { recursive: true });
  await fs.symlink(path.dirname(elsewhere), at("target", "skills/review"));

  const result = await provider.apply({ ...ctx, overwrite: true });

  expect(result.items[0]?.status).not.toBe("migrated");
  expect(await fs.readFile(elsewhere, "utf8")).toBe("# Keep\n");
});

posixIt("writes nothing for a linked skill that cannot be copied whole", async () => {
  const skills = at("project", ".claude/skills");
  await fs.mkdir(skills, { recursive: true });
  const outside = await workspace.write("private.md", "private\n");
  for (const name of ["outside", "loop", "alias", "changed", "replaced"]) {
    await writeFile(at("shared", name, "SKILL.md"), "# Skill\n");
    await fs.symlink(at("shared", name), path.join(skills, name));
  }
  await fs.symlink(outside, at("shared/outside/notes.md"));
  await fs.symlink("..", at("shared/loop/parent"));
  await writeFile(at("shared/alias/one/notes.md"), "notes\n");
  await writeFile(at("shared/alias/two/notes.md"), "notes\n");
  await fs.symlink("../two", at("shared/alias/one/next"));
  await fs.symlink("../one", at("shared/alias/two/next"));
  const plan = await provider.plan(ctx);
  await fs.rm(at("shared/changed/SKILL.md"));
  await fs.mkdir(at("shared/changed/SKILL.md"));
  await fs.rm(path.join(skills, "replaced"));
  await fs.mkdir(path.join(skills, "replaced/SKILL.md"), { recursive: true });

  const result = await provider.apply(ctx, plan);

  expect(result.items.map((item) => item.status)).toEqual(Array(5).fill("error"));
  const reasons = new Map(result.items.map((item) => [item.id, item.reason]));
  expect(reasons.get("skill:outside")).toMatch(/^notes\.md links outside/u);
  expect(reasons.get("skill:loop")).toMatch(/^parent links outside/u);
  expect(reasons.get("skill:alias")).toMatch(/next links outside/u);
  await expect(fs.lstat(at("target", "skills"))).rejects.toThrow("ENOENT");
});

posixIt("leaves a Claude skill alone when it links to the workspace copy", async () => {
  const hosted = at("target", "skills/review");
  await writeFile(path.join(hosted, "docs.md"), "# Hosted\n");
  await fs.symlink("docs.md", path.join(hosted, "SKILL.md"));
  const skills = at("project", ".claude/skills");
  await fs.mkdir(skills, { recursive: true });
  await fs.symlink(hosted, path.join(skills, "review"));

  const result = await provider.apply({ ...ctx, overwrite: true });

  expect(result.items[0]?.status).toBe("error");
  expect(await fs.readlink(path.join(hosted, "SKILL.md"))).toBe("docs.md");
});

posixIt("keeps skill copies inside the workspace skills folder", async () => {
  const skills = at("project", ".claude/skills");
  await writeFile(at("shared/review/SKILL.md"), "# Skill\n");
  await fs.mkdir(skills, { recursive: true });
  await fs.symlink(at("shared/review"), path.join(skills, "%.."));
  await writeFile(path.join(skills, "%./SKILL.md"), "# Skill\n");
  await fs.symlink(at("shared/review"), path.join(skills, "nested"));
  await fs.mkdir(at("target"), { recursive: true });
  await fs.symlink(at("shared/review"), at("target", "skills"));

  const result = await provider.apply({ ...ctx, overwrite: true });

  expect(result.items.map((item) => [item.id, item.status])).toEqual([["skill:nested", "error"]]);
  expect(await fs.readdir(at("shared/review"))).toEqual(["SKILL.md"]);
});
