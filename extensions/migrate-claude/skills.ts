import fs from "node:fs/promises";
import path from "node:path";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import {
  canonicalPathFromExistingAncestor,
  isPathInside,
} from "openclaw/plugin-sdk/file-access-runtime";
import {
  createMigrationItem,
  markMigrationItemConflict,
  markMigrationItemError,
  MIGRATION_REASON_MISSING_SOURCE_OR_TARGET,
  MIGRATION_REASON_TARGET_EXISTS,
} from "openclaw/plugin-sdk/migration";
import {
  backupMigrationItemTarget,
  copyMigrationFileItem,
} from "openclaw/plugin-sdk/migration-runtime";
import type { PlannedMigrationTargets } from "openclaw/plugin-sdk/migration-runtime";
import type { MigrationItem } from "openclaw/plugin-sdk/plugin-entry";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { readRegularFile } from "openclaw/plugin-sdk/security-runtime";
import { resolvePreferredOpenClawTmpDir, tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/text-chunking";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { exists, isDirectory, isFile, sanitizeName } from "./helpers.js";
import type { ClaudeSource } from "./source.js";

type PlannedSkill = {
  name: string;
  source: string;
  target: string;
  action: "copy" | "create";
  sourceLabel: string;
  linked?: boolean;
};

async function collectSkillDirs(
  planned: PlannedSkill[],
  dir: string | undefined,
  targets: PlannedMigrationTargets,
  scope: string,
): Promise<void> {
  if (!dir) {
    return;
  }
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const source = path.join(dir, entry.name);
    if (!(await isFile(path.join(source, "SKILL.md")))) {
      continue;
    }
    const name = sanitizeName(entry.name);
    if (!name || name === "." || name === "..") {
      continue;
    }
    planned.push({
      name,
      source,
      target: path.join(targets.workspaceDir, "skills", name),
      action: "copy",
      sourceLabel: `${scope} Claude skill`,
    });
  }
}

async function findOverlap(link: string, target: string): Promise<string | undefined> {
  const root = await fs.realpath(link);
  const realTarget = await canonicalPathFromExistingAncestor(target);
  return isPathInside(root, realTarget) || isPathInside(realTarget, root)
    ? `The linked skill folder (${root}) and its destination (${realTarget}) overlap. Move the skill to another folder or use a different workspace, then rerun the migration.`
    : undefined;
}

async function collectSkillLinks(
  planned: PlannedSkill[],
  dir: string | undefined,
  params: SkillPlanParams,
): Promise<void> {
  if (!dir) {
    return;
  }
  const taken = new Set(
    planned.flatMap((skill) => [skill.name, path.basename(skill.source).trim().toLowerCase()]),
  );
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const source = path.join(dir, entry.name);
    if (!entry.isSymbolicLink() || !(await isFile(path.join(source, "SKILL.md")))) {
      continue;
    }
    const name = sanitizeName(entry.name);
    const target = path.join(params.targets.workspaceDir, "skills", name);
    let problem: string | undefined;
    if (!params.source.isUserHome) {
      problem =
        "Links are followed only in your own Claude home. Replace the link with a copy of the folder, then rerun the migration.";
    } else if (name !== entry.name.toLowerCase() || !name || name === "." || name === "..") {
      problem =
        "Rename the link using only letters, digits, dots, dashes and underscores, then rerun the migration.";
    } else if (taken.has(name) || taken.has(`skill:${name}`)) {
      problem =
        "Another Claude skill or command uses the same name. Rename the link, then rerun the migration.";
    } else {
      problem = await findOverlap(source, target);
      if (!problem && !params.overwrite && (await exists(target))) {
        problem = "The workspace already has this skill. Rerun with --overwrite to replace it.";
      }
    }
    if (problem) {
      params.warnings.push(
        sanitizeTerminalText(`Skipped linked Claude skill "${entry.name}". ${problem}`),
      );
      continue;
    }
    taken.add(name);
    planned.push({
      name,
      source,
      target,
      action: "copy",
      sourceLabel: "user Claude skill",
      linked: true,
    });
  }
}

