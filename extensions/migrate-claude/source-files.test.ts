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

posixIt("imports skill folders through symlinks and skips links to anything else", async () => {
  const content = "# Linked skill\n";
  const linked = at("project/shared/review-v2/SKILL.md");
  await writeFile(linked, content);
  const notes = await workspace.write("notes.md", "# Not a skill\n");
  const skills = at("project", ".claude/skills");
  await writeFile(path.join(skills, "review-v2/SKILL.md"), "# Own skill\n");
  await fs.mkdir(at("project/shared/no-skill-file/SKILL.md"), { recursive: true });
  await fs.symlink(at("project/shared/no-skill-file"), path.join(skills, "no-skill-file"));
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
    const shared = at("project/shared/review");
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
  await writeFile(at("project/shared/review/SKILL.md"), "# Incoming\n");
  await fs.mkdir(skills, { recursive: true });
  await fs.symlink(at("project/shared/review"), path.join(skills, "review"));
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
    await writeFile(at("project/shared", name, "SKILL.md"), "# Skill\n");
    await fs.symlink(at("project/shared", name), path.join(skills, name));
  }
  await fs.symlink(outside, at("project/shared/outside/notes.md"));
  await fs.symlink("..", at("project/shared/loop/parent"));
  await writeFile(at("project/shared/alias/one/notes.md"), "notes\n");
  await writeFile(at("project/shared/alias/two/notes.md"), "notes\n");
  await fs.symlink("../two", at("project/shared/alias/one/next"));
  await fs.symlink("../one", at("project/shared/alias/two/next"));
  const plan = await provider.plan(ctx);
  await fs.rm(at("project/shared/changed/SKILL.md"));
  await fs.mkdir(at("project/shared/changed/SKILL.md"));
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
  const skills = at("home/.claude/skills");
  await fs.mkdir(skills, { recursive: true });
  await fs.symlink(hosted, path.join(skills, "review"));

  const result = await provider.apply({
    ...ctx,
    source: at("home/.claude"),
    overwrite: true,
  });

  expect(result.items[0]?.status).toBe("warning");
  expect(result.items[0]?.reason).toMatch(/overlap\. Move the skill .* different workspace/u);
  expect(await fs.readlink(path.join(hosted, "SKILL.md"))).toBe("docs.md");
});

posixIt("keeps skill copies inside the workspace skills folder", async () => {
  const skills = at("project", ".claude/skills");
  await writeFile(at("project/shared/review/SKILL.md"), "# Skill\n");
  await fs.mkdir(skills, { recursive: true });
  await fs.symlink(at("project/shared/review"), path.join(skills, "%.."));
  await writeFile(path.join(skills, "%./SKILL.md"), "# Skill\n");
  await fs.symlink(at("project/shared/review"), path.join(skills, "nested"));
  await fs.mkdir(at("target"), { recursive: true });
  await fs.symlink(at("project/shared/review"), at("target", "skills"));

  const result = await provider.apply({ ...ctx, overwrite: true });

  expect(result.items.map((item) => [item.id, item.status])).toEqual([
    ["skill-link:nested", "warning"],
  ]);
  expect(await fs.readdir(at("project/shared/review"))).toEqual(["SKILL.md"]);
});

posixIt("follows skill links only inside the imported project or copied home", async () => {
  await writeFile(at("home/.agents/skills/review/SKILL.md"), "# Shared\n");
  await writeFile(at("project-copy/own/SKILL.md"), "# Neighbor\n");
  for (const skills of [at("home/.claude/skills"), at("project/.claude/skills")]) {
    await fs.mkdir(skills, { recursive: true });
    await fs.symlink(at("home/.agents/skills/review"), path.join(skills, "review"));
  }
  await fs.symlink(at("project-copy/own"), at("project/.claude/skills/neighbor"));
  await writeFile(at("project/skills/own/SKILL.md"), "# Own\n");
  await fs.symlink("../../skills/own", at("project/.claude/skills/own"));
  await fs.symlink(at("project"), at("project-link"));

  const project = await provider.apply({ ...ctx, source: at("project-link") });

  const items = project.items.toSorted((a, b) => a.id.localeCompare(b.id));
  expect(items.map((item) => [item.id, item.status])).toEqual([
    ["skill-link:neighbor", "warning"],
    ["skill-link:review", "warning"],
    ["skill:own", "migrated"],
  ]);
  expect(project.items.find((item) => item.id === "skill-link:review")?.reason).toContain(
    `outside ${at("project-link")}`,
  );
  expect(await fs.readdir(at("target/skills"))).toEqual(["own"]);

  const dotClaude = await provider.plan({ ...ctx, source: at("project/.claude") });

  expect(dotClaude.items.find((item) => item.id === "skill-link:review")?.reason).toContain(
    `outside ${at("project")}`,
  );

  const user = await provider.apply({ ...ctx, source: at("home/.claude") });

  expect(user.items.find((item) => item.id === "skill:review")?.status).toBe("migrated");
  expect(await fs.readFile(at("target/skills/review/SKILL.md"), "utf8")).toBe("# Shared\n");
});

