import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { DirectoryIdentity } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSandboxPath } from "../../agents/sandbox-paths.js";
import { admitSandboxSkillRuntime } from "../../agents/sandbox/skill-runtime.js";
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
import {
  SANDBOX_NODE_DIRECTORY,
  type SandboxSkillRuntimeInvocation,
} from "../../shared/sandbox-node-runtime.js";
import { resolveUserPath } from "../../utils.js";
import { isSessionSkillEnabled } from "../discovery/agent-filter.js";
import { prepareSkillBundle } from "../library/bundle.js";
import {
  prepareSkillLibrarySelection,
  readSelectedSkillLibraryFiles,
} from "../library/selection.js";
import {
  bumpSkillsSnapshotVersion,
  getSkillsSnapshotVersion,
  getSkillsResourceVersion,
} from "../runtime/refresh-state.js";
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
import { resolveBundledSkillsDir } from "./bundled-dir.js";
import {
  prepareBundledSandboxSkillSources,
  type BundledSandboxSkillSource,
} from "./bundled-sandbox-runtime.js";
import { resolveBundledAllowlist, resolveSkillConfig } from "./config.js";
import { shouldSyncSkillPath } from "./skill-paths.js";
import { resolveSkillTelemetrySource } from "./source.js";
import {
  prepareWorkspaceSkills,
  prepareWorkspaceSkillEntries,
  filterPreparedWorkspaceSkills,
} from "./workspace-skill-loader.js";
import {
  parseSyncedSkillRuntime,
  projectSandboxSkillFiles,
  readSyncedSkillGeneration,
  type SyncedSkillGeneration,
  type SyncedSkillRuntime,
} from "./workspace-skill-runtime-generation.js";
import { resolveCustodianSkillAgentId } from "./workspace-skill-sources.js";
import { SKILLS_SYNC_BATCH_SIZE } from "./workspace-skill-sync-files.js";

const skillsLogger = createSubsystemLogger("skills");
const skillsSyncQueue = new KeyedAsyncQueue();

type SyncedSkillsManifest = {
  runtime?: SyncedSkillRuntime;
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
    runtimeAdmission: boolean;
    targetIdentity: DirectoryIdentity;
    readOnlyTarget: boolean;
  }
>();

function resolveSyncedSkillIdentity(skillKey: string, skillName: string): string {
  return JSON.stringify([skillKey, skillName]);
}

function readSyncedSkillKey(selection: {
  identity: string;
  skillName: string;
}): string | undefined {
  try {
    const identity: unknown = JSON.parse(selection.identity);
    return Array.isArray(identity) &&
      identity.length === 2 &&
      typeof identity[0] === "string" &&
      identity[1] === selection.skillName
      ? identity[0]
      : undefined;
  } catch {
    return undefined;
  }
}

