import fs from "node:fs/promises";
import path from "node:path";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import {
  createMigrationItem,
  markMigrationItemConflict,
  markMigrationItemError,
  MIGRATION_REASON_MISSING_SOURCE_OR_TARGET,
  MIGRATION_REASON_TARGET_EXISTS,
} from "openclaw/plugin-sdk/migration";
import { backupMigrationItemTarget } from "openclaw/plugin-sdk/migration-runtime";
import type { PlannedMigrationTargets } from "openclaw/plugin-sdk/migration-runtime";
import type { MigrationItem } from "openclaw/plugin-sdk/plugin-entry";
import { decodeUtf8Input } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { readRegularFile } from "openclaw/plugin-sdk/security-runtime";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/text-chunking";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { exists, sanitizeName } from "./helpers.js";
import type { ClaudeSource } from "./source.js";

type PlannedSkill = {
  name: string;
  unicodeName?: string;
  source: string;
  target: string;
  action: "copy" | "create";
  sourceLabel: string;
};

function sanitizeSkillName(name: string): string {
  return (
    sanitizeName(name) ||
    name
      .normalize("NFC")
      .trim()
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{M}\p{N}._-]+/gu, "-")
      .replaceAll(/^-+|-+$/g, "")
  );
}

function importMarker(sourceLabel: string): string {
  return `<!-- Imported from Claude: ${sourceLabel} -->`;
}

async function commandIdentity(
  skill: PlannedSkill,
  target: string,
): Promise<"absent" | "match" | "alternate" | "other" | "ambiguous"> {
  const file = await readRegularFile({ filePath: path.join(target, "SKILL.md") }).catch(
    () => undefined,
  );
  if (!file) {
    return (await exists(target)) ? "ambiguous" : "absent";
  }
  if (file.buffer.includes(importMarker(skill.sourceLabel))) {
    return "match";
  }
  const alternate = skill.sourceLabel.replaceAll(path.sep, path.sep === "/" ? "\\" : "/");
  if (alternate !== skill.sourceLabel && file.buffer.includes(importMarker(alternate))) {
    return "alternate";
  }
  return /^<!-- Imported from Claude: (?:user|project) Claude command .+\.md -->$/mu.test(
    file.buffer.toString("utf8"),
  )
    ? "other"
    : "ambiguous";
}

function countNames(skills: readonly PlannedSkill[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const skill of skills) {
    counts.set(skill.name, (counts.get(skill.name) ?? 0) + 1);
  }
  return counts;
}

async function collectSkillDirs(
  planned: PlannedSkill[],
  dir: string | undefined,
  targets: PlannedMigrationTargets,
  scope: string,
  warnings: string[],
): Promise<void> {
  if (!dir) {
    return;
  }
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      warnings.push(
        `Skipped "${sanitizeTerminalText(entry.name)}" in the ${scope} Claude skills folder because it is a link. To import it, replace the link with a copy of the skill folder, then rerun the migration.`,
      );
      continue;
    }
    if (!entry.isDirectory()) {
      continue;
    }
    const source = path.join(dir, entry.name);
    if (!(await exists(path.join(source, "SKILL.md")))) {
      continue;
    }
    const name = sanitizeSkillName(entry.name);
    if (!name) {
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
    const parts = [parsed.dir.replaceAll(path.sep, "-"), parsed.name];
    const name = ["claude-command", ...parts.map(sanitizeName)].filter(Boolean).join("-");
    const unicodeName = ["claude-command", ...parts.map(sanitizeSkillName)]
      .filter(Boolean)
      .join("-");
    if (!name) {
      continue;
    }
    planned.push({
      name,
      unicodeName,
      source: file,
      target: path.join(targets.workspaceDir, "skills", name),
      action: "create",
      sourceLabel: `${scope} Claude command ${relative}`,
    });
  }
}

export async function buildSkillItems(params: {
  source: ClaudeSource;
  targets: PlannedMigrationTargets;
  overwrite?: boolean;
  warnings: string[];
}): Promise<MigrationItem[]> {
  const planned: PlannedSkill[] = [];
  const { warnings } = params;
  await collectSkillDirs(planned, params.source.userSkillsDir, params.targets, "user", warnings);
  await collectSkillDirs(
    planned,
    params.source.projectSkillsDir,
    params.targets,
    "project",
    warnings,
  );
  await collectCommandFiles(planned, params.source.userCommandsDir, params.targets, "user");
  await collectCommandFiles(planned, params.source.projectCommandsDir, params.targets, "project");

  const releasedCounts = countNames(planned);
  for (const skill of planned) {
    if (!skill.unicodeName || skill.unicodeName === skill.name) {
      continue;
    }
    const released = await commandIdentity(skill, skill.target);
    if (released === "match") {
      continue;
    }
    const unicodeTarget = path.join(params.targets.workspaceDir, "skills", skill.unicodeName);
    const unicode = await commandIdentity(skill, unicodeTarget);
    if (released === "alternate" && unicode !== "match") {
      continue;
    }
    if (
      unicode === "match" ||
      unicode === "alternate" ||
      (released !== "ambiguous" &&
        (unicode === "ambiguous" || (releasedCounts.get(skill.name) ?? 0) > 1))
    ) {
      skill.name = skill.unicodeName;
      skill.target = unicodeTarget;
    }
  }
  const counts = countNames(planned);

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
        details: { sourceLabel: skill.sourceLabel, skillName: skill.name },
      }),
    );
  }
  return items;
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
      importMarker(sourceLabel),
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
