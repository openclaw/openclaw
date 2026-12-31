import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { resolvePreferredOpenClawTmpDir, tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildClaudeMigrationProvider } from "./provider.js";
import { makeContext, writeFile } from "./test/provider-helpers.js";

const cleanupOutcome = vi.hoisted(() => ({ current: undefined as string | Error | undefined }));

vi.mock("openclaw/plugin-sdk/temp-path", async (importOriginal) => {
  const original = await importOriginal<typeof import("openclaw/plugin-sdk/temp-path")>();
  return {
    ...original,
    tempWorkspace: async (options: Parameters<typeof original.tempWorkspace>[0]) => {
      const created = await original.tempWorkspace(options);
      const outcome = cleanupOutcome.current;
      if (outcome === undefined || options.prefix !== "openclaw-claude-skill-") {
        return created;
      }
      const cleanup = async () => {
        await created.cleanup();
        if (outcome instanceof Error) {
          throw outcome;
        }
        return outcome;
      };
      return { dir: created.dir, cleanup };
    },
  };
});

let workspace: Awaited<ReturnType<typeof tempWorkspace>>;
let ctx: ReturnType<typeof makeContext>;
let home: ReturnType<typeof makeContext>;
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
  home = { ...ctx, source: at("home/.claude") };
  vi.stubEnv("CLAUDE_CONFIG_DIR", home.source);
});

afterEach(async () => {
  cleanupOutcome.current = undefined;
  vi.unstubAllEnvs();
  await workspace.cleanup();
});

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

const skillLink = async (name: string, target: string, dir = "home/.claude/skills") => {
  await fs.mkdir(at(dir), { recursive: true });
  await fs.symlink(target, at(dir, name));
};
const statuses = (items: readonly { id: string; kind: string; status: string }[]) =>
  Object.fromEntries(
    items.filter((item) => item.kind === "skill").map((item) => [item.id, item.status]),
  );

posixIt("imports linked skill folders and ignores links to anything else", async () => {
  const shared = at("home/.agents/skills/review-v2");
  await writeFile(path.join(shared, "SKILL.md"), "# Linked skill\n");
  await writeFile(at("home/.claude/skills/review-v2/SKILL.md"), "# Own skill\n");
  await fs.mkdir(at("no-skill-file/SKILL.md"), { recursive: true });
  const notes = await workspace.write("notes.md", "# Not a skill\n");
  await skillLink("review", shared);
  await skillLink("no-skill-file", at("no-skill-file"));
  await skillLink("notes", notes);
  await skillLink("broken", at("missing"));

  const result = await provider.apply(home);

  expect(statuses(result.items)).toEqual({
    "skill:review": "migrated",
    "skill:review-v2": "migrated",
  });
  expect(result.items.find((item) => item.id === "skill:review")?.source).toBe(
    at("home/.claude/skills/review"),
  );
  expect(result.warnings?.join("\n")).not.toContain("Skipped linked");
  expect((await fs.lstat(at("target/skills/review"))).isDirectory()).toBe(true);
  expect(await fs.readFile(at("target/skills/review/SKILL.md"), "utf8")).toBe("# Linked skill\n");
});

posixIt(
  "copies links inside a read-only linked skill as files and can overwrite them",
  async () => {
    const shared = at("shared/review");
    await writeFile(path.join(shared, "docs/review.md"), "# First\n");
    await fs.symlink("docs/review.md", path.join(shared, "SKILL.md"));
    await writeFile(path.join(shared, "lib/check.sh"), "check\n");
    await fs.symlink("lib", path.join(shared, "scripts"));
    await skillLink("review", shared);
    await fs.chmod(shared, 0o555);

    const first = await provider.apply(home);
    await fs.writeFile(path.join(shared, "docs/review.md"), "# Second\n");
    const second = await provider.apply({ ...home, overwrite: true });
    await fs.chmod(shared, 0o755);
    await fs.rm(shared, { recursive: true });

    expect([statuses(first.items), statuses(second.items)]).toEqual([
      { "skill:review": "migrated" },
      { "skill:review": "migrated" },
    ]);
    const target = at("target/skills/review");
    expect((await fs.lstat(path.join(target, "SKILL.md"))).isFile()).toBe(true);
    expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe("# Second\n");
    expect(await fs.readFile(path.join(target, "scripts/check.sh"), "utf8")).toBe("check\n");
    const item = second.items.find((entry) => entry.id === "skill:review");
    const backupPath = String(item?.details?.backupPath);
    expect(await fs.readFile(path.join(backupPath, "SKILL.md"), "utf8")).toBe("# First\n");
  },
);

posixIt("does not overwrite through a workspace skill that is itself a link", async () => {
  await writeFile(at("shared/review/SKILL.md"), "# Incoming\n");
  await skillLink("review", at("shared/review"));
  await writeFile(at("elsewhere/SKILL.md"), "# Keep\n");
  await skillLink("review", at("elsewhere"), "target/skills");

  const result = await provider.apply({ ...home, overwrite: true });

  expect(statuses(result.items)["skill:review"]).not.toBe("migrated");
  expect(await fs.readFile(at("elsewhere/SKILL.md"), "utf8")).toBe("# Keep\n");
});

