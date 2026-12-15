import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
import {
  getAgentWorkspaceAccess,
  WorkspaceAccessUnavailableError,
} from "../../agents/workspace-access.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SkillsConfig } from "../../config/types.skills.js";
import type { ArchiveLogger } from "../../infra/archive.js";
import { resolvePathViaExistingAncestorSync } from "../../infra/boundary-path.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { pathExists } from "../../infra/fs-safe.js";
import { withExtractedArchiveRoot } from "../../infra/install-flow.js";
import {
  installPackageDir,
  requestDeferredPackageDirInstall,
  resolvePackageDirInstallTransaction,
} from "../../infra/install-package-dir.js";
import { isPathInside } from "../../infra/path-guards.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { evaluateSkillInstallPolicy } from "../../plugins/install-security-scan.js";
import type { InstallSafetyOverrides } from "../../plugins/install-security-scan.types.js";
import type { InstallPolicyOrigin, InstallPolicySource } from "../../security/install-policy.js";
import { loadSingleSkillDirectory, mayHaveSkillDescription } from "../loading/local-loader.js";
import {
  DEFAULT_MAX_RAW_ENTRIES_PER_DIRECTORY_SCAN,
  discoverSkillCandidates,
  resolveSkillDiscoveryLimits,
} from "../loading/skill-root-discovery.js";
import { resolveWorkspaceSkillInstallDir } from "./install-paths.js";
import {
  dispatchCommittedSkillChangeBestEffort,
  hasCommittedSkillChangeHooks,
  resolveCommittedSkillChangeSource,
  snapshotCommittedSkillArtifactBestEffort,
} from "./skill-change-hook.js";
import { checkClawHubSkillPlanAtPath, digestSkillReviewTree } from "./skill-tree-digest.js";
import type {
  WorkspaceSkillLifecycle,
  SkillInstallCheck,
  SkillArchiveInstallResult,
  SkillArchiveInstallFailureKind,
  SkillRootInstallFiles,
  SkillRootApplyResult,
} from "./workspace-types.js";

const DEFAULT_SKILL_ARCHIVE_ROOT_MARKERS = ["SKILL.md"] as const;
const log = createSubsystemLogger("skills");
export const CLAWHUB_SKILL_ARCHIVE_ROOT_MARKERS = [
  "SKILL.md",
  "skill.md",
  "skills.md",
  "SKILL.MD",
] as const;

type SkillArchiveInstallPolicy = {
  config?: OpenClawConfig;
  onInstallPolicyWarning?: InstallSafetyOverrides["onInstallPolicyWarning"];
  installId?: string;
  origin: InstallPolicyOrigin;
  requestedSpecifier?: string;
  source?: InstallPolicySource;
};

function installFailure(
  error: string,
  failureKind: SkillArchiveInstallFailureKind,
): Extract<SkillArchiveInstallResult, { ok: false }> {
  return { ok: false, error, failureKind };
}

async function hasSkillArchiveRoot(
  rootDir: string,
  rootMarkers: readonly string[],
): Promise<boolean> {
  for (const candidate of rootMarkers) {
    if (await pathExists(path.join(rootDir, candidate))) {
      return true;
    }
  }
  return false;
}

async function reviewCopiedSkill(
  copyDir: string,
  reviewDir: string,
  review: () => ReturnType<SkillInstallCheck>,
): ReturnType<SkillInstallCheck> {
  const before = await digestSkillReviewTree(copyDir);
  const failure = await review();
  if (failure || (await digestSkillReviewTree(reviewDir)) === before) {
    return failure;
  }
  return {
    error: "Skill files changed during policy review. Install the reviewed files again.",
    failureKind: "invalid-request" as const,
  };
}

async function hasCanonicalInstructions(sourceDir: string) {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  return entries.some((entry) => entry.isFile() && entry.name === "SKILL.md");
}

