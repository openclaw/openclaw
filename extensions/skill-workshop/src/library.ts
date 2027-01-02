import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { listDirectoryTreeStrict, root } from "openclaw/plugin-sdk/file-access-runtime";
import {
  listSkillCopyFiles,
  listSkillFiles,
  MAX_SKILL_SUPPORT_FILE_BYTES,
  normalizeSkillFilePath,
  readSkillCopyFile,
  readSkillFile,
  removeSkillFile,
  SKILL_FILE,
  SkillAuthoringError,
  splitSkillFrontmatter,
  validateSkillFile,
  writeSkillFile,
} from "openclaw/plugin-sdk/skill-authoring-runtime";
import {
  pathExists,
  listWorkshopChanges,
  type WorkshopChange,
} from "openclaw/plugin-sdk/skill-workshop-host-runtime";
import { resolveSkillWorkshopConfig } from "./config.js";
import { recoverDetachedRestore } from "./restore-undo-recovery.js";
import { findBlockingSkillLintError } from "./skill-lint.js";
import {
  prepareSkillMutation,
  type ApplySkillMutation,
  type WorkshopMutationContext,
} from "./skill-mutation.js";
import {
  ignoreMissingPath,
  listVersions,
  snapshotSkill,
  type MutationPaths,
  type SkillPaths,
  type SkillVersion,
  type WorkshopChangeAction,
} from "./skill-versions.js";
import { resolveWorkshopSkillsDir } from "./skills-root.js";
import { WorkshopWriteError } from "./workshop-write-error.js";

export { listWorkshopChanges, WorkshopWriteError };
export type { WorkshopMutationContext } from "./skill-mutation.js";

export type WorkshopSkillSummary = {
  name: string;
  description: string;
  updatedAtMs: number;
  sizeBytes: number;
  files: string[];
};
export type WorkshopArchivedSkill = {
  name: string;
  live: boolean;
  versions: SkillVersion[];
};

const ARCHIVE_DIR = ".archive";
export const NEW_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const EXISTING_SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,254}$/;

export function resolveSkillPaths(
  config: OpenClawConfig,
  agentId: string,
  name: string,
): SkillPaths {
  if (!EXISTING_SKILL_NAME_PATTERN.test(name)) {
    throw new WorkshopWriteError(
      `Invalid skill name "${name}": use lowercase letters, digits, or hyphens, starting with a letter or digit (e.g. "deploy-staging").`,
    );
  }
  const skillsRoot = resolveWorkshopSkillsDir(config, agentId);
  return {
    root: skillsRoot,
    skillDir: path.join(skillsRoot, name),
    versionsDir: path.join(skillsRoot, ARCHIVE_DIR, name),
    target: { config, agentId },
  };
}

export function normalizeWorkshopFilePath(filePath: string | undefined): string {
  try {
    return normalizeSkillFilePath(filePath);
  } catch (error) {
    throw new WorkshopWriteError(
      `Invalid file_path "${filePath?.trim()}": ${formatErrorMessage(error)} Use "SKILL.md" or a file like "references/notes.md".`,
    );
  }
}

const DEFAULT_MAX_SKILL_MARKDOWN_BYTES = 48_000;

function isMarkdownSkillFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return filePath === SKILL_FILE || lower.endsWith(".md") || lower.endsWith(".markdown");
}

function workshopSkillMarkdownByteLimit(config: OpenClawConfig): number {
  return Math.max(
    resolveSkillWorkshopConfig(config).maxSkillBytes,
    DEFAULT_MAX_SKILL_MARKDOWN_BYTES,
  );
}

function sameFileIdentity(
  left: { dev: number; ino: number },
  right: { dev: number; ino: number },
): boolean {
  return left.ino !== 0 && right.ino !== 0 && left.dev === right.dev && left.ino === right.ino;
}