async function collectCommandFiles(
  planned: PlannedSkill[],
  dir: string | undefined,
  targets: PlannedMigrationTargets,
  scope: string,
): Promise<void> {
  if (!dir) {
    return;
  }
  const { entries } = await walkDirectory(dir, {
    symlinks: "skip",
    include: (entry) => entry.kind === "file" && entry.name.endsWith(".md"),
  });
  for (const { path: file } of entries) {
    const relative = path.relative(dir, file);
    const parsed = path.parse(relative);
    const namespace = sanitizeName(parsed.dir.replaceAll(path.sep, "-"));
    const commandName = sanitizeName(parsed.name);
    const name = sanitizeName(["claude-command", namespace, commandName].filter(Boolean).join("-"));
    if (!name) {
      continue;
    }
    planned.push({
      name,
      source: file,
      target: path.join(targets.workspaceDir, "skills", name),
      action: "create",
      sourceLabel: `${scope} Claude command ${relative}`,
    });
  }
}

type SkillPlanParams = {
  source: ClaudeSource;
  targets: PlannedMigrationTargets;
  overwrite?: boolean;
  warnings: string[];
};

export async function buildSkillItems(params: SkillPlanParams): Promise<MigrationItem[]> {
  const planned: PlannedSkill[] = [];
  await collectSkillDirs(planned, params.source.userSkillsDir, params.targets, "user");
  await collectSkillDirs(planned, params.source.projectSkillsDir, params.targets, "project");
  await collectCommandFiles(planned, params.source.userCommandsDir, params.targets, "user");
  await collectCommandFiles(planned, params.source.projectCommandsDir, params.targets, "project");
  await collectSkillLinks(planned, params.source.userSkillsDir, params);
  await collectSkillLinks(planned, params.source.projectSkillsDir, params);

  const counts = new Map<string, number>();
  for (const skill of planned) {
    counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
  }

  const items: MigrationItem[] = [];
  for (const skill of planned) {
    const collides = (counts.get(skill.name) ?? 0) > 1;
    const targetExists = await exists(skill.target);
    items.push(
      createMigrationItem({
        id: `skill:${skill.name}`,
        kind: "skill",
        action: skill.action,
        source: skill.source,
        target: skill.target,
        status: collides ? "conflict" : targetExists && !params.overwrite ? "conflict" : "planned",
        reason: collides
          ? `multiple Claude skills or commands normalize to "${skill.name}"`
          : targetExists && !params.overwrite
            ? MIGRATION_REASON_TARGET_EXISTS
            : undefined,
        details: {
          sourceLabel: skill.sourceLabel,
          skillName: skill.name,
          ...(skill.linked ? { linked: true } : {}),
        },
      }),
    );
  }
  return items;
}

async function stageLinkedSkill(
  root: string,
  dir: string,
  stagedDir: string,
  parents: readonly string[] = [root],
): Promise<void> {
  await fs.mkdir(stagedDir, { recursive: true });
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    const stagedPath = path.join(stagedDir, entry.name);
    const source = await fs.realpath(entryPath);
    if (!isPathInside(root, source) || parents.includes(source)) {
      throw new Error(
        `${path.relative(root, entryPath)} links outside the skill folder or back to a parent folder. Replace the link with a copy, then rerun the migration.`,
      );
    }
    if (await isDirectory(source)) {
      await stageLinkedSkill(root, entryPath, stagedPath, [...parents, source]);
    } else if (await isFile(source)) {
      await fs.copyFile(source, stagedPath);
    } else {
      throw new Error(
        `${path.relative(root, entryPath)} is not a file or folder. Remove it, then rerun the migration.`,
      );
    }
  }
}

