import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { DirectoryIdentity } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSandboxPath } from "../../agents/sandbox-paths.js";
import type { SandboxStateOwnerPath } from "../../agents/sandbox/state-owner-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { retainMutationAuthority } from "../../infra/mutation-authority.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveUserPath } from "../../utils.js";
import {
  prepareSkillLibrarySelection,
  readSelectedSkillLibraryFiles,
} from "../library/selection.js";
import { getSkillsSnapshotVersion, getSkillsResourceVersion } from "../runtime/refresh-state.js";
import { syncSkillsFilesystem } from "../runtime/refresh.js";
import { resolveSkillSnapshotExecutionFileHost } from "../runtime/skill-snapshot-provenance.js";
import { fingerprintSkillSnapshotConfig } from "../runtime/snapshot-config-fingerprint.js";
import { resolveSkillKey } from "../skill-key.js";
import type {
  SkillEligibilityContext,
  SkillEntry,
  SkillSnapshot,
  SkillUsagePath,
} from "../types.js";
import { shouldSyncSkillPath } from "./skill-paths.js";
import { resolveSkillTelemetrySource } from "./source.js";
import { prepareWorkspaceSkills } from "./workspace-skill-loader.js";
import { SKILLS_SYNC_BATCH_SIZE } from "./workspace-skill-sync-files.js";

const skillsLogger = createSubsystemLogger("skills");
const skillsSyncQueue = new KeyedAsyncQueue();

type SyncedSkillsManifest = {
  destinations: Record<string, unknown>;
  skillRootsFingerprint: string;
  skillsVersion: number;
  sourceVersion: number;
};

const syncedSkillsUsageCache = new Map<
  string,
  {
    manifest: SyncedSkillsManifest;
    manifestKey: string;
    skillUsagePaths: SkillUsagePath[];
    targetIdentity: DirectoryIdentity;
    readOnlyTarget: boolean;
  }
>();

function resolveSyncedSkillIdentity(skillKey: string, skillName: string): string {
  return JSON.stringify([skillKey, skillName]);
}

function parseSyncedSkillsManifest(value: unknown): SyncedSkillsManifest | null {
  if (
    !isRecord(value) ||
    typeof value.skillsVersion !== "number" ||
    !Number.isFinite(value.skillsVersion) ||
    typeof value.sourceVersion !== "number" ||
    !Number.isFinite(value.sourceVersion) ||
    typeof value.skillRootsFingerprint !== "string" ||
    !isRecord(value.destinations)
  ) {
    return null;
  }
  return {
    destinations: value.destinations,
    skillRootsFingerprint: value.skillRootsFingerprint,
    skillsVersion: value.skillsVersion,
    sourceVersion: value.sourceVersion,
  };
}

function resolveSyncedSkillsManifestKey(
  manifest: Omit<SyncedSkillsManifest, "destinations">,
  entryKeys: string[],
): string {
  return JSON.stringify([
    manifest.skillsVersion,
    manifest.skillRootsFingerprint,
    entryKeys,
    manifest.sourceVersion,
  ]);
}

async function validateSyncedSkillPath(directoryPath: string, readPath: string): Promise<boolean> {
  const directory = await fsp.lstat(directoryPath).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  });
  if (!directory?.isDirectory()) {
    return false;
  }
  const file = await fsp.lstat(readPath).catch((error: unknown) => {
    if (hasErrnoCode(error, "ENOENT") || hasErrnoCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  });
  return file?.isFile() === true;
}

async function validateSyncedSkillUsagePaths(
  targetSkillsDir: string,
  skillUsagePaths: SkillUsagePath[],
): Promise<boolean> {
  for (const usage of skillUsagePaths) {
    const destination = path.relative(targetSkillsDir, usage.readPath).split(path.sep)[0];
    if (
      !destination ||
      !(await validateSyncedSkillPath(path.join(targetSkillsDir, destination), usage.readPath))
    ) {
      return false;
    }
  }
  return true;
}

type SyncedSkillTreeFingerprint = { source: string; destination: string };