export async function enforceWorkshopSkillMarkdownBytes(
  paths: Pick<SkillPaths, "skillDir" | "target">,
  name: string,
  updates: ReadonlyArray<readonly [string, string | Buffer]>,
  config: OpenClawConfig,
): Promise<void> {
  const markdownUpdates = new Map<string, number>();
  for (const [filePath, content] of updates) {
    if (isMarkdownSkillFile(filePath)) {
      markdownUpdates.set(
        filePath,
        typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength,
      );
    }
  }
  if (markdownUpdates.size === 0) {
    return;
  }
  const limit = workshopSkillMarkdownByteLimit(config);
  const existingFiles = (await pathExists(paths.skillDir))
    ? (await listSkillFiles({ ...paths.target, skillName: name })).files
    : [];
  const existingEntries: Array<{
    filePath: string;
    lower: string;
    stat: Stats | undefined;
    prevBytes: number;
  }> = [];
  const existingByPath = new Map<string, (typeof existingEntries)[number]>();
  const existingByLower = new Map<string, Array<(typeof existingEntries)[number]>>();
  for (const existing of existingFiles) {
    if (!isMarkdownSkillFile(existing)) {
      continue;
    }
    const stat = await fs.lstat(path.join(paths.skillDir, existing)).catch(() => undefined);
    const entry = {
      filePath: existing,
      lower: existing.toLowerCase(),
      stat,
      prevBytes: stat?.isFile() ? stat.size : 0,
    };
    existingEntries.push(entry);
    existingByPath.set(existing, entry);
    const bucket = existingByLower.get(entry.lower);
    if (bucket) {
      bucket.push(entry);
    } else {
      existingByLower.set(entry.lower, [entry]);
    }
  }
  const resolvedUpdates = new Map<string, number>();
  for (const [filePath, bytes] of markdownUpdates) {
    let targetKey = filePath;
    if (!existingByPath.has(filePath)) {
      const candidates = existingByLower.get(filePath.toLowerCase());
      if (candidates?.length) {
        const targetStat = await fs
          .lstat(path.join(paths.skillDir, filePath))
          .catch(() => undefined);
        if (targetStat?.isFile()) {
          const match = candidates.find(
            (candidate) => candidate.stat?.isFile() && sameFileIdentity(candidate.stat, targetStat),
          );
          if (match) {
            targetKey = match.filePath;
          }
        }
      }
    }
    resolvedUpdates.set(targetKey, bytes);
  }
  let previousTotalBytes = 0;
  let totalBytes = 0;
  const seen = new Set<string>();
  for (const entry of existingEntries) {
    previousTotalBytes += entry.prevBytes;
    totalBytes += resolvedUpdates.get(entry.filePath) ?? entry.prevBytes;
    seen.add(entry.filePath);
  }
  for (const [filePath, bytes] of resolvedUpdates) {
    if (!seen.has(filePath)) {
      totalBytes += bytes;
    }
  }
  if (totalBytes > limit && !(previousTotalBytes > limit && totalBytes <= previousTotalBytes)) {
    throw new WorkshopWriteError(
      `Skill "${name}" markdown files would total ${totalBytes} bytes, exceeding the ${limit}-byte budget. Trim redundant guidance or split unrelated procedures into separate skills.`,
    );
  }
}

export function validateWorkshopSkillFile(
  config: OpenClawConfig,
  name: string,
  filePath: string,
  content: string,
  options?: { checkBlockingLint?: boolean; previousContent?: string },
): string | undefined {
  let description: string | undefined;
  try {
    description = validateSkillFile({
      skillName: name,
      filePath,
      content,
      maxSkillBytes: resolveSkillWorkshopConfig(config).maxSkillBytes,
    }).description;
  } catch (error) {
    throw toWorkshopWriteError(error, filePath);
  }
  if (options?.checkBlockingLint !== false && isMarkdownSkillFile(filePath)) {
    const blockingLint = findBlockingSkillLintError(content, options?.previousContent);
    if (blockingLint) {
      throw new WorkshopWriteError(blockingLint);
    }
  }
  return description;
}

function toWorkshopWriteError(error: unknown, filePath: string): unknown {
  if (!(error instanceof SkillAuthoringError)) {
    return error;
  }
  const hint =
    error.code === "too_large" && filePath === SKILL_FILE
      ? " Keep SKILL.md to the procedure and move detail into references/<topic>.md with action=write_file."
      : "";
  return new WorkshopWriteError(`${error.message}${hint}`, { cause: error });
}

function workshopFileByteLimit(config: OpenClawConfig, filePath: string): number {
  return filePath === SKILL_FILE
    ? resolveSkillWorkshopConfig(config).maxSkillBytes
    : MAX_SKILL_SUPPORT_FILE_BYTES;
}

type SkillBundle = Map<string, { buffer: Buffer; mode: number }>;

