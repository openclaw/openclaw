import fsp from "node:fs/promises";
import path from "node:path";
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
import { isStandaloneSkill } from "../runtime/resource-root.js";
import {
  matchesSkillSnapshotSource,
  resolveSkillSnapshotExecutionFileHost,
  resolveSkillSourceBinding,
} from "../runtime/skill-snapshot-provenance.js";
import { fingerprintSkillSnapshotConfig } from "../runtime/snapshot-config-fingerprint.js";
import { resolveSkillKey } from "../skill-key.js";
import type {
  SkillEligibilityContext,
  SkillEntry,
  SkillSnapshot,
  SkillUsagePath,
} from "../types.js";
import type { Skill } from "./skill-contract.js";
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
  }
>();

function resolveSyncedSkillIdentity(
  skillKey: string,
  skill: Parameters<typeof resolveSkillSourceBinding>[0],
): string {
  return JSON.stringify([skillKey, skill.name, sha256Hex(resolveSkillSourceBinding(skill))]);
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
    const sourceContext = [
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
    ];
    const skillRootsFingerprint = sha256Hex(JSON.stringify(sourceContext));
    const retainedSkills = [
      ...(skillsSnapshot?.resolvedSkills ?? []),
      ...(skillsSnapshot?.discoverySkills ?? []),
    ];
    const retainedCatalog = skillsSnapshot?.skills.map((saved) => {
      if (saved.source) {
        return saved;
      }
      const concrete = retainedSkills.filter((skill) => skill.name === saved.name);
      if (concrete.length === 0) {
        return saved;
      }
      const sources = new Map(
        concrete
          .filter((skill) => matchesSkillSnapshotSource(saved, skill) !== false)
          .map((skill) => [resolveSkillSourceBinding(skill), skill]),
      );
      const source = sources.values().next().value;
      if (sources.size !== 1 || !source) {
        return undefined;
      }
      return {
        ...saved,
        source: {
          filePath: source.filePath,
          fileHost: source.fileHost,
          resourceScope: source.resourceScope,
        },
      };
    });
    const matchesSnapshotSkill = retainedCatalog
      ? (skill: Skill) =>
          retainedCatalog.some(
            (saved) => saved !== undefined && (matchesSkillSnapshotSource(saved, skill) ?? true),
          )
      : undefined;
    const failedFileAdmission = retainedSkills.some(
      (skill) =>
        isStandaloneSkill(skill) &&
        matchesSnapshotSkill?.(skill) &&
        skill.resourceRootIdentity &&
        "error" in skill.resourceRootIdentity,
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
    const cachedUsage = syncedSkillsUsageCache.get(targetSkillsDir);
    const manifestKey = manifest
      ? resolveSyncedSkillsManifestKey(manifest, Object.keys(manifest.destinations).toSorted())
      : undefined;
    const retainedIdentities = retainedCatalog?.flatMap((saved) => {
      if (!saved) {
        return [];
      }
      if (saved.source) {
        return [
          resolveSyncedSkillIdentity(saved.skillKey ?? saved.name, {
            ...saved.source,
            name: saved.name,
          }),
        ];
      }
      if (!cachedUsage || cachedUsage.manifestKey !== manifestKey) {
        return [];
      }
      const previous = cachedUsage.skillUsagePaths.flatMap((usage) => {
        if (!usage.sourceFilePath) {
          return [];
        }
        const cachedSource = {
          name: usage.skillName,
          filePath: usage.sourceFilePath,
          fileHost: usage.fileHost,
          resourceScope: usage.resourceScope,
        };
        return (matchesSkillSnapshotSource(saved, cachedSource) ?? true)
          ? [resolveSyncedSkillIdentity(saved.skillKey ?? saved.name, cachedSource)]
          : [];
      });
      return previous.length === 1 ? previous : [];
    });
    const expectedManifestKey =
      skillsSnapshot?.version === getSkillsSnapshotVersion(sourceWorkspace) &&
      retainedIdentities?.length === skillsSnapshot.skills.length &&
      !failedFileAdmission
        ? resolveSyncedSkillsManifestKey(
            {
              skillRootsFingerprint,
              skillsVersion: skillsSnapshot.version,
              sourceVersion: getSkillsResourceVersion(sourceWorkspace),
            },
            retainedIdentities.toSorted(),
          )
        : undefined;
    if (
      expectedManifestKey &&
      manifestKey === expectedManifestKey &&
      cachedUsage?.manifestKey === manifestKey
    ) {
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
      matchesSnapshotSkill,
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
    for (const loaded of entries) {
      const retained = isStandaloneSkill(loaded.skill)
        ? retainedSkills.filter(
            (skill) =>
              skill.resourceRootIdentity !== undefined &&
              matchesSkillSnapshotSource({ name: skill.name, source: skill }, loaded.skill),
          )
        : [];
      const admitted =
        retained.find(
          (skill) => skill.resourceRootIdentity && "error" in skill.resourceRootIdentity,
        ) ?? retained[0];
      const entry = admitted
        ? {
            ...loaded,
            skill: { ...loaded.skill, resourceRootIdentity: admitted.resourceRootIdentity },
          }
        : loaded;
      const identity = resolveSyncedSkillIdentity(resolveSkillKey(entry), entry.skill);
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

    assertCurrent?.();
    phases.mark("attempt.setup.sandbox.layout.skills_sync.manifest_remove");
    await filesystem({ operation: "remove-manifest", target });
    assertCurrent?.();
    const previousManifest =
      cachedUsage && cachedUsage.manifestKey === manifestKey
        ? cachedUsage.manifest
        : params.readOnlyTarget
          ? manifest
          : undefined;
    syncedSkillsUsageCache.delete(targetSkillsDir);
    const preservedDestinations = new Set(
      plans.flatMap((plan) => {
        const destination = plan.destinationPath ? path.basename(plan.destinationPath) : null;
        return destination &&
          !isStandaloneSkill(plan.entry.skill) &&
          previousManifest?.skillRootsFingerprint === skillRootsFingerprint &&
          previousManifest.destinations[plan.identity] === destination &&
          previousManifest.skillsVersion === skillsVersion &&
          previousManifest.sourceVersion === sourceVersion
          ? [destination]
          : [];
      }),
    );
    phases.mark("attempt.setup.sandbox.layout.skills_sync.target_scan");
    const children = new Set(await fsp.readdir(targetSkillsDir));
    assertCurrent?.();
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
          isStandaloneSkill(entry.skill) ||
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
          } else if (isStandaloneSkill(entry.skill)) {
            phases.mark("attempt.setup.sandbox.layout.skills_sync.instruction_read");
            const { readSkillResourceFiles } = await import("../runtime/resources.js");
            const files = await readSkillResourceFiles(entry.skill, { allowMissingRoot: false });
            const instructions = files?.length === 1 ? files[0] : undefined;
            if (!instructions) {
              throw new Error("Skill instructions are unavailable.");
            }
            assertCurrent?.();
            if (incrementalDestinations.has(path.basename(destinationPath))) {
              await filesystem({
                operation: "remove",
                target,
                relativePath: path.basename(destinationPath),
              });
            }
            await filesystem({
              operation: "library",
              target,
              destination: destinationPath,
              files: [{ ...instructions, path: "SKILL.md" }],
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
            batchFallbackPlanIndices.has(planIndex) || isStandaloneSkill(entry.skill),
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
          isStandaloneSkill(entry.skill)
            ? "SKILL.md"
            : path.relative(entry.skill.baseDir, entry.skill.filePath),
        ),
        sourceFilePath: entry.skill.filePath,
        fileHost: entry.skill.fileHost,
        resourceScope: entry.skill.resourceScope,
        skillFile: resolvedSkillFiles[index] ?? entry.skill.filePath,
        skillName: entry.skill.name,
        skillSource: resolveSkillTelemetrySource(entry.skill),
      }),
    );
    if (!copyFailed) {
      const nextManifest: SyncedSkillsManifest = {
        destinations: Object.fromEntries(
          plans.map((plan) => [
            plan.identity,
            plan.destinationPath ? path.basename(plan.destinationPath) : null,
          ]),
        ),
        skillRootsFingerprint,
        skillsVersion,
        sourceVersion,
      };
      assertCurrent?.();
      phases.mark("attempt.setup.sandbox.layout.skills_sync.manifest_write");
      await filesystem({ operation: "manifest", target, manifest: nextManifest });
      assertCurrent?.();
      syncedSkillsUsageCache.set(targetSkillsDir, {
        manifest: nextManifest,
        manifestKey: resolveSyncedSkillsManifestKey(
          nextManifest,
          plans.map((plan) => plan.identity).toSorted(),
        ),
        skillUsagePaths,
      });
      pruneMapToMaxSize(syncedSkillsUsageCache, 100);
    }
    return skillUsagePaths;
  });
  assertCurrent?.();
  return synced;
}
