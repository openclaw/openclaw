import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage, hasErrnoCode } from "../../infra/errors.js";
import { acquireGitSource } from "../../infra/git-source.js";
import { sanitizeHostExecEnv } from "../../infra/host-env-security.js";
import { withInstallWorkspace } from "../../infra/install-source-utils.js";
import { hasNodeErrorCode } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isImmutableGitCommitRef, parseGitPluginSpec } from "../../plugins/git-source-spec.js";
import type { InstallSafetyOverrides } from "../../plugins/install-security-scan.types.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { resolveUserPath } from "../../utils.js";
import {
  loadSingleSkillDirectory,
  type LocalSkillLoadDiagnostic,
} from "../loading/local-loader.js";
import { readSkillSourceInstall } from "../loading/skill-entry-metadata.js";
import { resolveSkillDiscoveryLimits } from "../loading/skill-root-discovery.js";
import { loadSkillRootRecords } from "../loading/skill-root-loader.js";
import { tryRealpath } from "../loading/symlink-targets.js";
import { installExtractedSkillRoot } from "./archive-install.js";
import { resolveWorkspaceSkillInstallDir, validateRequestedSkillSlug } from "./install-paths.js";
import { recordSkillSourceInstall, type SkillSourceOrigin } from "./source-install-metadata.js";

const log = createSubsystemLogger("skills");

type Logger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

type SkillSourceInstallParams = {
  workspaceDir: string;
  spec: string;
  slug?: string;
  force?: boolean;
  timeoutMs?: number;
  logger?: Logger;
  config?: OpenClawConfig;
  onInstallPolicyWarning?: InstallSafetyOverrides["onInstallPolicyWarning"];
};

type InstalledSkillSource = {
  slug: string;
  targetDir: string;
  source: "path" | "git";
  git?: SkillSourceOrigin["git"];
};

function resolveChosenSkillName(params: {
  workspaceDir: string;
  slug: string;
  explicit: boolean;
  originalName: string | undefined;
  config?: OpenClawConfig;
}): string | undefined {
  const targetDir = resolveWorkspaceSkillInstallDir(params.workspaceDir, params.slug);
  const installed = readSkillSourceInstall(targetDir);
  if (!params.explicit) {
    return installed?.name;
  }
  if (!params.originalName || installed?.slug !== params.slug || installed.name) {
    return params.slug;
  }
  const targetRealPath = tryRealpath(targetDir);
  const keepsSlug = loadSkillRootRecords({
    dir: path.dirname(targetDir),
    source: "openclaw-workspace",
    config: params.config,
    onDiagnostic: () => {},
  }).some(({ skill }) => {
    const isTarget = tryRealpath(skill.baseDir) === targetRealPath;
    return isTarget ? skill.name === params.slug : skill.name === params.originalName;
  });
  return keepsSlug ? params.slug : undefined;
}

const gitCommandEnv = () => ({
  baseEnv: {},
  env: sanitizeHostExecEnv({
    baseEnv: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    blockPathOverrides: false,
  }),
});