async function readBundleFile(
  directory: Awaited<ReturnType<typeof root>>,
  config: OpenClawConfig,
  file: string,
) {
  const { buffer, stat } = await directory.read(file, {
    hardlinks: "reject",
    maxBytes: workshopFileByteLimit(config, file),
    symlinks: "reject",
  });
  return { buffer, mode: process.platform === "win32" ? 0o666 : stat.mode & 0o777 };
}

async function readRestorableVersion(
  config: OpenClawConfig,
  name: string,
  versionId: string,
  versionDir: string,
): Promise<SkillBundle> {
  const refuse = (problem: string) =>
    new WorkshopWriteError(
      `Cannot restore "${name}" version ${versionId}: ${problem} The live skill is unchanged; restore a different version instead.`,
    );
  if (!(await fs.lstat(versionDir)).isDirectory()) {
    throw refuse("the saved version is not a directory.");
  }
  const versionRoot = await root(versionDir);
  const files: SkillBundle = new Map();
  const entries = await listDirectoryTreeStrict(versionDir, {
    skipDirectory: ({ dirent }) => dirent.name === "node_modules",
  });
  for (const { relativePath, dirent: entry } of entries) {
    const filePath = relativePath.split(path.sep).join("/");
    if (entry.isDirectory() || filePath.split("/").some((segment) => segment.startsWith("."))) {
      continue;
    }
    if (!entry.isFile()) {
      throw refuse(`${filePath} is a symlink or special file.`);
    }
    if (filePath !== SKILL_FILE) {
      let canonical: string;
      try {
        canonical = normalizeSkillFilePath(filePath);
      } catch (error) {
        throw refuse(`${filePath} is not an allowed skill file (${formatErrorMessage(error)})`);
      }
      if (canonical !== filePath) {
        throw refuse(`${filePath} is not a valid skill file path.`);
      }
    }
    let file;
    try {
      file = await readBundleFile(versionRoot, config, filePath);
    } catch (error) {
      throw refuse(`${filePath} could not be read safely (${formatErrorMessage(error)}).`);
    }
    try {
      validateWorkshopSkillFile(config, name, filePath, file.buffer.toString("utf8"), {
        checkBlockingLint: false,
      });
    } catch (error) {
      throw refuse(formatErrorMessage(error));
    }
    files.set(filePath, file);
  }
  if (!files.has(SKILL_FILE)) {
    throw refuse("SKILL.md is missing.");
  }
  return files;
}

async function writeWorkshopFile(paths: MutationPaths, filePath: string, content: string) {
  try {
    await writeSkillFile({
      ...paths.target,
      skillName: path.basename(paths.skillDir),
      filePath,
      content,
      assertCurrent: paths.assertLive,
    });
  } catch (error) {
    throw toWorkshopWriteError(error, filePath);
  }
}

async function requireLiveSkill(paths: SkillPaths, name: string): Promise<void> {
  if (await pathExists(path.join(paths.skillDir, SKILL_FILE))) {
    return;
  }
  const archived = (await listVersions(paths.versionsDir)).length > 0;
  throw new WorkshopWriteError(
    archived
      ? `Skill "${name}" is archived. Restore it first with action=restore name=${name}.`
      : `No workshop skill named "${name}". Call action=list to see skills, or action=create to add one.`,
  );
}

export async function mutateSkill(
  ctx: WorkshopMutationContext,
  name: string,
  action: WorkshopChangeAction,
  apply: ApplySkillMutation,
  alsoLock: readonly SkillPaths[] = [],
): Promise<WorkshopChange> {
  const paths = resolveSkillPaths(ctx.config, ctx.agentId, name);
  return await prepareSkillMutation(ctx, name, paths, action, apply, alsoLock).commit();
}

export async function listWorkshopSkills(
  config: OpenClawConfig,
  agentId: string,
): Promise<WorkshopSkillSummary[]> {
  const skillsRoot = resolveWorkshopSkillsDir(config, agentId);
  const entries = await fs
    .readdir(skillsRoot, { withFileTypes: true })
    .catch((error: unknown) => ignoreMissingPath(error) ?? []);
  const skills: WorkshopSkillSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !EXISTING_SKILL_NAME_PATTERN.test(entry.name)) {
      continue;
    }
    const target = { config, agentId, skillName: entry.name };
    const content = await readSkillFile({ ...target, filePath: SKILL_FILE }).catch(
      (cause: unknown) => {
        throw new Error(`Could not read ${SKILL_FILE} for learned skill "${entry.name}".`, {
          cause,
        });
      },
    );
    if (content === null) {
      continue;
    }
    const description = splitSkillFrontmatter(content).frontmatter.description?.trim() ?? "";
    skills.push({ name: entry.name, description, ...(await listSkillFiles(target)) });
  }
  return skills.toSorted((a, b) => a.name.localeCompare(b.name));
}