posixIt("follows links to any folder from the default Claude home", async () => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", at("home/.claude"));
  await writeFile(at("elsewhere/SKILL.md"), "# Shared\n");
  await fs.mkdir(at("home/.claude/skills"), { recursive: true });
  await fs.symlink(at("elsewhere"), at("home/.claude/skills/review"));

  const result = await provider.apply({ ...ctx, source: at("home/.claude") });

  expect(result.items.find((item) => item.id === "skill:review")?.status).toBe("migrated");
});

posixIt("does not let a linked skill that already exists stop the import", async () => {
  const skills = at("project/.claude/skills");
  await writeFile(path.join(skills, "ordinary/SKILL.md"), "# Ordinary\n");
  await writeFile(at("project/shared/SKILL.md"), "# New\n");
  await fs.symlink(at("project/shared"), path.join(skills, "review"));
  await writeFile(at("target/skills/review/SKILL.md"), "# Old\n");

  const result = await provider.apply(ctx);

  const items = result.items.toSorted((a, b) => a.id.localeCompare(b.id));
  expect(items.map((item) => [item.id, item.status])).toEqual([
    ["skill-link:review", "warning"],
    ["skill:ordinary", "migrated"],
  ]);
  expect(items[0]?.reason).toContain("Rerun with --overwrite");
  expect(result.summary.conflicts).toBe(0);
  expect(await fs.readFile(at("target/skills/review/SKILL.md"), "utf8")).toBe("# Old\n");
});

posixIt("refuses a project link that leaves the project after planning", async () => {
  await writeFile(at("project/shared/review/SKILL.md"), "# Own\n");
  await writeFile(at("elsewhere/SKILL.md"), "# Elsewhere\n");
  const link = at("project/.claude/skills/review");
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.symlink(at("project/shared/review"), link);
  const plan = await provider.plan(ctx);
  await fs.unlink(link);
  await fs.symlink(at("elsewhere"), link);

  const result = await provider.apply(ctx, plan);

  expect(result.items[0]).toMatchObject({
    status: "error",
    reason: expect.stringContaining(`outside ${at("project")}`),
  });
  await expect(fs.lstat(at("target/skills"))).rejects.toThrow("ENOENT");
});

posixIt("keeps an ordinary skill importable when links clash with its name", async () => {
  const skills = at("project/.claude/skills");
  await writeFile(path.join(skills, "code-review/SKILL.md"), "# Ordinary\n");
  await writeFile(at("project/shared/SKILL.md"), "# Linked\n");
  for (const name of ["code+review", "lint+fix", "lint fix"]) {
    await fs.symlink(at("project/shared"), path.join(skills, name));
  }

  const result = await provider.apply(ctx);

  const items = result.items.toSorted((a, b) => a.id.localeCompare(b.id));
  expect(items.map((item) => [item.id, item.status])).toEqual([
    ["skill-link:code+review", "warning"],
    ["skill-link:lint fix", "warning"],
    ["skill-link:lint+fix", "warning"],
    ["skill:code-review", "migrated"],
  ]);
  expect(items[0]?.reason).toMatch(/"code\+review" .* as "code-review"\. Rename the link/u);
  expect(result.summary.conflicts).toBe(0);
  expect(await fs.readFile(at("target/skills/code-review/SKILL.md"), "utf8")).toBe("# Ordinary\n");
});

posixIt.each(["identity-mismatch", "indeterminate", new Error("busy")])(
  "warns about unconfirmed cleanup (%s) without changing the item",
  async (outcome) => {
    cleanupOutcome.current = outcome;
    const skills = at("project/.claude/skills");
    await fs.mkdir(skills, { recursive: true });
    for (const name of ["bad", "good"]) {
      await writeFile(at("project/shared", name, "SKILL.md"), "# Skill\n");
      await writeFile(at("target/skills", name, "SKILL.md"), "# Old\n");
      await fs.symlink(at("project/shared", name), path.join(skills, name));
    }
    await fs.symlink("..", at("project/shared/bad/parent"));

    const result = await provider.apply({ ...ctx, overwrite: true });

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

posixIt("stops when folders that link to each other multiply the copy", async () => {
  const shared = at("project/shared");
  await writeFile(path.join(shared, "SKILL.md"), "# Skill\n");
  for (let level = 0; level < 10; level += 1) {
    const dir = path.join(shared, `level-${level}`);
    await fs.mkdir(dir);
    if (level > 0) {
      await fs.symlink(`../level-${level - 1}`, path.join(dir, "a"));
      await fs.symlink(`../level-${level - 1}`, path.join(dir, "b"));
    }
  }
  await fs.mkdir(at("project/.claude/skills"), { recursive: true });
  await fs.symlink(shared, at("project/.claude/skills/review"));

  const result = await provider.apply(ctx);

  expect(result.items[0]).toMatchObject({
    status: "error",
    reason: expect.stringContaining("linked more than 100 times"),
  });
  await expect(fs.lstat(at("target/skills"))).rejects.toThrow("ENOENT");
});

posixIt("removes terminal control characters from skill error messages", async () => {
  const shared = at("project/shared");
  await writeFile(path.join(shared, "SKILL.md"), "# Skill\n");
  await fs.symlink("..", path.join(shared, "up\u001b[2Jward"));
  await fs.mkdir(at("project/.claude/skills"), { recursive: true });
  await fs.symlink(shared, at("project/.claude/skills/review"));

  const result = await provider.apply(ctx);

  expect(result.items[0]?.reason).toMatch(/^upward links outside/u);
});