async function needsClawHubNormalization(
  sourceDir: string,
  slug: string,
  limits?: SkillsConfig["limits"],
) {
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  const canonical = path.join(sourceDir, "SKILL.md");
  if (entries.some((entry) => entry.isDirectory()) && !(await pathExists(canonical))) {
    const source = "openclaw-workspace";
    const discovery = resolveSkillDiscoveryLimits({ skills: { limits } });
    const defaults = resolveSkillDiscoveryLimits();
    const maxBytes = Math.max(defaults.maxSkillFileBytes, discovery.maxSkillFileBytes);
    const matchesNestedRoot =
      slug === "skills" ||
      (slug.toLowerCase() === "skills" &&
        (await pathExists(
          path.join(path.dirname(sourceDir), path.basename(sourceDir).toUpperCase()),
        )));
    let maxCandidatesPerRoot = discovery.maxCandidatesPerRoot;
    for (;;) {
      const scan = discoverSkillCandidates({
        dir: sourceDir,
        source,
        stagedGroup: { name: slug, matchesNestedRoot },
        limits: { ...discovery, maxCandidatesPerRoot },
        allowedSymlinkTargetRealPaths: [],
      });
      for (const { skillDir, skillDirRealPath, skillFileStat } of scan.candidates) {
        if (skillFileStat?.isFile() && skillFileStat.size > maxBytes) {
          if (mayHaveSkillDescription(skillDir, skillDirRealPath, maxBytes)) {
            return false;
          }
          continue;
        }
        if (
          loadSingleSkillDirectory({
            skillDir,
            rootRealPath: skillDirRealPath,
            source,
            maxBytes,
            rejectHardlinks: true,
          })
        ) {
          return false;
        }
      }
      if (!scan.truncated) {
        break;
      }
      if (maxCandidatesPerRoot >= DEFAULT_MAX_RAW_ENTRIES_PER_DIRECTORY_SCAN) {
        return false;
      }
      maxCandidatesPerRoot = DEFAULT_MAX_RAW_ENTRIES_PER_DIRECTORY_SCAN;
    }
  }
  return true;
}

async function canonicalizeInstructions(stageDir: string) {
  const entries = await fs.readdir(stageDir, { withFileTypes: true });
  const canonical = path.join(stageDir, "SKILL.md");
  const matches = entries.filter((entry) => entry.name.toLowerCase() === "skill.md");
  const conflict = matches.find((entry) => entry.isDirectory());
  if (conflict) {
    throw new Error(
      `A folder named ${conflict.name} would conflict with SKILL.md in backups. Choose another version.`,
    );
  }
  const singular = matches.find((entry) => entry.isFile());
  if (singular) {
    const intermediate = path.join(stageDir, `.openclaw-skill-${randomUUID()}`);
    await fs.rename(path.join(stageDir, singular.name), intermediate);
    await fs.rename(intermediate, canonical);
    return;
  }
  const plural = entries.find(
    (entry) => entry.isFile() && entry.name.toLowerCase() === "skills.md",
  );
  if (!plural) {
    throw new Error("archive is missing SKILL.md");
  }
  await fs.copyFile(path.join(stageDir, plural.name), canonical, constants.COPYFILE_EXCL);
}

const TRANSIENT_ARCHIVE_ERROR_PATTERNS = [
  "enoent",
  "enospc",
  "eio",
  "eacces",
  "eperm",
  "ebusy",
  "emfile",
  "enfile",
  "timeout",
  "timed out",
] as const;

function archiveFailureKind(error: string): SkillArchiveInstallFailureKind {
  const lower = error.toLowerCase();
  return lower.startsWith("failed to install skill:") ||
    TRANSIENT_ARCHIVE_ERROR_PATTERNS.some((pattern) => lower.includes(pattern))
    ? "unavailable"
    : "invalid-request";
}