export async function listWorkshopArchive(
  config: OpenClawConfig,
  agentId: string,
): Promise<WorkshopArchivedSkill[]> {
  const skillsRoot = resolveWorkshopSkillsDir(config, agentId);
  const names: string[] = await fs
    .readdir(path.join(skillsRoot, ARCHIVE_DIR))
    .catch((error: unknown) => ignoreMissingPath(error) ?? []);
  const archived: WorkshopArchivedSkill[] = [];
  for (const name of names.toSorted()) {
    if (!EXISTING_SKILL_NAME_PATTERN.test(name)) {
      continue;
    }
    const versions = await listVersions(path.join(skillsRoot, ARCHIVE_DIR, name));
    if (versions.length > 0) {
      const live = await pathExists(path.join(skillsRoot, name, SKILL_FILE));
      archived.push({ name, live, versions });
    }
  }
  return archived;
}

export async function viewWorkshopSkill(
  config: OpenClawConfig,
  agentId: string,
  name: string,
  filePath?: string,
  versionId?: string,
): Promise<{ name: string; filePath: string; content: string; files: string[] }> {
  const paths = resolveSkillPaths(config, agentId, name);
  const file = normalizeWorkshopFilePath(filePath);
  let copyDir: string | undefined;
  if (versionId) {
    const versions = await listVersions(paths.versionsDir);
    if (!versions.some((version) => version.id === versionId)) {
      throw new WorkshopWriteError(
        `Skill "${name}" has no version "${versionId}". Versions: ${versions.map((version) => version.id).join(", ") || "none"}.`,
      );
    }
    copyDir = path.relative(paths.root, path.join(paths.versionsDir, versionId));
  } else {
    await requireLiveSkill(paths, name);
  }
  const { files } = copyDir
    ? await listSkillCopyFiles({ config, agentId, copyDir })
    : await listSkillFiles({ config, agentId, skillName: name });
  const content = copyDir
    ? await readSkillCopyFile({ config, agentId, copyDir, filePath: file })
    : await readSkillFile({ config, agentId, skillName: name, filePath: file });
  if (content === null) {
    throw new WorkshopWriteError(
      `${file} does not exist in "${name}". Files: ${files.join(", ")}.`,
    );
  }
  return { name, filePath: file, content, files };
}

export async function createWorkshopSkill(
  ctx: WorkshopMutationContext,
  params: { name: string; content: string; summary?: string },
): Promise<WorkshopChange> {
  if (!NEW_SKILL_NAME_PATTERN.test(params.name)) {
    throw new WorkshopWriteError(
      `Invalid skill name "${params.name}": use 1-63 lowercase letters, digits, or hyphens, starting with a letter or digit (e.g. "deploy-staging").`,
    );
  }
  return await mutateSkill(ctx, params.name, "create", async (paths) => {
    if (await pathExists(paths.skillDir)) {
      throw new WorkshopWriteError(
        `Skill "${params.name}" already exists. View it and use action=patch, or choose another name.`,
      );
    }
    const description = validateWorkshopSkillFile(
      ctx.config,
      params.name,
      SKILL_FILE,
      params.content,
    );
    try {
      await writeWorkshopFile(paths, SKILL_FILE, params.content);
    } catch (error) {
      await fs.rm(paths.skillDir, { recursive: true, force: true });
      throw error;
    }
    ctx.onInstructions?.(params.content);
    return { summary: params.summary ?? `created: ${description}` };
  });
}