posixIt("writes nothing for a linked skill that cannot be copied whole", async () => {
  const outside = await workspace.write("private.md", "private\n");
  for (const name of ["outside", "loop", "alias", "changed", "replaced"]) {
    await writeFile(at("shared", name, "SKILL.md"), "# Skill\n");
    await skillLink(name, at("shared", name));
  }
  await fs.symlink(outside, at("shared/outside/no\u001b[2Jtes.md"));
  await fs.symlink("..", at("shared/loop/parent"));
  await writeFile(at("shared/alias/one/notes.md"), "notes\n");
  await writeFile(at("shared/alias/two/notes.md"), "notes\n");
  await fs.symlink("../two", at("shared/alias/one/next"));
  await fs.symlink("../one", at("shared/alias/two/next"));
  const plan = await provider.plan(home);
  await fs.rm(at("shared/changed/SKILL.md"));
  await fs.mkdir(at("shared/changed/SKILL.md"));
  await fs.rm(at("home/.claude/skills/replaced"));
  await fs.mkdir(at("home/.claude/skills/replaced/SKILL.md"), { recursive: true });

  const result = await provider.apply(home, plan);

  expect(Object.values(statuses(result.items))).toEqual(Array(5).fill("error"));
  const reasons = new Map(result.items.map((item) => [item.id, item.reason]));
  expect(reasons.get("skill:outside")).toMatch(/^notes\.md links outside/u);
  expect(reasons.get("skill:loop")).toMatch(/^parent links outside/u);
  expect(reasons.get("skill:alias")).toMatch(/next links outside/u);
  await expect(fs.lstat(at("target/skills"))).rejects.toThrow("ENOENT");
});

posixIt("warns about links it cannot import and still imports the rest", async () => {
  await writeFile(at("home/.claude/skills/code-review/SKILL.md"), "# Ordinary\n");
  await writeFile(at("home/.claude/skills/skill:lint/SKILL.md"), "# Ordinary\n");
  await writeFile(at("home/.claude/skills/%./SKILL.md"), "# Dot\n");
  await writeFile(at("target/skills/hosted/SKILL.md"), "# Hosted\n");
  await writeFile(at("target/skills/existing/SKILL.md"), "# Existing\n");
  await writeFile(at("shared/SKILL.md"), "# Linked\n");
  for (const name of ["code+review", "skill:code-review", "%..", "lint", "existing"]) {
    await skillLink(name, at("shared"));
  }
  await skillLink("hosted", at("target/skills/hosted"));

  const plan = await provider.plan(home);
  const result = await provider.apply(home, plan);

  expect(statuses(result.items)).toEqual({
    "skill:code-review": "migrated",
    "skill:skill-lint": "migrated",
  });
  expect(result.summary.conflicts).toBe(0);
  const skipped = plan.warnings?.filter((warning) => warning.startsWith("Skipped linked"));
  const reasonFor = (name: string) => skipped?.find((warning) => warning.includes(`"${name}"`));
  expect(skipped).toHaveLength(6);
  expect(reasonFor("code+review")).toContain("Rename the link using only");
  expect(reasonFor("skill:code-review")).toContain("Rename the link using only");
  expect(reasonFor("%..")).toContain("Rename the link using only");
  expect(reasonFor("lint")).toContain("uses the same name");
  expect(reasonFor("existing")).toContain("Rerun with --overwrite");
  expect(reasonFor("hosted")).toMatch(/overlap\. Move the skill .* different workspace/u);
  expect(result.warnings).toEqual(expect.arrayContaining(skipped ?? []));
  expect(await fs.readFile(at("target/skills/hosted/SKILL.md"), "utf8")).toBe("# Hosted\n");
});

posixIt.each(["project", "project/.claude", "copied/.claude"])(
  "does not follow skill links when importing %s",
  async (source) => {
    const skills = source.endsWith(".claude") ? `${source}/skills` : `${source}/.claude/skills`;
    await writeFile(at("outside/SKILL.md"), "# Outside\n");
    await writeFile(at(skills, "own/SKILL.md"), "# Own\n");
    await skillLink("review", at("outside"), skills);

    const plan = await provider.plan({ ...ctx, source: at(source) });

    expect(statuses(plan.items)).toEqual({ "skill:own": "planned" });
    expect(plan.items.some((item) => item.source?.includes("review"))).toBe(false);
    expect(plan.warnings?.join("\n")).toContain('"review". Links are followed only in your own');

    await fs.rename(at(skills, "own"), at("moved"));
    await skillLink("own", at("outside"), skills);
    const result = await provider.apply({ ...ctx, source: at(source) }, plan);

    expect(result.items.find((item) => item.id === "skill:own")).toMatchObject({
      status: "error",
      reason: expect.stringContaining("became a link after planning"),
    });
    await expect(fs.lstat(at("target/skills"))).rejects.toThrow("ENOENT");
  },
);

posixIt.each(["identity-mismatch", "indeterminate", new Error("busy")])(
  "warns about unconfirmed cleanup (%s) without changing the item",
  async (outcome) => {
    cleanupOutcome.current = outcome;
    for (const name of ["bad", "good"]) {
      await writeFile(at("shared", name, "SKILL.md"), "# Skill\n");
      await writeFile(at("target/skills", name, "SKILL.md"), "# Old\n");
      await skillLink(name, at("shared", name));
    }
    await fs.symlink("..", at("shared/bad/parent"));

    const result = await provider.apply({ ...home, overwrite: true });

    const bad = result.items.find((item) => item.id === "skill:bad");
    const good = result.items.find((item) => item.id === "skill:good");
    expect(bad).toMatchObject({ status: "error" });
    expect(bad?.reason).toMatch(/^parent links outside .* rerun the migration\.$/u);
    expect(good?.status).toBe("migrated");
    expect(good?.reason).toBeUndefined();
    expect(good?.details?.backupPath).toEqual(expect.any(String));
    expect(result.summary).toMatchObject({ migrated: 1, errors: 1 });
    const warnings = result.warnings?.filter((warning) => warning.includes("temporary folder"));
    expect(warnings).toHaveLength(2);
    expect(warnings?.[0]).toContain(String(outcome));
  },
);
