import fs from "node:fs/promises";
import path from "node:path";
import { stripFrontmatterBlock } from "../../../packages/markdown-core/src/frontmatter.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { listDirectoryTreeStrict } from "../../infra/directory-walk.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { removePathWithinRoot } from "../../infra/fs-safe-remove.js";
import { pathExists, root } from "../../infra/fs-safe.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PluginHookSkillChangedEvent } from "../../plugins/hook-skill.types.js";
import { parseSkillFrontmatter } from "../loading/frontmatter.js";
import { resolveAgentSkillsRoot } from "../loading/skill-paths.js";
import type { SkillScanFinding } from "../security/scanner.js";
import { scanSkillFile, scanSupportFilePath } from "../security/skill-bundle-scan.js";
import {
  dispatchCommittedSkillChangeBestEffort,
  hasCommittedSkillChangeHooks,
  snapshotCommittedSkillArtifactBestEffort,
} from "./skill-change-hook.js";
import {
  assertInsideSkillsRoot,
  MAX_WORKSPACE_SKILL_SUPPORT_FILE_BYTES,
  normalizeWorkspaceSkillSupportPath,
  readWorkspaceSkillFile,
  readWorkspaceSupportFile,
} from "./workspace-skill-write.js";

export const SKILL_FILE = "SKILL.md";
export const MAX_SKILL_SUPPORT_FILE_BYTES = MAX_WORKSPACE_SKILL_SUPPORT_FILE_BYTES;
export const MAX_SKILL_DESCRIPTION_BYTES = 1024;
const DEFAULT_MAX_SKILL_BYTES = 1024 * 1024;
const PLAIN_SEGMENT = /^[^/\\]+$/u;
const noop = () => {};

export type SkillAuthoringFinding = SkillScanFinding;

export type SkillAuthoringErrorCode =
  | "invalid_path"
  | "path_escape"
  | "too_large"
  | "invalid_frontmatter"
  | "unsafe_content"
  | "no_skills_root";

export class SkillAuthoringError extends Error {
  override name = "SkillAuthoringError";
  readonly code: SkillAuthoringErrorCode;
  readonly finding?: SkillAuthoringFinding;

  constructor(
    code: SkillAuthoringErrorCode,
    message: string,
    options?: { cause?: unknown; finding?: SkillAuthoringFinding },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    if (options?.finding) {
      this.finding = options.finding;
    }
  }
}

function assertPlainSegment(value: string, label: string): void {
  if (!PLAIN_SEGMENT.test(value) || value === "." || value === "..") {
    throw new SkillAuthoringError("path_escape", `${label} "${value}" must be one plain name.`);
  }
}

export function resolveSkillDir(skillsRoot: string, skillName: string): string {
  assertPlainSegment(skillName, "Skill name");
  const skillDir = path.join(skillsRoot, skillName);
  try {
    assertInsideSkillsRoot(skillsRoot, skillDir, "skill directory");
  } catch (error) {
    throw new SkillAuthoringError("path_escape", formatErrorMessage(error), { cause: error });
  }
  return skillDir;
}

export function normalizeSkillFilePath(input: string | undefined): string {
  const trimmed = input?.trim();
  if (!trimmed || trimmed === SKILL_FILE) {
    return SKILL_FILE;
  }
  try {
    return normalizeWorkspaceSkillSupportPath(trimmed);
  } catch (error) {
    throw new SkillAuthoringError("invalid_path", formatErrorMessage(error), { cause: error });
  }
}

export async function readSkillDirFile(skillDir: string, filePath: string): Promise<string | null> {
  return filePath === SKILL_FILE
    ? await readWorkspaceSkillFile(path.join(skillDir, SKILL_FILE))
    : await readWorkspaceSupportFile({ skillDir, relativePath: filePath });
}