export async function patchWorkshopSkill(
  ctx: WorkshopMutationContext,
  params: { name: string; oldText: string; newText: string; filePath?: string; summary?: string },
): Promise<WorkshopChange> {
  const file = normalizeWorkshopFilePath(params.filePath);
  return await mutateSkill(ctx, params.name, "patch", async (paths) => {
    await requireLiveSkill(paths, params.name);
    if (!params.oldText) {
      throw new WorkshopWriteError(
        "old_text is required: copy the exact text to replace from view.",
      );
    }
    if (params.oldText === params.newText) {
      throw new WorkshopWriteError("old_text and new_text are identical; nothing to change.");
    }
    const current = await readSkillFile({
      ...paths.target,
      skillName: params.name,
      filePath: file,
    });
    if (current === null) {
      throw new WorkshopWriteError(
        `${file} does not exist in "${params.name}". Use action=write_file to add it.`,
      );
    }
    const { oldText } = params;
    let matches = 0;
    for (let at = current.indexOf(oldText); at !== -1; at = current.indexOf(oldText, at + 1)) {
      matches++;
    }
    if (matches !== 1) {
      throw new WorkshopWriteError(
        matches === 0
          ? `old_text was not found in ${params.name}/${file}. View the file again and copy the exact text, including whitespace.`
          : `old_text matches ${matches} places in ${params.name}/${file}. Include more surrounding text so it matches once.`,
      );
    }
    const next = current.replace(params.oldText, () => params.newText);
    validateWorkshopSkillFile(ctx.config, params.name, file, next, { previousContent: current });
    await enforceWorkshopSkillMarkdownBytes(paths, params.name, [[file, next]], ctx.config);
    const versionId = await snapshotSkill(paths, "patch");
    await writeWorkshopFile(paths, file, next);
    if (file === SKILL_FILE) {
      ctx.onInstructions?.(next);
    }
    return { summary: params.summary ?? `patched ${file}`, versionId };
  });
}

export async function writeWorkshopSkillFile(
  ctx: WorkshopMutationContext,
  params: { name: string; filePath: string; content: string; summary?: string },
): Promise<WorkshopChange> {
  const file = normalizeWorkshopFilePath(params.filePath);
  return await mutateSkill(ctx, params.name, "write_file", async (paths) => {
    await requireLiveSkill(paths, params.name);
    const existing = await readSkillFile({
      ...paths.target,
      skillName: params.name,
      filePath: file,
    });
    if (existing === params.content) {
      throw new WorkshopWriteError(
        `${params.name}/${file} already has this content; nothing changed.`,
      );
    }
    validateWorkshopSkillFile(ctx.config, params.name, file, params.content, {
      previousContent: existing ?? undefined,
    });
    await enforceWorkshopSkillMarkdownBytes(
      paths,
      params.name,
      [[file, params.content]],
      ctx.config,
    );
    const versionId = await snapshotSkill(paths, "write_file");
    await writeWorkshopFile(paths, file, params.content);
    if (file === SKILL_FILE) {
      ctx.onInstructions?.(params.content);
    }
    return {
      summary: params.summary ?? (file === SKILL_FILE ? "rewrote SKILL.md" : `wrote ${file}`),
      versionId,
    };
  });
}

export async function removeWorkshopSkillFile(
  ctx: WorkshopMutationContext,
  params: { name: string; filePath: string; summary?: string },
): Promise<WorkshopChange> {
  const file = normalizeWorkshopFilePath(params.filePath);
  if (file === SKILL_FILE) {
    throw new WorkshopWriteError(
      `SKILL.md cannot be removed. Archive the skill with action=archive name=${params.name} instead.`,
    );
  }
  return await mutateSkill(ctx, params.name, "remove_file", async (paths) => {
    await requireLiveSkill(paths, params.name);
    const { files } = await listSkillFiles({ ...paths.target, skillName: params.name });
    if (!files.includes(file)) {
      throw new WorkshopWriteError(
        `${file} does not exist in "${params.name}". Files: ${files.join(", ")}.`,
      );
    }
    const versionId = await snapshotSkill(paths, "remove_file");
    await removeSkillFile({
      ...paths.target,
      skillName: params.name,
      filePath: file,
      assertCurrent: paths.assertLive,
    });
    return { summary: params.summary ?? `removed ${file}`, versionId };
  });
}

function restoreUndoMismatch(name: string) {
  return new WorkshopWriteError(
    `Cannot undo this restore of "${name}": the live files no longer match a saved version. Archive the skill to keep its current contents.`,
  );
}