export async function copySkillItem(
  item: MigrationItem,
  reportDir: string,
  opts: { overwrite?: boolean },
  warnings: string[],
): Promise<MigrationItem> {
  if (!item.source || !item.target) {
    return markMigrationItemError(item, MIGRATION_REASON_MISSING_SOURCE_OR_TARGET);
  }
  let result: MigrationItem;
  let staging: Awaited<ReturnType<typeof tempWorkspace>> | undefined;
  try {
    if (!(await isFile(path.join(item.source, "SKILL.md")))) {
      throw new Error(
        "SKILL.md is missing or is not a file. Restore it, then rerun the migration.",
      );
    }
    if (!(await fs.lstat(item.source)).isSymbolicLink()) {
      return await copyMigrationFileItem(item, reportDir, opts);
    }
    if (item.details?.linked !== true) {
      throw new Error("This skill became a link after planning. Rerun the migration.");
    }
    const overlap = await findOverlap(item.source, item.target);
    if (overlap) {
      throw new Error(overlap);
    }
    const root = await fs.realpath(item.source);
    staging = await tempWorkspace({
      rootDir: resolvePreferredOpenClawTmpDir(),
      prefix: "openclaw-claude-skill-",
    });
    const staged = path.join(staging.dir, "skill");
    await stageLinkedSkill(root, root, staged);
    const copied = await copyMigrationFileItem({ ...item, source: staged }, reportDir, opts);
    result = { ...copied, source: item.source };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    result = markMigrationItemError(item, sanitizeTerminalText(reason));
  }
  if (staging) {
    const outcome = await staging.cleanup().catch(String);
    if (outcome !== "removed" && outcome !== "missing") {
      warnings.push(
        `Could not confirm that the temporary folder ${staging.dir} was removed (${outcome}). Delete it if it still holds a copy of the skill.`,
      );
    }
  }
  return result;
}

export async function applyGeneratedSkillItem(
  item: MigrationItem,
  reportDir: string,
  opts: { overwrite?: boolean } = {},
): Promise<MigrationItem> {
  if (!item.source || !item.target) {
    return markMigrationItemError(item, MIGRATION_REASON_MISSING_SOURCE_OR_TARGET);
  }
  let result = item;
  try {
    const targetExists = await exists(item.target);
    if (targetExists && !opts.overwrite) {
      return markMigrationItemConflict(item, MIGRATION_REASON_TARGET_EXISTS);
    }
    const sourceLabel =
      typeof item.details?.sourceLabel === "string"
        ? item.details.sourceLabel
        : path.basename(item.source);
    const skillName =
      typeof item.details?.skillName === "string" ? item.details.skillName : sanitizeName(item.id);
    const { buffer } = await readRegularFile({ filePath: await fs.realpath(item.source) });
    const commandContent = decodeUtf8Input(
      buffer,
      `Claude command file ${item.source} (re-save or re-encode it as UTF-8, then rerun the migration)`,
    );
    const description =
      commandContent
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, "")
        .split(/\r?\n\r?\n/u)
        .map((part) => part.replaceAll(/\s+/g, " ").trim())
        .find(Boolean) ?? `Imported Claude command ${skillName}`;
    const content = [
      "---",
      `name: ${skillName}`,
      `description: ${JSON.stringify(truncateUtf16Safe(description, 180))}`,
      "disable-model-invocation: true",
      "---",
      "",
      `<!-- Imported from Claude: ${sourceLabel} -->`,
      "",
      commandContent.trimEnd(),
      "",
    ].join("\n");
    const backupPath = targetExists
      ? await backupMigrationItemTarget(item.target, reportDir, { dereference: true })
      : undefined;
    result = {
      ...item,
      details: { ...item.details, ...(backupPath ? { backupPath } : {}) },
    };
    await fs.mkdir(item.target, { recursive: true });
    await fs.writeFile(path.join(item.target, "SKILL.md"), content, "utf8");
    return { ...result, status: "migrated" };
  } catch (err) {
    return markMigrationItemError(result, err instanceof Error ? err.message : String(err));
  }
}