export async function listSkillDirFiles(
  skillDir: string,
): Promise<{ files: string[]; sizeBytes: number; updatedAtMs: number }> {
  const entries = await listDirectoryTreeStrict(skillDir, {
    skipDirectory: ({ dirent }) => dirent.name.startsWith(".") || dirent.name === "node_modules",
  });
  const files: string[] = [];
  let sizeBytes = 0;
  let updatedAtMs = 0;
  for (const { relativePath: relative, dirent: entry } of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const segments = relative.split(path.sep);
    if (segments.some((segment) => segment.startsWith("."))) {
      continue;
    }
    const stat = await fs.stat(path.join(skillDir, relative));
    sizeBytes += stat.size;
    updatedAtMs = Math.max(updatedAtMs, stat.mtimeMs);
    files.push(segments.join("/"));
  }
  files.sort((a, b) => (a === SKILL_FILE ? -1 : b === SKILL_FILE ? 1 : a.localeCompare(b)));
  return { files, sizeBytes, updatedAtMs: Math.trunc(updatedAtMs) };
}

export { parseSkillFrontmatter, resolveAgentSkillsRoot };

export function splitSkillFrontmatter(content: string): {
  frontmatter: Record<string, string>;
  body: string;
} {
  let frontmatter: Record<string, string> = {};
  try {
    frontmatter = parseSkillFrontmatter(content);
  } catch {}
  return { frontmatter, body: stripFrontmatterBlock(content) };
}

function validateSkillMarkdown(skillName: string, content: string, maxSkillBytes: number): string {
  const sizeBytes = Buffer.byteLength(content);
  if (sizeBytes > maxSkillBytes) {
    throw new SkillAuthoringError(
      "too_large",
      `SKILL.md is ${sizeBytes} bytes; the limit is ${maxSkillBytes}.`,
    );
  }
  let frontmatter: Record<string, string>;
  try {
    frontmatter = parseSkillFrontmatter(content);
  } catch (error) {
    throw new SkillAuthoringError(
      "invalid_frontmatter",
      `SKILL.md frontmatter is invalid (${formatErrorMessage(error)}). Start the file with:\n---\nname: ${skillName}\ndescription: <when to use this skill>\n---`,
      { cause: error },
    );
  }
  if (frontmatter.name?.trim() !== skillName) {
    throw new SkillAuthoringError(
      "invalid_frontmatter",
      `SKILL.md frontmatter must contain "name: ${skillName}" (the skill directory name); found ${frontmatter.name ? `"${frontmatter.name}"` : "no name"}.`,
    );
  }
  const description = frontmatter.description?.trim() ?? "";
  const descriptionBytes = Buffer.byteLength(description);
  if (descriptionBytes === 0 || descriptionBytes > MAX_SKILL_DESCRIPTION_BYTES) {
    throw new SkillAuthoringError(
      "invalid_frontmatter",
      `SKILL.md frontmatter "description" must be 1-${MAX_SKILL_DESCRIPTION_BYTES} bytes (found ${descriptionBytes}). Lead with the situations that should trigger the skill.`,
    );
  }
  return description;
}

export function validateSkillFileContent(params: {
  skillName: string;
  filePath: string;
  content: string;
  maxSkillBytes?: number;
}): { description?: string } {
  const { skillName, filePath, content } = params;
  if (filePath.split("/").includes("node_modules")) {
    throw new SkillAuthoringError(
      "invalid_path",
      "node_modules is not a skill support directory. Put authored files in scripts/ or references/ instead.",
    );
  }
  const isSkillFile = filePath === SKILL_FILE;
  const secretPath = isSkillFile ? undefined : scanSupportFilePath(filePath)[0];
  if (secretPath) {
    throw new SkillAuthoringError(
      "unsafe_content",
      `Refused: a file path in "${skillName}" looks like it contains a credential. Name the file after its topic (e.g. "references/api.md"); never store real secrets in skills.`,
      { finding: secretPath },
    );
  }
  const description = isSkillFile
    ? validateSkillMarkdown(skillName, content, params.maxSkillBytes ?? DEFAULT_MAX_SKILL_BYTES)
    : undefined;
  if (!isSkillFile && Buffer.byteLength(content) > MAX_SKILL_SUPPORT_FILE_BYTES) {
    throw new SkillAuthoringError(
      "too_large",
      `${filePath} exceeds ${MAX_SKILL_SUPPORT_FILE_BYTES} bytes; split it into smaller files.`,
    );
  }
  const label = `${skillName}/${filePath}`;
  const finding = scanSkillFile(content, label).find((entry) => entry.severity === "critical");
  if (finding) {
    const fix =
      finding.ruleId === "literal-secret"
        ? "Replace the credential with a placeholder such as <API_KEY>; never store real secrets in skills."
        : "Remove or rewrite that line, then retry.";
    throw new SkillAuthoringError(
      "unsafe_content",
      `Refused: ${label} line ${finding.line} matches security rule "${finding.ruleId}" (${finding.message}). ${fix}`,
      { finding },
    );
  }
  return description === undefined ? {} : { description };
}