async function readRestoreUndoBundle(
  config: OpenClawConfig,
  directory: string,
  name: string,
): Promise<SkillBundle> {
  const entries = await listDirectoryTreeStrict(directory);
  const nonemptyDirs = new Set(entries.map(({ relativePath }) => path.dirname(relativePath)));
  const liveRoot = await root(directory);
  const live: SkillBundle = new Map();
  for (const { relativePath, dirent } of entries) {
    if (dirent.isDirectory() && nonemptyDirs.has(relativePath)) {
      continue;
    }
    if (!dirent.isFile()) {
      throw restoreUndoMismatch(name);
    }
    const file = relativePath.split(path.sep).join("/");
    try {
      live.set(file, await readBundleFile(liveRoot, config, file));
    } catch (cause) {
      throw new WorkshopWriteError(
        `Cannot verify "${name}/${file}" for undo. Check the file before trying again.`,
        { cause },
      );
    }
  }
  return live;
}

function matchesUndoBundle(files: SkillBundle, live: SkillBundle, checkModes = true) {
  if (files.size !== live.size) {
    return false;
  }
  for (const [file, { buffer, mode }] of files) {
    const current = live.get(file);
    if (!current?.buffer.equals(buffer) || (checkModes && current.mode !== mode)) {
      return false;
    }
  }
  return true;
}

async function archivedRestoreUndoVersion(
  ctx: WorkshopMutationContext,
  paths: MutationPaths,
  name: string,
  changeId: string,
) {
  const changes = await listWorkshopChanges(ctx.agentId, { limit: 500 });
  const latest = changes.find((change) => change.skillName === name);
  if (latest?.id !== changeId || latest.action !== "restore" || latest.versionId) {
    throw new WorkshopWriteError(
      `Cannot undo this restore of "${name}". Refresh its history first.`,
    );
  }
  const live = await readRestoreUndoBundle(ctx.config, paths.skillDir, name);
  const [, sourceId] = latest.id.split(":");
  for (const { id } of await listVersions(paths.versionsDir)) {
    if (sourceId && id !== sourceId) {
      continue;
    }
    let files: SkillBundle;
    try {
      files = await readRestorableVersion(ctx.config, name, id, path.join(paths.versionsDir, id));
    } catch (error) {
      if (error instanceof WorkshopWriteError) {
        continue;
      }
      throw error;
    }
    if (matchesUndoBundle(files, live, Boolean(sourceId))) {
      return { id, live };
    }
  }
  throw restoreUndoMismatch(name);
}

type WorkshopArchiveParams = {
  name: string;
  absorbedInto?: string;
  reason?: string;
  undoRestoreChangeId?: string;
};

function prepareArchive(ctx: WorkshopMutationContext, params: WorkshopArchiveParams) {
  const absorbedInto =
    params.absorbedInto === undefined
      ? undefined
      : resolveSkillPaths(ctx.config, ctx.agentId, params.absorbedInto);
  const source = resolveSkillPaths(ctx.config, ctx.agentId, params.name);
  return prepareSkillMutation(
    ctx,
    params.name,
    source,
    "archive",
    async (paths) => {
      await requireLiveSkill(paths, params.name);
      if (
        absorbedInto &&
        (params.absorbedInto === params.name ||
          !(await pathExists(path.join(absorbedInto.skillDir, SKILL_FILE))))
      ) {
        throw new WorkshopWriteError(
          `absorbed_into must name another live workshop skill; "${params.absorbedInto}" is not one.`,
        );
      }
      const undo = params.undoRestoreChangeId
        ? await archivedRestoreUndoVersion(ctx, paths, params.name, params.undoRestoreChangeId)
        : undefined;
      const versionId = undo?.id ?? (await snapshotSkill(paths, "archive"));
      const detached = path.join(paths.root, ARCHIVE_DIR, `.archiving-${randomUUID()}`);
      paths.assertLive();
      await fs.rename(paths.skillDir, detached);
      if (undo) {
        try {
          const claimed = await readRestoreUndoBundle(ctx.config, detached, params.name);
          if (!matchesUndoBundle(undo.live, claimed)) {
            throw restoreUndoMismatch(params.name);
          }
          if (await fs.lstat(paths.skillDir).catch(ignoreMissingPath)) {
            throw new WorkshopWriteError(
              `A new live copy of "${params.name}" appeared during undo.`,
            );
          }
          paths.assertLive();
        } catch (cause) {
          await recoverDetachedRestore(paths, params.name, detached);
          throw cause;
        }
      }
      await fs.rm(detached, { recursive: true, force: true });
      ctx.onInstructions?.(null);
      const detail = [
        params.absorbedInto ? `merged into ${params.absorbedInto}` : undefined,
        params.reason?.trim() || undefined,
      ].filter(Boolean);
      return {
        summary: detail.length > 0 ? `archived: ${detail.join("; ")}` : "archived",
        versionId,
      };
    },
    absorbedInto ? [absorbedInto] : [],
  );
}

