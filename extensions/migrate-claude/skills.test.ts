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

async function planImport(options: { skills?: string[]; commands: string[]; root?: string }) {
  const root =
    options.root ?? (await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-migrate-claude-names-")));
  tempDirs.push(root);
  const userSkillsDir = path.join(root, "skills");
  const userCommandsDir = path.join(root, "commands");
  const workspaceDir = path.join(root, "workspace");
  await fs.mkdir(userSkillsDir, { recursive: true });
  for (const name of options.skills ?? []) {
    await fs.mkdir(path.join(userSkillsDir, name));
    await fs.writeFile(path.join(userSkillsDir, name, "SKILL.md"), `# ${name}\n`);
  }
  for (const name of options.commands) {
    const file = path.join(userCommandsDir, `${name}.md`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `Run ${name}\n`);
  }
  const params = {
    source: {
      root,
      confidence: "high" as const,
      autoMemorySources: [],
      archivePaths: [],
      userSkillsDir,
      userCommandsDir,
    },
    targets: { workspaceDir, stateDir: root, agentDir: root },
    warnings: [],
  };
  const items = await buildSkillItems(params);
  const plan = items.map(({ source, target, status }) => {
    const relative = path.relative(root, source ?? "").replaceAll(path.sep, "/");
    return `${relative} -> ${path.basename(target ?? "")} ${status}`;
  });
  return { root, items, plan: plan.toSorted() };
}

it("plans skills and commands with non-English names", async () => {
  const { plan } = await planImport({
    skills: ["代码审查", "r\u00e9sum\u00e9", "Release Notes"],
    commands: ["翻译", "总结"],
  });
  expect(plan).toEqual(
    [
      "commands/总结.md -> claude-command-总结 planned",
      "commands/翻译.md -> claude-command-翻译 planned",
      "skills/Release Notes -> release-notes planned",
      "skills/r\u00e9sum\u00e9 -> r-sum planned",
      "skills/代码审查 -> 代码审查 planned",
    ].toSorted(),
  );
});

it("keeps the released name of a command when importing again", async () => {
  const first = await planImport({ commands: ["团队/deploy", "翻译"] });
  expect(first.plan).toEqual(
    [
      "commands/团队/deploy.md -> claude-command-deploy planned",
      "commands/翻译.md -> claude-command planned",
    ].toSorted(),
  );
  for (const item of first.items) {
    expect((await applyGeneratedSkillItem(item, first.root)).status).toBe("migrated");
  }
  const again = await planImport({ commands: ["总结"], root: first.root });
  expect(again.plan).toEqual(
    [
      "commands/团队/deploy.md -> claude-command-deploy conflict",
      "commands/翻译.md -> claude-command conflict",
      "commands/总结.md -> claude-command-总结 planned",
    ].toSorted(),
  );
});

it.each([
  { name: "claude-command-deploy", added: ["小组/deploy"] },
  { name: "claude-command-团队-deploy", added: [] },
])("keeps the edited $name and its disabled key across platforms", async ({ name, added }) => {
  const { root } = await planImport({ commands: ["团队/deploy"] });
  const target = path.join(root, "workspace", "skills", name);
  const separator = path.sep === "/" ? "\\" : "/";
  const edited = [
    "---",
    `name: ${name}`,
    "---",
    `<!-- Imported from Claude: user Claude command 团队${separator}deploy.md -->`,
    "Local edit",
  ].join("\n");
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, "SKILL.md"), edited);

  const again = await planImport({ root, commands: added });
  expect(again.items.find((item) => item.target === target)).toMatchObject({
    id: `skill:${name}`,
    details: { skillName: name },
  });
  expect(again.plan).toEqual([
    `commands/团队/deploy.md -> ${name} conflict`,
    ...(added.length ? ["commands/小组/deploy.md -> claude-command-小组-deploy planned"] : []),
  ]);
  expect(await fs.readFile(path.join(target, "SKILL.md"), "utf8")).toBe(edited);
});

it("keeps the non-English name of a command when the other command is gone", async () => {
  const first = await planImport({ commands: ["翻译", "总结"] });
  for (const item of first.items) {
    expect((await applyGeneratedSkillItem(item, first.root)).status).toBe("migrated");
  }
  await fs.rm(path.join(first.root, "commands", "总结.md"));
  const again = await planImport({ commands: [], root: first.root });
  expect(again.plan).toEqual(["commands/翻译.md -> claude-command-翻译 conflict"]);
});

it.each([
  { name: "claude-command", commands: ["翻译"] },
  { name: "claude-command-翻译", commands: ["翻译", "总结"] },
])(
  "conflicts when the marker is removed from $name and collisions change",
  async ({ name, commands }) => {
    const first = await planImport({ commands });
    for (const item of first.items) {
      expect((await applyGeneratedSkillItem(item, first.root)).status).toBe("migrated");
    }
    await fs.writeFile(
      path.join(first.root, "workspace", "skills", name, "SKILL.md"),
      "Local edit\n",
    );
    if (commands.length === 2) {
      await fs.rm(path.join(first.root, "commands", "总结.md"));
    }
    const again = await planImport({
      root: first.root,
      commands: commands.length === 1 ? ["总结"] : [],
    });
    expect(again.plan).toContain(`commands/翻译.md -> ${name} conflict`);
    expect(again.items.every((item) => item.status === "conflict")).toBe(true);
  },
);