export async function retireWorkspaceSkillGenerations(params: {
  targetWorkspaceDir: string;
  stateOwnerPath?: SandboxStateOwnerPath;
  assertCurrent: () => void;
  retire: (run: (assertCurrent: () => void) => Promise<void>) => Promise<void>;
}): Promise<void> {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.skills_retirement");
  const phase = (name: string) => phases.mark(name);
  const directory = path.join(resolveUserPath(params.targetWorkspaceDir), "skills");
  await skillsSyncQueue.enqueue(
    `syncSkills:${resolveUserPath(params.targetWorkspaceDir)}`,
    async () => {
      params.assertCurrent();
      const prepared = await syncSkillsFilesystem(
        { operation: "prepare", directory },
        params.assertCurrent,
        phase,
        params.stateOwnerPath,
      );
      params.assertCurrent();
      if (!prepared || !("target" in prepared)) {
        throw new Error("Sandbox generation retirement has no current directory.");
      }
      await params.retire(async (assertCurrent) => {
        assertCurrent();
        await syncSkillsFilesystem(
          { operation: "retire-generations", target: prepared.target },
          assertCurrent,
          phase,
          params.stateOwnerPath,
        );
        assertCurrent();
        syncedSkillsUsageCache.delete(directory);
      });
    },
  );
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
    runtime: parseSyncedSkillRuntime(value.runtime),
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
  sandboxRuntime?: Omit<
    Parameters<typeof admitSandboxSkillRuntime>[0],
    "stage" | "rootIdentity"
  > & {
    contextKey: string;
    onPending: (reason: string, skillName: string) => void;
    onSelection: () => void;
  };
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
    let manifest = parseSyncedSkillsManifest(prepared.manifest);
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
    let cachedUsage = syncedSkillsUsageCache.get(targetSkillsDir);
    const manifestKey = manifest
      ? resolveSyncedSkillsManifestKey(manifest, Object.keys(manifest.destinations).toSorted())
      : undefined;
    const previousFingerprint = manifest
      ? parseSyncedSkillsFingerprint(manifest.skillRootsFingerprint)
      : undefined;
    if (
      expectedManifestKey &&
      manifest &&
      // Ordinary discovery cannot establish guest readiness. Recheck every
      // generation and repeat discovery on the first admission-enabled sync.
      !manifest.runtime &&
      previousFingerprint &&
      resolveSyncedSkillsManifestKey(
        { ...manifest, skillRootsFingerprint: previousFingerprint.roots },
        Object.keys(manifest.destinations).toSorted(),
      ) === expectedManifestKey &&
      cachedUsage &&
      cachedUsage.runtimeAdmission === Boolean(params.sandboxRuntime) &&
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
    const discoveryOptions = {
      ...loadOptions,
      executionWorkspaceDir: skillRoots?.executionWorkspaceDir,
      executionWorkspaceFileHost,
    };
    // Turn-local filters control advertisement, not another live context's files.
    // Only explicit global policy revokes these previously committed bundled slots.
    const allowlist = resolveBundledAllowlist(params.config);
    const globallyAllowed = (selection: { identity: string; skillName: string }) => {
      const skillKey = readSyncedSkillKey(selection);
      return (
        skillKey !== undefined &&
        resolveSkillConfig(params.config, skillKey)?.enabled !== false &&
        (!allowlist || allowlist.has(skillKey) || allowlist.has(selection.skillName))
      );
    };
    const generations = params.sandboxRuntime
      ? (manifest?.runtime?.generations ?? []).filter(globallyAllowed)
      : [];
    const legacyRetirements = params.sandboxRuntime
      ? (manifest?.runtime?.legacyRetirements ?? []).filter(globallyAllowed)
      : [];
    const runtimeState = (committed: SyncedSkillGeneration[]): SyncedSkillRuntime | undefined =>
      committed.length || legacyRetirements.length
        ? {
            generations: committed,
            ...(legacyRetirements.length ? { legacyRetirements } : {}),
          }
        : undefined;
    if (params.sandboxRuntime && manifest?.runtime) {
      params.sandboxRuntime.onSelection();
      const retainedDestinations = new Set(
        [...generations, ...legacyRetirements].map((selection) => selection.destination),
      );
      const revokedDestinations = new Set(
        [...manifest.runtime.generations, ...(manifest.runtime.legacyRetirements ?? [])]
          .filter((generation) => !retainedDestinations.has(generation.destination))
          .map((generation) => generation.destination),
      );
      if (revokedDestinations.size) {
        // Global revocation precedes fallible sibling discovery. A surviving
        // authorized generation sharing the same destination still owns its bytes.
        for (const relativePath of revokedDestinations) {
          await filesystem({ operation: "remove", target, relativePath });
        }
        manifest = {
          ...manifest,
          runtime: runtimeState(generations),
          destinations: Object.fromEntries(
            Object.entries(manifest.destinations).filter(
              ([, destination]) =>
                typeof destination !== "string" || !revokedDestinations.has(destination),
            ),
          ),
        };
        await filesystem({ operation: "manifest", target, manifest, durable: true });
        syncedSkillsUsageCache.delete(targetSkillsDir);
        cachedUsage = undefined;
        bumpSkillsSnapshotVersion({ workspaceDir: targetDir, reason: "manual" });
      }
    }
    const discovery = params.sandboxRuntime
      ? await prepareWorkspaceSkillEntries(sourceWorkspace, discoveryOptions, assertCurrent)
      : undefined;
    const promptSelection = discovery
      ? await filterPreparedWorkspaceSkills(
          sourceWorkspace,
          discovery,
          discoveryOptions,
          assertCurrent,
          "prompt",
        )
      : undefined;
    const entries =
      promptSelection?.entries ??
      (await prepareWorkspaceSkills(sourceWorkspace, discoveryOptions, assertCurrent));
    const libraryEntries: SkillEntry[] = [];
    if (skillsSnapshot?.librarySelections?.length) {
      const selectedNames = new Set(skillsSnapshot.skills.map((skill) => skill.name));
      phases.mark("attempt.setup.sandbox.layout.skills_sync.library_selection");
      const selectedEntries = await prepareSkillLibrarySelection(
        skillsSnapshot.librarySelections,
        {},
        assertCurrent ?? (() => {}),
      );
      assertCurrent?.();
      libraryEntries.push(
        ...selectedEntries.filter((entry) => selectedNames.has(entry.skill.name)),
      );
    }

    // Reserve prior legacy slots before any ordinary copy is allocated, including
    // selected helpers whose preflight cannot admit a runtime yet. Classification
    // preserves bytes; it never selects an omitted helper or admits its runtime.
    const knownRuntimeDestinations = new Set(
      [...generations, ...legacyRetirements].map((selection) => selection.destination),
    );
    const legacyEntries = (discovery?.entries ?? []).filter((entry) => {
      const identity = resolveSyncedSkillIdentity(resolveSkillKey(entry), entry.skill.name);
      const destination = manifest?.destinations[identity];
      return (
        entry.metadata?.sandboxRuntime === "node" &&
        globallyAllowed({ identity, skillName: entry.skill.name }) &&
        typeof destination === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(destination) &&
        !knownRuntimeDestinations.has(destination)
      );
    });
    const omittedLegacyEntries = legacyEntries.filter((entry) => !entries.includes(entry));
    const preparedSources = discovery
      ? await prepareBundledSandboxSkillSources([...entries, ...omittedLegacyEntries], {
          directory: targetSkillsDir,
          bundledRoot: params.bundledSkillsDir ?? resolveBundledSkillsDir(),
          custodianAllowed: Boolean(resolveCustodianSkillAgentId(params.config, params.agentId)),
          claimedNames: [...discovery.entries, ...libraryEntries].map((entry) => entry.skill.name),
          generations: generations.filter(
            (generation) => generation.contextKey === params.sandboxRuntime!.contextKey,
          ),
          onUnavailable: (generation) => {
            const key = readSyncedSkillKey(generation);
            if (
              key !== undefined &&
              isSessionSkillEnabled(
                generation.skillName,
                promptSelection?.skillFilter,
                loadOptions.skillOverrides,
                key,
              )
            ) {
              params.sandboxRuntime?.onPending(
                "Packaged and retained skill files are unavailable. Repair this OpenClaw installation and recreate the sandbox before using this skill.",
                generation.skillName,
              );
            }
          },
        })
      : new Map<SkillEntry, BundledSandboxSkillSource>();
    const recovered = [...preparedSources.keys()].filter(
      (entry) => !entries.includes(entry) && !omittedLegacyEntries.includes(entry),
    );
    if (discovery && recovered.length) {
      entries.push(
        ...(
          await filterPreparedWorkspaceSkills(
            sourceWorkspace,
            { ...discovery, entries: recovered },
            discoveryOptions,
            assertCurrent,
            "prompt",
          )
        ).entries,
      );
    }
    const runtimeSources = new Map(
      [...preparedSources].filter(([entry]) => entries.includes(entry)),
    );
    const preservedLegacyDestinations = new Map<string, string>();
    for (const entry of legacyEntries) {
      const identity = resolveSyncedSkillIdentity(resolveSkillKey(entry), entry.skill.name);
      const destination = manifest?.destinations[identity];
      if (preparedSources.has(entry) && typeof destination === "string") {
        preservedLegacyDestinations.set(identity, destination);
      }
    }
    assertCurrent?.();
    const sourceVersion = getSkillsResourceVersion(sourceWorkspace);
    const skillsVersion = getSkillsSnapshotVersion(sourceWorkspace);
    entries.push(...libraryEntries);

    phases.mark("attempt.setup.sandbox.layout.skills_sync.plan");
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
        destinationPath = resolveSandboxPath({
          filePath: base,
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

    const preservedRuntime = new Set([
      ...knownRuntimeDestinations,
      ...preservedLegacyDestinations.values(),
    ]);
    const committedGenerations = [...generations];
    const selectedRuntime = new Map<string, SyncedSkillGeneration>();
    const retainedUsage = new Map<string, SkillUsagePath>();
    const pendingRuntimePlans = new Set<string>();
    const runtimePending = new Map<string, string>();
    const runtimeFiles = new Map<
      string,
      NonNullable<Extract<BundledSandboxSkillSource, { kind: "ready" }>>["files"]
    >();
    if (runtimeSources.size && !manifest?.runtime) {
      params.sandboxRuntime?.onSelection();
    }
    if (params.sandboxRuntime && runtimeSources.size > 0) {
      const sandboxRuntime = params.sandboxRuntime;
      const packagedSource = [...runtimeSources.values()].find((source) => source.kind === "ready");
      const admit = (requiredRuntime?: SandboxSkillRuntimeInvocation) =>
        admitSandboxSkillRuntime({
          ...sandboxRuntime,
          rootIdentity: sha256Hex(
            JSON.stringify([
              target.directory,
              target.identity.realPath,
              target.identity.dev.toString(),
              target.identity.ino.toString(),
            ]),
          ),
          requiredRuntime,
          verifyExisting: async (arch, cachedStamp) => {
            const verified = await filesystem({
              operation: "verify-node",
              target,
              arch,
              cachedStamp,
            });
            if (!verified || !("executable" in verified)) {
              throw new Error("Sandbox runtime verification returned no executable.");
            }
            return verified;
          },
          stage:
            packagedSource && !requiredRuntime
              ? async (arch) => {
                  const staged = await filesystem({
                    operation: "stage-node",
                    target,
                    packageRoot: packagedSource.packageRoot,
                    arch,
                  });
                  if (!staged || !("executable" in staged)) {
                    throw new Error("Sandbox runtime staging returned no executable.");
                  }
                  return staged;
                }
              : undefined,
        }).catch((error: unknown) => {
          assertCurrent?.();
          params.sandboxRuntime?.signal?.throwIfAborted();
          if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
            throw error;
          }
          skillsLogger.warn("Sandbox skill runtime admission failed", { error });
          return {
            kind: "pending" as const,
            reason:
              "Sandbox skill runtime admission failed. Resume the sandbox after repairing its runtime or preserving its data and recreating it.",
          };
        });
      // Unverified declarations cannot materialize a fresh runtime. A retained
      // generation instead qualifies the exact invocation recorded with its bytes.
      const admission = packagedSource ? await admit() : undefined;
      assertCurrent?.();
      for (const plan of plans) {
        const source = runtimeSources.get(plan.entry);
        if (!source || !plan.destinationPath) {
          continue;
        }
        if (!admission || admission.kind === "pending" || source.kind === "pending") {
          pendingRuntimePlans.add(plan.identity);
          // A still-discovered selected slot may retain its verified prior update.
          // Cold recovery instead carries the exact producer-matched generation.
          const previous = source.retentionUnavailable
            ? undefined
            : (source.retained ??
              generations.findLast(
                (generation) =>
                  generation.identity === plan.identity &&
                  generation.origin === source.relativePath &&
                  generation.contextKey === params.sandboxRuntime!.contextKey,
              ));
          const usage =
            previous &&
            (await readSyncedSkillGeneration(targetSkillsDir, previous, plan.entry.skill.filePath));
          const retainedAdmission =
            previous && usage && params.sandboxRuntime.backend
              ? await admit(previous.runtime)
              : undefined;
          assertCurrent?.();
          if (
            previous &&
            usage &&
            (previous.runtime.kind !== "bundled" || params.sandboxRuntime.usesDefaultImage) &&
            (!params.sandboxRuntime.backend ||
              (retainedAdmission && retainedAdmission.kind !== "pending"))
          ) {
            plan.destinationPath = path.join(targetSkillsDir, previous.destination);
            retainedUsage.set(plan.identity, usage);
            selectedRuntime.set(plan.identity, previous);
          } else {
            // A pending first use has no destination. Do not checkpoint its source
            // basename as an owned copy that could belong to an ordinary sibling.
            plan.destinationPath = undefined;
            const previousDestination = manifest?.destinations[plan.identity];
            if (
              typeof previousDestination === "string" &&
              /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(previousDestination)
            ) {
              preservedRuntime.add(previousDestination);
              plan.destinationPath = path.join(targetSkillsDir, previousDestination);
            }
            runtimePending.set(
              plan.entry.skill.name,
              source.kind === "pending"
                ? source.reason
                : admission?.kind === "pending"
                  ? admission.reason
                  : "Sandbox skill runtime is unavailable.",
            );
          }
          continue;
        }
        const runtime: SandboxSkillRuntimeInvocation = {
          kind: admission.kind,
          executable: admission.executable,
          family: admission.kind === "bundled" ? "node" : admission.family,
        };
        const files = projectSandboxSkillFiles(source.files, runtime);
        const revision = prepareSkillBundle(files).revision;
        runtimeFiles.set(plan.identity, files);
        // A live legacy user can defer retirement while this exact replacement
        // is already published. Keep its verified destination instead of copying
        // it again under the ordinary allocator's reserved-name suffix.
        const published = generations.findLast(
          (generation) =>
            generation.contextKey === params.sandboxRuntime!.contextKey &&
            generation.identity === plan.identity &&
            generation.origin === source.relativePath &&
            generation.sourceRevision === source.revision &&
            generation.revision === revision &&
            generation.runtime.kind === runtime.kind &&
            generation.runtime.family === runtime.family &&
            generation.runtime.executable === runtime.executable,
        );
        const destination =
          published?.destination ?? `${path.basename(plan.destinationPath)}-${revision}`;
        for (const retirement of legacyRetirements) {
          if (
            retirement.identity === plan.identity &&
            retirement.contextKey === params.sandboxRuntime.contextKey
          ) {
            retirement.replacement = destination;
          }
        }
        const previousDestination = manifest?.destinations[plan.identity];
        if (
          typeof previousDestination === "string" &&
          /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(previousDestination) &&
          previousDestination !== destination &&
          !generations.some((generation) => generation.destination === previousDestination) &&
          !legacyRetirements.some((retirement) => retirement.destination === previousDestination)
        ) {
          // Keep the original ordinary path until replacement publication and the
          // existing sole-use retirement owner both succeed. It is not selectable.
          legacyRetirements.push({
            contextKey: params.sandboxRuntime.contextKey,
            identity: plan.identity,
            destination: previousDestination,
            replacement: destination,
            skillName: plan.entry.skill.name,
          });
          preservedRuntime.add(previousDestination);
        }
        plan.destinationPath = path.join(targetSkillsDir, destination);
        preservedRuntime.add(destination);
        const generation = {
          contextKey: params.sandboxRuntime.contextKey,
          identity: plan.identity,
          destination,
          origin: source.relativePath,
          revision,
          sourceRevision: source.revision,
          skillName: plan.entry.skill.name,
          runtime,
        };
        selectedRuntime.set(plan.identity, generation);
      }
    }

    // Allocate ordinary copies only after runtime plans have their real paths.
    // Provisional basenames must not take a suffix from an established ordinary
    // helper or let the stale sweep remove that helper during a live cutover.
    const destinationKey = (name: string) => (prepared.caseSensitive ? name : name.toLowerCase());
    const usedDirNames = new Set([SANDBOX_NODE_DIRECTORY, ...preservedRuntime].map(destinationKey));
    // Unicode filesystem aliases are not equivalent to JavaScript lowercase.
    // Reserve the actual existing entries too, so an alias cannot claim a live helper.
    const entryIdentity = async (name: string) => {
      assertCurrent?.();
      const stat = await fsp
        .lstat(path.join(targetSkillsDir, name), { bigint: true })
        .catch((error: unknown) => {
          // A collision suffix can exceed the filesystem name limit. No entry
          // can exist there; leave its refusal to the per-skill copy owner.
          if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENAMETOOLONG")) {
            throw error;
          }
          return undefined;
        });
      assertCurrent?.();
      return stat ? `${stat.dev}:${stat.ino}` : undefined;
    };
    const usedEntries = new Set<string>();
    const reserveEntry = async (name: string) => {
      if (!prepared.caseSensitive) {
        const identity = await entryIdentity(name);
        if (identity) {
          usedEntries.add(identity);
        }
      }
    };
    for (const name of usedDirNames) {
      await reserveEntry(name);
    }
    const destinationUsed = async (name: string) => {
      if (usedDirNames.has(destinationKey(name))) {
        return true;
      }
      const identity = !prepared.caseSensitive ? await entryIdentity(name) : undefined;
      return identity !== undefined && usedEntries.has(identity);
    };
    const ordinaryPlans = plans.filter(
      (plan): plan is typeof plan & { destinationPath: string } =>
        plan.destinationPath !== undefined && !runtimeSources.has(plan.entry),
    );
    const priorOrdinaryPlans = new Set<(typeof ordinaryPlans)[number]>();
    // Reuse only this source basename or its numeric allocator suffix. A prior
    // binding must not redirect an ordinary copy into a runtime generation.
    if (params.sandboxRuntime) {
      for (const plan of ordinaryPlans) {
        const base = path.basename(plan.destinationPath);
        const previous = manifest?.destinations[plan.identity];
        if (
          typeof previous === "string" &&
          (previous === base ||
            (previous.startsWith(`${base}-`) &&
              /^(?:[2-9]|[1-9]\d+)$/u.test(previous.slice(base.length + 1)))) &&
          !(await destinationUsed(previous))
        ) {
          plan.destinationPath = path.join(targetSkillsDir, previous);
          usedDirNames.add(destinationKey(previous));
          await reserveEntry(previous);
          priorOrdinaryPlans.add(plan);
        }
      }
    }
    for (const plan of ordinaryPlans) {
      if (priorOrdinaryPlans.has(plan)) {
        continue;
      }
      const base = path.basename(plan.destinationPath);
      let name = base;
      for (let index = 2; await destinationUsed(name); index += 1) {
        name = `${base}-${index}`;
      }
      usedDirNames.add(destinationKey(name));
      await reserveEntry(name);
      plan.destinationPath = path.join(targetSkillsDir, name);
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
    if (!params.sandboxRuntime) {
      await filesystem({ operation: "remove-manifest", target });
    }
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
        : ordinaryPlans.flatMap((plan) => {
            const destination = path.basename(plan.destinationPath);
            return children.has(destination) &&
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
      for (const plan of ordinaryPlans) {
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
      ordinaryPlans.flatMap((plan) => {
        const destination = path.basename(plan.destinationPath);
        return children.has(destination) && !plan.pin ? [destination] : [];
      }),
    );
    phases.mark("attempt.setup.sandbox.layout.skills_sync.remove_stale");
    let runtimeSelectionChanged = false;
    for (const child of children) {
      if (
        child !== ".gitignore" &&
        child !== ".openclaw-sync.json" &&
        child !== SANDBOX_NODE_DIRECTORY &&
        !preservedRuntime.has(child) &&
        !preservedDestinations.has(child) &&
        !incrementalDestinations.has(child)
      ) {
        await filesystem({ operation: "remove", target, relativePath: child });
        runtimeSelectionChanged = true;
      }
    }

    if (params.sandboxRuntime) {
      await filesystem({
        operation: "manifest",
        target,
        durable: true,
        manifest: {
          ...(runtimeState(committedGenerations)
            ? { runtime: runtimeState(committedGenerations) }
            : {}),
          destinations: Object.fromEntries([
            // A cancelled copy must retain established ordinary slots for the
            // next sync. New allocations remain uncommitted until publication.
            ...[...priorOrdinaryPlans].map((plan) => [
              plan.identity,
              path.basename(plan.destinationPath),
            ]),
            ...preservedLegacyDestinations,
            ...plans
              .filter((plan) => pendingRuntimePlans.has(plan.identity) && plan.destinationPath)
              .map((plan) => [plan.identity, path.basename(plan.destinationPath!)]),
          ]),
          skillRootsFingerprint,
          skillsVersion: -1,
          sourceVersion: -1,
        },
      });
      assertCurrent?.();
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
          runtimeSources.has(entry) ||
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
      if (pendingRuntimePlans.has(plan.identity)) {
        continue;
      }
      const runtimeSource = runtimeSources.get(entry);
      if (runtimeSource?.kind === "ready") {
        const generation = selectedRuntime.get(plan.identity)!;
        const existing = await readSyncedSkillGeneration(
          targetSkillsDir,
          generation,
          entry.skill.filePath,
        );
        assertCurrent?.();
        if (!existing) {
          if (children.has(path.basename(destinationPath))) {
            // Do not overwrite or advertise damaged immutable bytes. Their refusal
            // belongs to this helper; verified siblings and ordinary tools stay usable.
            runtimePending.set(
              entry.skill.name,
              "Sandbox skill files are incomplete or changed; preserve their data and recreate the sandbox.",
            );
            selectedRuntime.delete(plan.identity);
            failedPlanIndices.add(planIndex);
            continue;
          }
          const publication = await filesystem({
            operation: "generation",
            target,
            destination: destinationPath,
            files: runtimeFiles.get(plan.identity)!,
            revision: generation.revision,
          });
          assertCurrent?.();
          if (!publication || !("generation" in publication)) {
            throw new Error("Sandbox skill publication returned no result.");
          }
          if (!publication.generation.ok) {
            runtimePending.set(
              entry.skill.name,
              publication.generation.error === "publication-unavailable"
                ? "Sandbox skill publication needs native fs-safe support on the host. Enable or repair the native addon, then retry."
                : publication.generation.error === "write-failed"
                  ? "Sandbox skill files could not be published. Check available storage and file access, then retry."
                  : "Sandbox skill files did not match their packaged source. Repair this installation and retry.",
            );
            selectedRuntime.delete(plan.identity);
            failedPlanIndices.add(planIndex);
            continue;
          }
          runtimeSelectionChanged = true;
        }
        const copied = await readSyncedSkillGeneration(
          targetSkillsDir,
          generation,
          entry.skill.filePath,
        );
        if (!copied) {
          runtimePending.set(
            entry.skill.name,
            "Sandbox skill files did not match their packaged source; repair the installation and recreate the sandbox.",
          );
          selectedRuntime.delete(plan.identity);
          failedPlanIndices.add(planIndex);
          continue;
        }
        retainedUsage.set(plan.identity, copied);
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
          failedPlanIndices.add(planIndex);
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
    if (params.sandboxRuntime) {
      // Only verified selection, including cold rollback, becomes current.
      // Retirement must not infer it from the newest source ever encountered.
      for (const selectedBundle of selectedRuntime.values()) {
        const previousIndex = generations.findIndex(
          (previous) =>
            previous.destination === selectedBundle.destination &&
            previous.contextKey === selectedBundle.contextKey,
        );
        if (previousIndex >= 0) {
          generations.splice(previousIndex, 1);
        }
        generations.push(selectedBundle);
      }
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
      }),
    );
    skillUsagePaths.push(...retainedUsage.values());
    // Node-hosted entries are already selected, but remain at their node URI.
    // Carry that selection so bound prompts do not mistake no copy for no access.
    for (const { destinationPath, entry } of plans) {
      if (!destinationPath && entry.skill.filePath.startsWith("node://")) {
        skillUsagePaths.push({
          readPath: entry.skill.filePath,
          skillFile: entry.skill.filePath,
          skillName: entry.skill.name,
          skillSource: resolveSkillTelemetrySource(entry.skill),
        });
      }
    }
    if (params.sandboxRuntime && runtimeSelectionChanged) {
      bumpSkillsSnapshotVersion({ workspaceDir: targetDir, reason: "manual" });
    }
    if (!copyFailed || selectedRuntime.size > 0) {
      if (!copyFailed && params.readOnlyTarget) {
        for (const plan of ordinaryPlans) {
          if (trees[plan.identity]) {
            continue;
          }
          const before = sourceFingerprints.get(plan.identity);
          if (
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
        ...(params.sandboxRuntime && runtimeState(generations)
          ? { runtime: runtimeState(generations) }
          : {}),
        destinations: Object.fromEntries([
          ...preservedLegacyDestinations,
          ...plans.flatMap((plan, index) =>
            failedPlanIndices.has(index)
              ? []
              : [
                  [
                    plan.identity,
                    plan.destinationPath ? path.basename(plan.destinationPath) : null,
                  ],
                ],
          ),
        ]),
        skillRootsFingerprint:
          !copyFailed && params.readOnlyTarget
            ? JSON.stringify([skillRootsFingerprint, trees])
            : skillRootsFingerprint,
        // Ready runtime paths need durable custody even when an ordinary copy
        // fails. Invalid versions preserve the ordinary retry without caching it.
        skillsVersion: copyFailed ? -1 : skillsVersion,
        sourceVersion: copyFailed ? -1 : sourceVersion,
      };
      assertCurrent?.();
      phases.mark("attempt.setup.sandbox.layout.skills_sync.manifest_write");
      await filesystem({
        operation: "manifest",
        target,
        manifest: nextManifest,
        durable: Boolean(params.sandboxRuntime),
      });
      assertCurrent?.();
      const canCacheUsage = params.readOnlyTarget
        ? ordinaryPlans.every((plan) => trees[plan.identity]) &&
          skillsVersion === getSkillsSnapshotVersion(sourceWorkspace) &&
          sourceVersion === getSkillsResourceVersion(sourceWorkspace)
        : true;
      // Remote skills use node:// paths. Only local copies have a tree that
      // can validate usage without asking discovery for the current selection.
      if (
        canCacheUsage &&
        !failedPlanIndices.size &&
        !runtimePending.size &&
        plans.every((plan) => plan.destinationPath)
      ) {
        syncedSkillsUsageCache.set(targetSkillsDir, {
          manifest: nextManifest,
          manifestKey: resolveSyncedSkillsManifestKey(
            nextManifest,
            plans.map((plan) => plan.identity).toSorted(),
          ),
          skillUsagePaths,
          targetIdentity: target.identity,
          readOnlyTarget: Boolean(params.readOnlyTarget),
          runtimeAdmission: Boolean(params.sandboxRuntime),
        });
        pruneMapToMaxSize(syncedSkillsUsageCache, 100);
      }
    }
    for (const [skillName, reason] of runtimePending) {
      params.sandboxRuntime?.onPending(reason, skillName);
    }
    return skillUsagePaths;
  });
  assertCurrent?.();
  return synced;
}