export async function archiveWorkshopSkill(
  ctx: WorkshopMutationContext,
  params: WorkshopArchiveParams,
): Promise<WorkshopChange> {
  return await prepareArchive(ctx, params).commit();
}

export async function archiveUnusedWorkshopSkill(
  ctx: WorkshopMutationContext,
  params: { name: string; reason: string },
  cutoffMs: number,
): Promise<WorkshopChange | undefined> {
  return await prepareArchive(ctx, params).commitIfInactiveSince(cutoffMs);
}

export async function restoreWorkshopSkill(
  ctx: WorkshopMutationContext,
  params: { name: string; versionId?: string; summary?: string },
): Promise<WorkshopChange> {
  return await mutateSkill(ctx, params.name, "restore", async (paths) => {
    const versions = await listVersions(paths.versionsDir);
    const target = params.versionId
      ? versions.find((version) => version.id === params.versionId)
      : versions[0];
    if (!target) {
      throw new WorkshopWriteError(
        versions.length === 0
          ? `Skill "${params.name}" has no saved versions to restore.`
          : `Skill "${params.name}" has no version "${params.versionId}". Versions: ${versions.map((version) => version.id).join(", ")}.`,
      );
    }
    const files = await readRestorableVersion(
      ctx.config,
      params.name,
      target.id,
      path.join(paths.versionsDir, target.id),
    );
    const versionId = await publishSkillBundle(paths, "restore", async (staging) => {
      const staged = await root(staging, { durable: false });
      for (const [file, { buffer, mode }] of files) {
        await staged.write(file, buffer, { mode });
      }
    });
    const summary =
      params.summary ??
      (target.action === "archive"
        ? "restored from archive"
        : params.versionId
          ? `restored version ${target.id}`
          : `undid ${target.action.replace("_", " ")}`);
    const instructions = files.get(SKILL_FILE);
    if (instructions) {
      ctx.onInstructions?.(instructions.buffer);
    }
    const changeId = versionId ? undefined : `${randomUUID()}:${target.id}`;
    return { summary, versionId, changeId };
  });
}

export async function publishSkillOverlay(
  paths: MutationPaths,
  files: ReadonlyArray<readonly [string, string | Buffer]>,
  options?: { enforceMarkdownBudget?: boolean },
): Promise<string | undefined> {
  if (options?.enforceMarkdownBudget !== false) {
    await enforceWorkshopSkillMarkdownBytes(
      paths,
      path.basename(paths.skillDir),
      files,
      paths.target.config,
    );
  }
  const live = await pathExists(paths.skillDir);
  return await publishSkillBundle(paths, "write_file", async (staging) => {
    if (live) {
      await fs.cp(paths.skillDir, staging, {
        recursive: true,
        filter: async (source) => !(await fs.lstat(source)).isSymbolicLink(),
      });
    }
    const staged = await root(staging, { durable: false });
    for (const [file, content] of files) {
      if (live && (await staged.exists(file))) {
        await staged.write(file, content);
      } else {
        const destination = path.join(staging, ...file.split("/"));
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.writeFile(destination, content);
      }
    }
  });
}

async function publishSkillBundle(
  paths: MutationPaths,
  action: WorkshopChangeAction,
  fill: (staging: string) => Promise<void>,
): Promise<string | undefined> {
  const staging = path.join(paths.root, ARCHIVE_DIR, `.${action}-${randomUUID()}`);
  const previous = path.join(paths.root, ARCHIVE_DIR, `.${action}-previous-${randomUUID()}`);
  try {
    await fs.mkdir(staging, { recursive: true });
    await fill(staging);
    const versionId = await snapshotSkill(paths, action);
    const hadLive = await pathExists(paths.skillDir);
    if (hadLive) {
      paths.assertLive();
      await fs.rename(paths.skillDir, previous);
    }
    try {
      paths.assertLive();
      await fs.rename(staging, paths.skillDir);
    } catch (error) {
      if (hadLive) {
        await fs.rename(previous, paths.skillDir);
      }
      throw error;
    }
    await fs.rm(previous, { recursive: true, force: true });
    return versionId;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