export async function writeSkillRootFile(params: {
  skillsRoot: string;
  skillName: string;
  filePath: string;
  content: string;
  maxSkillBytes?: number;
  assertCurrent?: () => void;
}): Promise<{ description?: string }> {
  const assertCurrent = params.assertCurrent ?? noop;
  const filePath = normalizeSkillFilePath(params.filePath);
  const validated = validateSkillFileContent({ ...params, filePath });
  assertCurrent();
  await fs.mkdir(params.skillsRoot, { recursive: true });
  assertCurrent();
  const skillDir = resolveSkillDir(params.skillsRoot, params.skillName);
  await fs.mkdir(skillDir, { recursive: true });
  const skillRoot = await root(skillDir);
  await skillRoot.write(filePath, params.content, {
    encoding: "utf8",
    mkdir: true,
    overwrite: true,
    assertBeforeMutation: assertCurrent,
  });
  return validated;
}

export async function removeSkillRootFile(params: {
  skillsRoot: string;
  skillName: string;
  filePath: string;
  assertCurrent?: () => void;
}): Promise<void> {
  const filePath = normalizeSkillFilePath(params.filePath);
  if (filePath === SKILL_FILE) {
    throw new SkillAuthoringError(
      "invalid_path",
      "SKILL.md cannot be removed on its own; remove the whole skill instead.",
    );
  }
  await removePathWithinRoot({
    rootDir: resolveSkillDir(params.skillsRoot, params.skillName),
    relativePath: filePath,
    force: false,
    assertBeforeMutation: params.assertCurrent ?? noop,
  });
}

const log = createSubsystemLogger("skills/authoring");

export async function commitSkillRootChange<T>(params: {
  config: OpenClawConfig;
  agentId: string;
  skillsRoot: string;
  skillName: string;
  source: PluginHookSkillChangedEvent["source"];
  pluginId?: string;
  apply: () => Promise<T>;
  beforeDispatch?: (result: T) => Promise<void>;
  assertCurrent?: () => void;
}): Promise<T> {
  const assertCurrent = params.assertCurrent ?? noop;
  assertCurrent();
  const skillDir = resolveSkillDir(params.skillsRoot, params.skillName);
  const hooked = hasCommittedSkillChangeHooks();
  const snapshot = async () =>
    hooked && (await pathExists(path.join(skillDir, SKILL_FILE)))
      ? await snapshotCommittedSkillArtifactBestEffort({
          skillDir,
          skillKey: params.skillName,
          source: params.source,
        })
      : undefined;
  const before = await snapshot();
  assertCurrent();
  const result = await params.apply();
  const after = await snapshot();
  try {
    const { refreshSkillsDiscovery } = await import("../runtime/refresh.js");
    await refreshSkillsDiscovery({
      config: params.config,
      reason: params.source === "workshop" || params.source === "plugin" ? "workshop" : "manual",
    });
  } catch (error) {
    log.warn(`Skill changed, but discovery refresh failed: ${formatErrorMessage(error)}`);
  }
  await params.beforeDispatch?.(result);
  if (before || after) {
    assertCurrent();
    await dispatchCommittedSkillChangeBestEffort({
      action: !before ? "created" : after ? "updated" : "removed",
      source: params.source,
      ...(params.pluginId ? { pluginId: params.pluginId } : {}),
      workspaceDir: resolveAgentWorkspaceDir(params.config, params.agentId),
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
    });
  }
  return result;
}