function parseSyncedSkillsFingerprint(value: string): {
  roots: string;
  trees: Record<string, SyncedSkillTreeFingerprint>;
} {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      isRecord(parsed[1])
    ) {
      const trees: Record<string, SyncedSkillTreeFingerprint> = {};
      for (const [identity, entry] of Object.entries(parsed[1])) {
        if (
          !isRecord(entry) ||
          typeof entry.source !== "string" ||
          typeof entry.destination !== "string"
        ) {
          return { roots: value, trees: {} };
        }
        trees[identity] = { source: entry.source, destination: entry.destination };
      }
      return { roots: parsed[0], trees };
    }
  } catch {}
  return { roots: value, trees: {} };
}

async function fingerprintSkillTree(
  directory: string,
  filterIgnored = false,
): Promise<string | undefined> {
  const hash = createHash("sha256");
  const visit = async (relative: string): Promise<void> => {
    const file = path.join(directory, relative);
    const stat = await fsp.lstat(file, { bigint: true });
    hash.update(
      JSON.stringify([
        relative,
        stat.dev.toString(),
        stat.ino.toString(),
        stat.mode.toString(),
        stat.isDirectory() ? null : stat.size.toString(),
        stat.isDirectory() ? null : stat.mtimeNs.toString(),
        stat.isDirectory() ? null : stat.ctimeNs.toString(),
      ]),
    );
    if (stat.isDirectory()) {
      for (const child of (await fsp.readdir(file)).toSorted()) {
        if (!filterIgnored || shouldSyncSkillPath(path.join(file, child))) {
          await visit(path.join(relative, child));
        }
      }
    } else if (stat.isSymbolicLink()) {
      hash.update(JSON.stringify(await fsp.readlink(file)));
    }
  };
  try {
    await visit("");
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

export async function syncWorkspaceSkills(params: {
  sourceWorkspaceDir: string;
  targetWorkspaceDir: string;
  config?: OpenClawConfig;
  skillFilter?: string[];
  agentId?: string;
  eligibility?: SkillEligibilityContext;
  managedSkillsDir?: string;
  bundledSkillsDir?: string;
  pluginSkillsDir?: string;
  skillsSnapshot?: SkillSnapshot;
  readOnlyTarget?: boolean;
  assertCurrent?: () => void;
  stateOwnerPath?: SandboxStateOwnerPath;
}): Promise<SkillUsagePath[]> {
  const assertCurrent = params.assertCurrent
    ? retainMutationAuthority(params.assertCurrent)
    : undefined;
  assertCurrent?.();
  const sourceDir = resolveUserPath(params.sourceWorkspaceDir);
  const targetDir = resolveUserPath(params.targetWorkspaceDir);
  if (sourceDir === targetDir) {
    return [];
  }

  using phases = observeDiagnosticsTimelinePhases(
    "attempt.setup.sandbox.layout.skills_sync.queue_wait",
  );
  const synced = await skillsSyncQueue.enqueue(`syncSkills:${targetDir}`, async () => {
    phases.mark("attempt.setup.sandbox.layout.skills_sync.identity");
    assertCurrent?.();
    const targetSkillsDir = path.join(targetDir, "skills");
    const skillsSnapshot = params.skillsSnapshot;
    const skillRoots = skillsSnapshot?.skillRoots;
    const executionWorkspaceFileHost = resolveSkillSnapshotExecutionFileHost(skillsSnapshot);
    const sourceWorkspace = skillRoots?.agentWorkspaceDir ?? sourceDir;
    const skillRootsFingerprint = sha256Hex(
      JSON.stringify([
        sourceDir,
        params.agentId ? normalizeAgentId(params.agentId) : undefined,
        params.config ? fingerprintSkillSnapshotConfig(params.config) : undefined,
        params.managedSkillsDir,
        params.bundledSkillsDir,
        params.pluginSkillsDir,
        skillRoots?.agentWorkspaceDir,
        skillRoots?.executionWorkspaceDir,
        executionWorkspaceFileHost,
        skillsSnapshot?.librarySelections,
      ]),
    );
    phases.mark("attempt.setup.sandbox.layout.skills_sync.directory");
    const filesystem = (operation: Parameters<typeof syncSkillsFilesystem>[0]) =>
      syncSkillsFilesystem(
        operation,
        assertCurrent,
        (phase) => phases.mark(`attempt.setup.sandbox.layout.skills_sync.${phase}`),
        params.stateOwnerPath,
      );
    const prepared = await filesystem({ operation: "prepare", directory: targetSkillsDir });
    if (!prepared || !("target" in prepared)) {
      throw new Error("Skills filesystem preparation returned no target");
    }
    const target = prepared.target;
    const manifest = parseSyncedSkillsManifest(prepared.manifest);
    assertCurrent?.();
    phases.mark("attempt.setup.sandbox.layout.skills_sync.reuse");
    const expectedManifestKey =
      skillsSnapshot?.version === getSkillsSnapshotVersion(sourceWorkspace)
        ? resolveSyncedSkillsManifestKey(
            {
              skillRootsFingerprint,
              skillsVersion: skillsSnapshot.version,
              sourceVersion: getSkillsResourceVersion(sourceWorkspace),
            },
            skillsSnapshot.skills
              .map((skill) => resolveSyncedSkillIdentity(skill.skillKey ?? skill.name, skill.name))
              .toSorted(),
          )
        : undefined;
    const cachedUsage = syncedSkillsUsageCache.get(targetSkillsDir);
    const manifestKey = manifest
      ? resolveSyncedSkillsManifestKey(manifest, Object.keys(manifest.destinations).toSorted())
      : undefined;
    const previousFingerprint = manifest
      ? parseSyncedSkillsFingerprint(manifest.skillRootsFingerprint)
      : undefined;
    if (
      expectedManifestKey &&
      manifest &&
      previousFingerprint &&
      resolveSyncedSkillsManifestKey(
        { ...manifest, skillRootsFingerprint: previousFingerprint.roots },
        Object.keys(manifest.destinations).toSorted(),
      ) === expectedManifestKey &&
      cachedUsage &&
      cachedUsage.readOnlyTarget === Boolean(params.readOnlyTarget) &&
      cachedUsage.manifestKey === manifestKey &&
      cachedUsage.targetIdentity.dev === target.identity.dev &&
      cachedUsage.targetIdentity.ino === target.identity.ino &&
      cachedUsage.targetIdentity.realPath === target.identity.realPath &&
      (!params.readOnlyTarget ||
        (await validateSyncedSkillUsagePaths(targetSkillsDir, cachedUsage.skillUsagePaths)))
    ) {
      assertCurrent?.();
      return cachedUsage.skillUsagePaths;
    }

    const loadOptions = {
      config: params.config,
      skillFilter: params.skillFilter,
      agentId: params.agentId,
      eligibility: params.eligibility,
      managedSkillsDir: params.managedSkillsDir,
      bundledSkillsDir: params.bundledSkillsDir,
      pluginSkillsDir: params.pluginSkillsDir,
      ...(skillsSnapshot?.skillFilter ? { skillFilter: skillsSnapshot.skillFilter } : {}),
      ...(skillsSnapshot?.skillOverrides ? { skillOverrides: skillsSnapshot.skillOverrides } : {}),
    };
    phases.mark("attempt.setup.sandbox.layout.skills_sync.discovery");
    const entries = await prepareWorkspaceSkills(sourceWorkspace, {
      ...loadOptions,
      executionWorkspaceDir: skillRoots?.executionWorkspaceDir,
      executionWorkspaceFileHost,
    });
    assertCurrent?.();
    const sourceVersion = getSkillsResourceVersion(sourceWorkspace);
    const skillsVersion = getSkillsSnapshotVersion(sourceWorkspace);
    if (skillsSnapshot?.librarySelections?.length) {
      const selectedNames = new Set(skillsSnapshot.skills.map((skill) => skill.name));
      phases.mark("attempt.setup.sandbox.layout.skills_sync.library_selection");
      const selectedEntries = await prepareSkillLibrarySelection(
        skillsSnapshot.librarySelections,
        {},
        assertCurrent ?? (() => {}),
      );
      assertCurrent?.();
      entries.push(...selectedEntries.filter((entry) => selectedNames.has(entry.skill.name)));
    }

    phases.mark("attempt.setup.sandbox.layout.skills_sync.plan");
    const usedDirNames = new Set<string>();
    const plans: Array<{
      destinationPath?: string;
      entry: SkillEntry;
      identity: string;
      pin?: NonNullable<SkillSnapshot["librarySelections"]>[number];
    }> = [];
    for (const entry of entries) {
      const identity = resolveSyncedSkillIdentity(resolveSkillKey(entry), entry.skill.name);
      const pin = skillsSnapshot?.librarySelections?.find(
        (selection) => selection.name === entry.skill.name,
      );
      if (entry.skill.filePath.startsWith("node://")) {
        plans.push({ entry, identity, pin });
        continue;
      }
      let destinationPath: string;
      try {
        const base = (entry.syncDirName ?? path.basename(entry.skill.baseDir)).trim();
        if (!base || base === "." || base === "..") {
          throw new Error("invalid source directory name");
        }
        let name = base;
        for (let index = 2; usedDirNames.has(name); index += 1) {
          name = `${base}-${index}`;
        }
        usedDirNames.add(name);
        destinationPath = resolveSandboxPath({
          filePath: name,
          cwd: targetSkillsDir,
          root: targetSkillsDir,
        }).resolved;
      } catch (error) {
        const message = error instanceof Error ? error.message : JSON.stringify(error);
        skillsLogger.warn(`Failed to resolve safe destination for ${entry.skill.name}: ${message}`);
        continue;
      }
      plans.push({ destinationPath, entry, identity, pin });
    }

    const hasNonAsciiDestination = plans.some(
      (plan) =>
        plan.destinationPath !== undefined &&
        !/^[\x20-\x7e]+$/u.test(path.basename(plan.destinationPath)),
    );
    const foldedDestinationCounts = new Map<string, number>();
    for (const plan of plans) {
      if (!plan.destinationPath) {
        continue;
      }
      const folded = path.basename(plan.destinationPath).toLowerCase();
      foldedDestinationCounts.set(folded, (foldedDestinationCounts.get(folded) ?? 0) + 1);
    }

    assertCurrent?.();
    phases.mark("attempt.setup.sandbox.layout.skills_sync.manifest_remove");
    await filesystem({ operation: "remove-manifest", target });
    assertCurrent?.();
    const previousManifest =
      cachedUsage &&
      cachedUsage.readOnlyTarget === Boolean(params.readOnlyTarget) &&
      cachedUsage.manifestKey === manifestKey
        ? cachedUsage.manifest
        : undefined;
    syncedSkillsUsageCache.delete(targetSkillsDir);
    phases.mark("attempt.setup.sandbox.layout.skills_sync.target_scan");
    const children = new Set(await fsp.readdir(targetSkillsDir));
    assertCurrent?.();
    const sourceFingerprints = new Map<string, string>();
    const trees: Record<string, SyncedSkillTreeFingerprint> = {};
    const preservedDestinations = new Set<string>(
      params.readOnlyTarget || !previousManifest
        ? []
        : plans.flatMap((plan) => {
            const destination = plan.destinationPath ? path.basename(plan.destinationPath) : null;
            return destination &&
              children.has(destination) &&
              previousManifest.skillRootsFingerprint === skillRootsFingerprint &&
              previousManifest.destinations[plan.identity] === destination &&
              previousManifest.skillsVersion === skillsVersion &&
              previousManifest.sourceVersion === sourceVersion
              ? [destination]
              : [];
          }),
    );
    if (params.readOnlyTarget) {
      phases.mark("attempt.setup.sandbox.layout.skills_sync.inventory");
      for (const plan of plans) {
        if (!plan.destinationPath) {
          continue;
        }
        const source = plan.entry.syncSourceDir ?? plan.entry.skill.baseDir;
        const sourceFingerprint = plan.pin
          ? sha256Hex(JSON.stringify(plan.pin))
          : await fingerprintSkillTree(source, true);
        assertCurrent?.();
        if (!sourceFingerprint) {
          continue;
        }
        sourceFingerprints.set(plan.identity, sourceFingerprint);
        const destination = path.basename(plan.destinationPath);
        const previousTree = previousFingerprint?.trees[plan.identity];
        if (
          children.has(destination) &&
          !hasNonAsciiDestination &&
          foldedDestinationCounts.get(destination.toLowerCase()) === 1 &&
          previousFingerprint?.roots === skillRootsFingerprint &&
          manifest?.destinations[plan.identity] === destination &&
          previousTree?.source === sourceFingerprint &&
          previousTree.destination === (await fingerprintSkillTree(plan.destinationPath)) &&
          (plan.pin || sourceFingerprint === (await fingerprintSkillTree(source, true))) &&
          (await validateSyncedSkillPath(
            plan.destinationPath,
            path.join(
              plan.destinationPath,
              path.relative(plan.entry.skill.baseDir, plan.entry.skill.filePath),
            ),
          ))
        ) {
          preservedDestinations.add(destination);
          trees[plan.identity] = previousTree;
        }
        assertCurrent?.();
      }
    }
    const incrementalDestinations = new Set(
      plans.flatMap((plan) => {
        const destination = plan.destinationPath ? path.basename(plan.destinationPath) : null;
        return destination && children.has(destination) && !plan.pin ? [destination] : [];
      }),
    );
    phases.mark("attempt.setup.sandbox.layout.skills_sync.remove_stale");
    for (const child of children) {
      if (
        child !== ".gitignore" &&
        !preservedDestinations.has(child) &&
        !incrementalDestinations.has(child)
      ) {
        await filesystem({ operation: "remove", target, relativePath: child });
      }
    }

    let copyFailed = false;
    const recoverOrdinaryCopyFailure = async (
      destinationPath: string,
      skillName: string,
      message: string,
      cleanPartialDestination = false,
    ) => {
      const destinationBase = path.basename(destinationPath);
      if (incrementalDestinations.has(destinationBase)) {
        await filesystem({
          operation: "remove",
          target,
          relativePath: destinationBase,
        });
      } else if (cleanPartialDestination) {
        try {
          await filesystem({
            operation: "remove",
            target,
            relativePath: destinationBase,
          });
        } catch (removeError) {
          assertCurrent?.();
          if (!hasErrnoCode(removeError, "ENOENT")) {
            throw removeError;
          }
        }
      }
      copyFailed = true;
      skillsLogger.warn(`Failed to copy ${skillName} to sandbox: ${message}`);
    };
    const batchCopies: Array<{
      planIndex: number;
      entry: SkillEntry;
      source: string;
      destination: string;
      reconcile: boolean;
    }> = [];
    if (!hasNonAsciiDestination) {
      for (const [planIndex, plan] of plans.entries()) {
        const { destinationPath, entry, pin } = plan;
        if (
          !destinationPath ||
          preservedDestinations.has(path.basename(destinationPath)) ||
          (foldedDestinationCounts.get(path.basename(destinationPath).toLowerCase()) ?? 0) > 1 ||
          pin ||
          entry.skill.source === "openclaw-library"
        ) {
          continue;
        }
        batchCopies.push({
          planIndex,
          entry,
          source: entry.syncSourceDir ?? entry.skill.baseDir,
          destination: destinationPath,
          reconcile: incrementalDestinations.has(path.basename(destinationPath)),
        });
      }
    }

    const batchedPlanIndices = new Set<number>();
    const batchFallbackPlanIndices = new Set<number>();
    const failedPlanIndices = new Set<number>();
    if (batchCopies.length > 1) {
      for (let offset = 0; offset < batchCopies.length; offset += SKILLS_SYNC_BATCH_SIZE) {
        const wave = batchCopies.slice(offset, offset + SKILLS_SYNC_BATCH_SIZE);
        phases.mark("attempt.setup.sandbox.layout.skills_sync.copy_tree");
        let batchResult: Awaited<ReturnType<typeof filesystem>>;
        let batchThrew = false;
        try {
          batchResult = await filesystem({
            operation: "copy-batch",
            target,
            entries: wave.map(({ source, destination, reconcile }) => ({
              source,
              destination,
              reconcile,
            })),
          });
          assertCurrent?.();
        } catch (error) {
          assertCurrent?.();
          if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
            throw error;
          }
          batchThrew = true;
        }
        if (batchThrew) {
          for (const item of wave) {
            batchFallbackPlanIndices.add(item.planIndex);
          }
          continue;
        }
        for (const item of wave) {
          batchedPlanIndices.add(item.planIndex);
        }
        if (batchResult && "failed" in batchResult && batchResult.failed.length > 0) {
          for (const failure of batchResult.failed) {
            const item = wave[failure.index];
            if (!item) {
              continue;
            }
            failedPlanIndices.add(item.planIndex);
            await recoverOrdinaryCopyFailure(
              item.destination,
              item.entry.skill.name,
              failure.message,
            );
          }
        }
      }
    }

    const survivingPlans: Array<{ destinationPath: string; entry: SkillEntry }> = [];
    for (const [planIndex, plan] of plans.entries()) {
      const { destinationPath, entry, pin } = plan;
      if (!destinationPath) {
        continue;
      }
      if (batchedPlanIndices.has(planIndex)) {
        if (!failedPlanIndices.has(planIndex)) {
          survivingPlans.push({ destinationPath, entry });
        }
        continue;
      }
      if (!preservedDestinations.has(path.basename(destinationPath))) {
        try {
          if (pin) {
            phases.mark("attempt.setup.sandbox.layout.skills_sync.library_read");
            const libraryFiles = await readSelectedSkillLibraryFiles(pin);
            assertCurrent?.();
            await filesystem({
              operation: "library",
              target,
              destination: destinationPath,
              files: libraryFiles,
            });
          } else {
            const syncSourceDir = entry.syncSourceDir ?? entry.skill.baseDir;
            phases.mark("attempt.setup.sandbox.layout.skills_sync.copy_tree");
            await filesystem({
              operation: "copy",
              target,
              source: syncSourceDir,
              destination: destinationPath,
              reconcile:
                incrementalDestinations.has(path.basename(destinationPath)) ||
                batchFallbackPlanIndices.has(planIndex),
            });
          }
        } catch (error) {
          assertCurrent?.();
          if (entry.skill.source === "openclaw-library") {
            throw error;
          }
          const message = error instanceof Error ? error.message : JSON.stringify(error);
          await recoverOrdinaryCopyFailure(
            destinationPath,
            entry.skill.name,
            message,
            batchFallbackPlanIndices.has(planIndex),
          );
          continue;
        }
      }
      assertCurrent?.();
      survivingPlans.push({ destinationPath, entry });
    }
    const resolvedSkillFiles = await Promise.all(
      survivingPlans.map(({ entry }) =>
        fsp.realpath(entry.skill.filePath).catch(() => entry.skill.filePath),
      ),
    );
    assertCurrent?.();
    const skillUsagePaths: SkillUsagePath[] = survivingPlans.map(
      ({ destinationPath, entry }, index) => ({
        readPath: path.join(
          destinationPath,
          path.relative(entry.skill.baseDir, entry.skill.filePath),
        ),
        sourceFilePath: entry.skill.filePath,
        skillFile: resolvedSkillFiles[index] ?? entry.skill.filePath,
        skillName: entry.skill.name,
        skillSource: resolveSkillTelemetrySource(entry.skill),
        workflow: entry.skill.workflow,
      }),
    );
    if (!copyFailed) {
      if (params.readOnlyTarget) {
        for (const plan of plans) {
          if (trees[plan.identity]) {
            continue;
          }
          const before = sourceFingerprints.get(plan.identity);
          if (
            !plan.destinationPath ||
            !before ||
            (!plan.pin &&
              before !==
                (await fingerprintSkillTree(
                  plan.entry.syncSourceDir ?? plan.entry.skill.baseDir,
                  true,
                )))
          ) {
            continue;
          }
          const destination = await fingerprintSkillTree(plan.destinationPath);
          if (destination) {
            trees[plan.identity] = { source: before, destination };
          }
          assertCurrent?.();
        }
      }
      const nextManifest: SyncedSkillsManifest = {
        destinations: Object.fromEntries(
          plans.map((plan) => [
            plan.identity,
            plan.destinationPath ? path.basename(plan.destinationPath) : null,
          ]),
        ),
        skillRootsFingerprint: params.readOnlyTarget
          ? JSON.stringify([skillRootsFingerprint, trees])
          : skillRootsFingerprint,
        skillsVersion,
        sourceVersion,
      };
      assertCurrent?.();
      phases.mark("attempt.setup.sandbox.layout.skills_sync.manifest_write");
      await filesystem({ operation: "manifest", target, manifest: nextManifest });
      assertCurrent?.();
      const canCacheUsage = params.readOnlyTarget
        ? plans.every((plan) => !plan.destinationPath || trees[plan.identity]) &&
          skillsVersion === getSkillsSnapshotVersion(sourceWorkspace) &&
          sourceVersion === getSkillsResourceVersion(sourceWorkspace)
        : true;
      if (canCacheUsage) {
        syncedSkillsUsageCache.set(targetSkillsDir, {
          manifest: nextManifest,
          manifestKey: resolveSyncedSkillsManifestKey(
            nextManifest,
            plans.map((plan) => plan.identity).toSorted(),
          ),
          skillUsagePaths,
          targetIdentity: target.identity,
          readOnlyTarget: Boolean(params.readOnlyTarget),
        });
        pruneMapToMaxSize(syncedSkillsUsageCache, 100);
      }
    }
    return skillUsagePaths;
  });
  assertCurrent?.();
  return synced;
}