export async function installExtractedSkillRoot(
  params: SkillRootInstallFiles & {
    policy?: SkillArchiveInstallPolicy;
    beforePersistentEffect?: () => void | Promise<void>;
  },
): Promise<SkillArchiveInstallResult> {
  try {
    const changeSource = resolveCommittedSkillChangeSource(params.policy?.origin.type);
    const sourceVersionValue = params.policy?.origin.version ?? params.policy?.origin.commit;
    const sourceVersion =
      typeof sourceVersionValue === "string" || typeof sourceVersionValue === "number"
        ? String(sourceVersionValue)
        : undefined;
    const captureChanges = hasCommittedSkillChangeHooks();
    const workspaceAccess = getAgentWorkspaceAccess(params.workspaceDir, "loadSkills");
    const access = workspaceAccess?.loadSkills ? workspaceAccess : undefined;
    if (access && !access.applySkillRoot) {
      throw new WorkspaceAccessUnavailableError(
        "Remote workspace skill installation is unavailable",
      );
    }
    if (params.deferCommit && access) {
      throw new WorkspaceAccessUnavailableError(
        "Transactional ClawHub skill replacement is unavailable for a remote workspace",
      );
    }
    const { policy: _policy, beforePersistentEffect, ...files } = params;
    params.beforePersistentApply?.();
    const request = {
      ...files,
      ...(params.policy?.origin.type === "clawhub" && params.policy.config?.skills?.limits
        ? { discoveryLimits: resolveSkillDiscoveryLimits(params.policy.config) }
        : {}),
      ...(beforePersistentEffect
        ? {
            authorizeMutation: async () => {
              await beforePersistentEffect();
            },
          }
        : {}),
      ...(captureChanges ? { changes: { source: changeSource, sourceVersion } } : {}),
    };
    const review = async (
      mode: SkillRootInstallFiles["mode"],
      sourceDir: string,
    ): ReturnType<SkillInstallCheck> => {
      if (!params.policy) {
        await params.beforePersistentEffect?.();
        return undefined;
      }
      const scanResult = await evaluateSkillInstallPolicy({
        config: params.policy.config,
        onInstallPolicyWarning: params.policy.onInstallPolicyWarning,
        installId: params.policy.installId ?? "archive",
        logger: params.logger ?? {},
        origin: params.policy.origin,
        requestedSpecifier: params.policy.requestedSpecifier,
        source: params.policy.source,
        mode,
        skillName: params.slug,
        sourceDir,
      });
      await params.beforePersistentEffect?.();
      params.beforePersistentApply?.();
      return scanResult?.blocked
        ? {
            error: scanResult.blocked.reason,
            failureKind:
              scanResult.blocked.code === "security_scan_failed"
                ? "unavailable"
                : "invalid-request",
          }
        : undefined;
    };
    const reviewUploaded = (mode: SkillRootInstallFiles["mode"], dir: string) =>
      params.policy?.origin.type === "clawhub"
        ? reviewCopiedSkill(dir, dir, () => review(mode, dir))
        : review(mode, dir);
    const result = access?.applySkillRoot
      ? await access.applySkillRoot({
          ...request,
          beforeInstall: (mode) => reviewUploaded(mode, params.extractedRoot),
          beforeNormalizedInstall: (mode) =>
            withTempWorkspace(
              { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-skill-policy-" },
              async ({ dir }) => {
                const stage = path.join(dir, "source");
                await fs.cp(params.extractedRoot, stage, {
                  recursive: true,
                  verbatimSymlinks: true,
                });
                await canonicalizeInstructions(stage);
                return reviewUploaded(mode, stage);
              },
            ),
        })
      : await applyExtractedSkillRoot({
          ...request,
          beforeInstall: (mode) => review(mode, params.extractedRoot),
          beforeNormalizedInstall: review,
        });
    if (!result.ok) {
      return result;
    }
    const publishChange = async () => {
      try {
        const { refreshSkillsDiscovery } = await import("../runtime/refresh.js");
        await refreshSkillsDiscovery({
          workspaceDir: params.workspaceDir,
          config: params.policy?.config,
        });
      } catch (error) {
        log.warn(`Skill installed, but discovery refresh failed: ${formatErrorMessage(error)}`);
      }
      if (captureChanges) {
        await dispatchCommittedSkillChangeBestEffort({
          action: result.mode === "update" ? "updated" : "created",
          source: changeSource,
          workspaceDir: params.workspaceDir,
          before: result.before,
          after: result.after,
          logger: params.logger,
        });
      }
    };
    const transaction = result.transaction;
    if (!transaction) {
      await publishChange();
    }
    return {
      ok: true,
      targetDir: result.targetDir,
      ...(transaction
        ? {
            transaction: {
              commit: async (assertCurrent) => {
                await transaction.commit(assertCurrent);
                await publishChange();
              },
              rollback: (assertCurrent) => transaction.rollback(assertCurrent),
            },
          }
        : {}),
    };
  } catch (err) {
    return installFailure(formatErrorMessage(err), "unavailable");
  }
}

export async function applyExtractedSkillRoot(
  params: Omit<
    Parameters<WorkspaceSkillLifecycle["applyExtractedSkillRoot"]>[0],
    "beforeNormalizedInstall"
  > & {
    authorizeMutation?: () => Promise<void>;
    beforeNormalizedInstall?: (
      mode: SkillRootInstallFiles["mode"],
      stageDir: string,
    ) => ReturnType<SkillInstallCheck>;
  },
): Promise<SkillRootApplyResult> {
  try {
    if (params.deferCommit && !params.assertOwned) {
      return installFailure(
        "Deferred skill replacement requires a live owner guard.",
        "invalid-request",
      );
    }
    const isClawHub = params.rootMarkers?.includes("skills.md");
    if (
      !(await hasSkillArchiveRoot(
        params.extractedRoot,
        params.rootMarkers ?? DEFAULT_SKILL_ARCHIVE_ROOT_MARKERS,
      ))
    ) {
      if (isClawHub && !(await pathExists(params.extractedRoot))) {
        return installFailure(
          "ClawHub skill source directory is missing. Check the skill reference or choose another version.",
          "invalid-request",
        );
      }
      return installFailure("archive is missing SKILL.md", "invalid-request");
    }
    let targetDir: string;
    try {
      targetDir = resolveWorkspaceSkillInstallDir(params.workspaceDir, params.slug);
    } catch (err) {
      return installFailure(formatErrorMessage(err), "invalid-request");
    }
    const installBase = resolvePathViaExistingAncestorSync(path.dirname(targetDir));
    if (isPathInside(resolvePathViaExistingAncestorSync(params.extractedRoot), installBase)) {
      return installFailure(
        "Put the skill in its own folder and install from there.",
        "invalid-request",
      );
    }
    const targetExists = await pathExists(targetDir);
    if (params.deferCommit && params.expectedClawHubState && !targetExists) {
      return installFailure("Guarded skill update target disappeared.", "invalid-request");
    }
    const effectiveMode = params.mode === "update" && targetExists ? "update" : "install";
    if (params.mode === "install" && targetExists) {
      return installFailure(
        `Skill already exists at ${targetDir}. Re-run with force/update.`,
        "invalid-request",
      );
    }
    const snapshot = (changes: NonNullable<typeof params.changes>, includeSourceVersion = false) =>
      snapshotCommittedSkillArtifactBestEffort({
        skillDir: targetDir,
        skillKey: params.slug,
        source: changes.source,
        ...(includeSourceVersion ? { sourceVersion: changes.sourceVersion } : {}),
        logger: params.logger,
      });
    const before =
      params.changes && effectiveMode === "update" ? await snapshot(params.changes) : undefined;
    const stageInstructions =
      isClawHub &&
      (!params.beforeInstall || params.beforeNormalizedInstall !== undefined) &&
      !(await hasCanonicalInstructions(params.extractedRoot));
    if (!stageInstructions) {
      const failure = await params.beforeInstall?.(effectiveMode);
      if (failure) {
        return installFailure(failure.error, failure.failureKind);
      }
    }
    let policyFailure: Awaited<ReturnType<SkillInstallCheck>>;
    const expectedClawHubState = params.expectedClawHubState;
    let replacementBlocked: string | undefined;
    const installParams: Parameters<typeof installPackageDir>[0] = {
      sourceDir: params.extractedRoot,
      targetDir,
      mode: effectiveMode,
      timeoutMs: params.timeoutMs ?? 120_000,
      logger: params.logger,
      copyErrorPrefix: "failed to install skill",
      afterCopy: stageInstructions
        ? async (stageDir) => {
            if (await needsClawHubNormalization(stageDir, params.slug, params.discoveryLimits)) {
              await canonicalizeInstructions(stageDir);
              policyFailure = await params.beforeNormalizedInstall?.(effectiveMode, stageDir);
            } else if (params.beforeInstall) {
              const check = params.beforeInstall;
              policyFailure = await reviewCopiedSkill(stageDir, params.extractedRoot, () =>
                check(effectiveMode),
              );
            }
            if (policyFailure) {
              throw new Error(policyFailure.error);
            }
          }
        : undefined,
      beforePersistentApply: params.beforePersistentApply,
      authorizeMutation: params.authorizeMutation,
      requireExistingTarget: Boolean(params.deferCommit && expectedClawHubState),
      hasDeps: false,
      depsLogMessage: "",
      ...(expectedClawHubState !== undefined
        ? {
            afterBackup: async (backupDir: string) => {
              const current = expectedClawHubState
                ? await checkClawHubSkillPlanAtPath(expectedClawHubState, backupDir)
                : {
                    ok: false as const,
                    error: `Skill ${JSON.stringify(params.slug)} appeared during update.`,
                  };
              replacementBlocked = current.ok
                ? undefined
                : `${current.error} Updating replaces the installed skill directory.`;
              return replacementBlocked
                ? { ok: false as const, error: replacementBlocked }
                : { ok: true as const };
            },
          }
        : {}),
    };
    const install = await installPackageDir(
      params.deferCommit
        ? requestDeferredPackageDirInstall(installParams, params.assertOwned)
        : installParams,
    );
    if (!install.ok) {
      return {
        ...installFailure(
          policyFailure?.error ?? install.error,
          policyFailure?.failureKind ?? (replacementBlocked ? "invalid-request" : "unavailable"),
        ),
        ...(replacementBlocked ? { replacementBlocked } : {}),
        ...(install.recoveryIncomplete ? { recoveryIncomplete: true } : {}),
      };
    }
    const transaction = resolvePackageDirInstallTransaction(install);
    if (params.deferCommit && !transaction) {
      return {
        ...installFailure(
          "Transactional skill replacement did not return a receipt.",
          "unavailable",
        ),
        recoveryIncomplete: true,
      };
    }
    const after = params.changes ? await snapshot(params.changes, true) : undefined;
    return {
      ok: true,
      targetDir,
      mode: effectiveMode,
      before,
      after,
      ...(transaction ? { transaction } : {}),
    };
  } catch (err) {
    return installFailure(formatErrorMessage(err), "unavailable");
  }
}

export async function installSkillArchiveFromPath(params: {
  archivePath: string;
  workspaceDir: string;
  slug: string;
  force?: boolean;
  timeoutMs?: number;
  logger?: ArchiveLogger;
  policy?: SkillArchiveInstallPolicy;
  beforePersistentApply?: () => void;
}): Promise<SkillArchiveInstallResult> {
  const result = await withExtractedArchiveRoot({
    archivePath: params.archivePath,
    tempDirPrefix: "openclaw-skill-archive-",
    timeoutMs: params.timeoutMs ?? 120_000,
    logger: params.logger,
    rootMarkers: ["SKILL.md"],
    onExtracted: async (rootDir) =>
      await installExtractedSkillRoot({
        workspaceDir: params.workspaceDir,
        slug: params.slug,
        extractedRoot: rootDir,
        mode: params.force ? "update" : "install",
        timeoutMs: params.timeoutMs,
        logger: params.logger,
        policy: params.policy,
        beforePersistentApply: params.beforePersistentApply,
      }),
  });
  if (!result.ok) {
    const error = result.error.includes("unexpected archive layout")
      ? "archive is missing SKILL.md"
      : result.error;
    const failureKind =
      "failureKind" in result &&
      (result.failureKind === "invalid-request" || result.failureKind === "unavailable")
        ? result.failureKind
        : archiveFailureKind(error);
    return installFailure(error, failureKind);
  }
  return result;
}
