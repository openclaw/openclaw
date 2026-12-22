import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMigrationItem } from "openclaw/plugin-sdk/migration";
import { afterEach, expect, it } from "vitest";
import { applyGeneratedSkillItem, buildSkillItems } from "./skills.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

it.each([
  { name: "malformed", original: Buffer.from([0xff, 0x41, 0x42]), valid: false },
  { name: "valid Unicode", original: Buffer.from("Review the diff 合法 😀 �\n"), valid: true },
])("preserves $name command bytes during import", async ({ original, valid }) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-migrate-claude-utf8-"));
  tempDirs.push(root);
  const source = path.join(root, "review.md");
  const target = path.join(root, "skills", "review");
  await fs.writeFile(source, original);

  const result = await applyGeneratedSkillItem(
    createMigrationItem({
      id: "skill:review",
      kind: "skill",
      action: "create",
      source,
      target,
      details: { skillName: "review", sourceLabel: "review.md" },
    }),
    root,
  );

  expect(await fs.readFile(source)).toEqual(original);
  if (valid) {
    expect(result.status).toBe("migrated");
    expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toContain(
      original.toString("utf8").trimEnd(),
    );
  } else {
    expect(result.status).toBe("error");
    expect(result.reason).toContain("must be valid UTF-8");
    await expect(fs.access(path.join(target, "SKILL.md"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  }
});

it("plans skills and commands with non-English names", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-migrate-claude-names-"));
  tempDirs.push(root);
  const userSkillsDir = path.join(root, "skills");
  const userCommandsDir = path.join(root, "commands");
  const workspaceDir = path.join(root, "workspace");
  for (const name of ["代码审查", "r\u00e9sum\u00e9", "Release Notes"]) {
    await fs.mkdir(path.join(userSkillsDir, name), { recursive: true });
    await fs.writeFile(path.join(userSkillsDir, name, "SKILL.md"), `# ${name}\n`);
  }
  await fs.mkdir(userCommandsDir);
  for (const name of ["翻译", "总结"]) {
    await fs.writeFile(path.join(userCommandsDir, `${name}.md`), `Run ${name}\n`);
  }

  const items = await buildSkillItems({
    source: {
      root,
      confidence: "high",
      autoMemorySources: [],
      archivePaths: [],
      userSkillsDir,
      userCommandsDir,
    },
    targets: { workspaceDir, stateDir: root, agentDir: root },
  });

  expect(items.map(({ id, status }) => `${id} ${status}`).toSorted()).toEqual(
    [
      "skill:claude-command-总结 planned",
      "skill:claude-command-翻译 planned",
      "skill:release-notes planned",
      "skill:r-sum planned",
      "skill:代码审查 planned",
    ].toSorted(),
  );
  expect(items.find((item) => item.id === "skill:代码审查")?.target).toBe(
    path.join(workspaceDir, "skills", "代码审查"),
  );
});