// A Git export deliberately omits history and local edits. Unlike a directory
// install, even replacing the source itself with the staged copy loses data.
async function assertGitReplacementSafe(url: string, target: string, timeoutMs?: number) {
  const targetStat = await fs.stat(target, { bigint: true }).catch((error: unknown) => {
    if (!hasNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
  });
  if (!targetStat) {
    return;
  }
  const refuse = () =>
    new Error("Cannot safely replace this skill from local Git. Use a different --as name.");
  // Do not mistake an insteadOf rewrite to a local checkout for a network clone.
  const resolved = await runCommandWithTimeout(["git", "ls-remote", "--get-url", "--", url], {
    ...gitCommandEnv(),
    timeoutMs: timeoutMs ?? 120_000,
  });
  if (resolved.code !== 0 || resolved.stdout.replace(/\r?\n$/, "") !== url) {
    throw refuse();
  }
  if (/^(?:https?|ssh|git):\/\//i.test(url) || /^[^/@:\s]+@[^/:\s]+:/.test(url)) {
    return;
  }
  // Only allow a verifiably separate, ordinary checkout. Avoid URL normalization
  // changing Git's path, and refuse indirection rather than following gitfiles,
  // shared object stores or links that may themselves be removed with the target.
  try {
    const fileUrl = /^file:\/\//i.test(url);
    const local = fileUrl ? fileURLToPath(url) : url;
    if (fileUrl && (/[?\\]/.test(url) || decodeURIComponent(url).split("/").includes(".."))) {
      throw refuse();
    }
    if (local.split(path.sep).includes("..")) {
      throw refuse();
    }
    const root = path.resolve(local);
    for (let dir = root; ; dir = path.dirname(dir)) {
      const stat = await fs.lstat(dir, { bigint: true });
      if (!stat.isDirectory() || (stat.dev === targetStat.dev && stat.ino === targetStat.ino)) {
        throw refuse();
      }
      if (path.dirname(dir) === dir) {
        break;
      }
    }
    const gitDir = path.join(root, ".git");
    if (!(await fs.lstat(gitDir)).isDirectory()) {
      throw refuse();
    }
    for (const dir of [".", "objects", "objects/info", "refs"]) {
      const entries = await fs.readdir(path.join(gitDir, dir), { withFileTypes: true });
      if (
        entries.some(
          (entry) => entry.isSymbolicLink() || /^(?:commondir|alternates)$/i.test(entry.name),
        )
      ) {
        throw refuse();
      }
    }
  } catch {
    throw refuse();
  }
}

async function installLocalSkillDir(
  params: Omit<SkillSourceInstallParams, "spec"> & {
    sourceDir: string;
    sourceSpec: string;
    gitUrl?: string;
    source: "path" | "git";
    fallbackLabel: string;
    git?: SkillSourceOrigin["git"];
  },
): Promise<InstalledSkillSource> {
  const { sourceDir, fallbackLabel, slug: slugInput, config } = params;
  const explicit = normalizeOptionalString(slugInput);
  const requestedSlug = explicit ? validateRequestedSkillSlug(explicit) : undefined;
  let rootRealPath: string;
  try {
    rootRealPath = await fs.realpath(sourceDir);
  } catch (error) {
    throw new Error(`Skill path not found: ${sourceDir}`, { cause: error });
  }
  const diagnostics: LocalSkillLoadDiagnostic[] = [];
  const loaded = loadSingleSkillDirectory({
    skillDir: rootRealPath,
    rootRealPath,
    source: "source-install",
    maxBytes: resolveSkillDiscoveryLimits(config).maxSkillFileBytes,
    rejectHardlinks: false,
    onDiagnostic: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  });
  if (!loaded) {
    const message = diagnostics[0]?.message ?? "SKILL.md is missing";
    throw new Error(`Skill source is not loadable: ${message}`);
  }
  const slug = (() => {
    if (requestedSlug) {
      return requestedSlug;
    }
    const frontmatterName = normalizeOptionalString(loaded.frontmatter.name);
    if (frontmatterName) {
      try {
        return validateRequestedSkillSlug(frontmatterName);
      } catch {}
    }
    return validateRequestedSkillSlug(fallbackLabel);
  })();
  const workspaceAccess = getAgentWorkspaceAccess(params.workspaceDir, "loadSkills");
  const access = workspaceAccess?.loadSkills ? workspaceAccess : undefined;
  if (access && !access.recordSkillSourceInstall) {
    throw new Error("Remote workspace skill source tracking is unavailable");
  }
  if (params.force && params.gitUrl && !access) {
    await assertGitReplacementSafe(
      params.gitUrl,
      resolveWorkspaceSkillInstallDir(params.workspaceDir, slug),
      params.timeoutMs,
    );
  }
  const name = resolveChosenSkillName({
    workspaceDir: params.workspaceDir,
    slug,
    explicit: requestedSlug !== undefined,
    originalName: normalizeOptionalString(loaded.frontmatter.name),
    config,
  });
  const recordInstall = access?.recordSkillSourceInstall ?? recordSkillSourceInstall;
  const install = await installExtractedSkillRoot({
    workspaceDir: params.workspaceDir,
    slug,
    extractedRoot: rootRealPath,
    sourceInputPath: sourceDir,
    mode: params.force ? "update" : "install",
    timeoutMs: params.timeoutMs,
    logger: params.logger,
    policy: {
      config: params.config,
      onInstallPolicyWarning: params.onInstallPolicyWarning,
      installId: params.source,
      origin: {
        type: params.source,
        spec: params.sourceSpec,
        ...(params.git?.commit ? { commit: params.git.commit } : {}),
        ...(params.git?.ref ? { ref: params.git.ref } : {}),
      },
      source:
        params.source === "git"
          ? {
              kind: "git",
              authority: "third-party",
              mutable: !isImmutableGitCommitRef(params.git?.ref),
              network: true,
            }
          : { kind: "local-path", authority: "user", mutable: true, network: false },
      requestedSpecifier: params.sourceSpec,
    },
  });
  if (!install.ok) {
    throw new Error(install.error);
  }

  await recordInstall({
    workspaceDir: params.workspaceDir,
    targetDir: install.targetDir,
    origin: {
      version: 1,
      source: params.source,
      spec: params.sourceSpec,
      slug,
      ...(name ? { name } : {}),
      installedAt: Date.now(),
      ...(params.git ? { git: params.git } : {}),
    },
  });
  try {
    const { refreshSkillsDiscovery } = await import("../runtime/refresh.js");
    await refreshSkillsDiscovery({ workspaceDir: params.workspaceDir, config: params.config });
  } catch (error) {
    log.warn(`Skill source saved, but discovery refresh failed: ${formatErrorMessage(error)}`);
  }

  return {
    slug,
    targetDir: install.targetDir,
    source: params.source,
    ...(params.git ? { git: params.git } : {}),
  };
}

async function installGitSkill(params: SkillSourceInstallParams): Promise<InstalledSkillSource> {
  const parsed = parseGitPluginSpec(params.spec);
  if (!parsed) {
    throw new Error(`Unsupported git skill spec: ${params.spec}`);
  }

  return await withInstallWorkspace("openclaw-git-skill-", async (tmpDir) => {
    const repoDir = path.join(tmpDir, "repo");
    const exportDir = path.join(tmpDir, "export");
    params.logger?.info?.(
      `Cloning ${sanitizeForLog(redactSensitiveUrlLikeString(parsed.label))}...`,
    );
    const acquired = await acquireGitSource({
      ...parsed,
      repoDir,
      refMode: "resolve-remote",
      timeoutMs: params.timeoutMs,
      commandEnv: gitCommandEnv,
    });
    if (!acquired.ok) {
      throw new Error(acquired.error);
    }

    const git = {
      url: redactSensitiveUrlLikeString(parsed.url),
      ...(parsed.ref ? { ref: parsed.ref } : {}),
      commit: acquired.commit,
      resolvedAt: new Date().toISOString(),
    };
    try {
      await fs.cp(repoDir, exportDir, {
        recursive: true,
        filter: (source) => !path.relative(repoDir, source).split(path.sep).includes(".git"),
      });
    } catch (err) {
      throw new Error(`failed to prepare git skill source: ${String(err)}`, { cause: err });
    }

    return await installLocalSkillDir({
      ...params,
      sourceDir: exportDir,
      gitUrl: parsed.url,
      sourceSpec: redactSensitiveUrlLikeString(parsed.normalizedSpec),
      source: "git",
      fallbackLabel: path.basename(parsed.label),
      git,
    });
  });
}

export function isSkillSourceInstallSpec(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.toLowerCase().startsWith("git:") ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("./") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("..\\") ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    path.isAbsolute(trimmed)
  );
}

export async function installSkillFromSource(
  params: SkillSourceInstallParams,
): Promise<InstalledSkillSource> {
  const spec = params.spec.trim();
  if (spec.toLowerCase().startsWith("git:")) {
    return await installGitSkill({ ...params, spec });
  }
  const sourceDir = resolveUserPath(spec);
  let stat;
  try {
    stat = await fs.stat(sourceDir);
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw new Error(`Skill path not found: ${sourceDir}`, { cause: error });
    }
  }
  if (!stat) {
    throw new Error(`Skill path not found: ${sourceDir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Skill path is not a directory: ${sourceDir}`);
  }
  return await installLocalSkillDir({
    ...params,
    sourceDir,
    sourceSpec: spec,
    source: "path",
    fallbackLabel: path.basename(path.resolve(sourceDir)).trim(),
  });
}
