import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { DirectoryIdentity } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSandboxPath } from "../../agents/sandbox-paths.js";
import type { SandboxBackendHandle } from "../../agents/sandbox/backend-handle.types.js";
import {
  admitSandboxSkillRuntime,
  canRunReleasedSkill,
  createSkillRuntimeBudget,
  type SkillRuntimeBudget,
} from "../../agents/sandbox/skill-runtime.js";
import type { SandboxStateOwnerPath } from "../../agents/sandbox/state-owner-path.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { retainMutationAuthority } from "../../infra/mutation-authority.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { enqueueKeyedTask } from "../../plugin-sdk/keyed-async-queue.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import type { LinuxNodeRuntimeArch } from "../../shared/node-runtime-release.js";
import {
  SANDBOX_NODE_DIRECTORY,
  SANDBOX_NODE_REPAIR_REQUIRED,
  sandboxNodeExecutable,
  type SandboxSkillRuntimeInvocation,
} from "../../shared/sandbox-node-runtime.js";
import { resolveUserPath } from "../../utils.js";
import { isSessionSkillEnabled } from "../discovery/agent-filter.js";
import { isSkillPromptVisible } from "../discovery/skill-index.js";
import { prepareSkillBundle, readSkillBundleTree } from "../library/bundle.js";
import {
  prepareSkillLibrarySelection,
  readSelectedSkillLibraryFiles,
} from "../library/selection.js";
import { getSkillsSnapshotVersion, getSkillsResourceVersion } from "../runtime/refresh-state.js";
import { invalidateSyncedSkillSources, syncSkillsFilesystem } from "../runtime/refresh.js";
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
  type ReleasedSkill,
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
  generationSlot,
  isSkillRuntimeDestination,
  isSkillRuntimeReceipt,
  obsoleteSkillDestinations,
  parseSyncedSkillRuntime,
  planSkillRetirement,
  projectSandboxSkillFiles,
  readSyncedSkillGeneration,
  skillRetirementCandidates,
  skillRuntimeDestinations,
  type SyncedSkillGeneration,
  type SyncedGuestCopy,
  type SyncedSkillRuntime,
} from "./workspace-skill-runtime-generation.js";
import { resolveCustodianSkillAgentId } from "./workspace-skill-sources.js";
import { readSyncedSkillHost, SKILLS_SYNC_BATCH_SIZE } from "./workspace-skill-sync-files.js";

const skillsLogger = createSubsystemLogger("skills");
const skillsSyncTails = new Map<string, Promise<void>>();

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

function parseSkillIdentity(value: string) {
  try {
    const identity: unknown = JSON.parse(value);
    return Array.isArray(identity) &&
      identity.length === 2 &&
      typeof identity[0] === "string" &&
      typeof identity[1] === "string"
      ? { skillKey: identity[0], skillName: identity[1] }
      : undefined;
  } catch {
    return undefined;
  }
}

function readSyncedSkillKey(selection: { identity: string; skillName: string }) {
  const parsed = parseSkillIdentity(selection.identity);
  return parsed?.skillName === selection.skillName ? parsed.skillKey : undefined;
}

type GuestPublisher = Pick<SandboxBackendHandle, "id" | "runtimeId" | "skillRuntimeTransport">;

function guestCopyOwner(backend: GuestPublisher | undefined) {
  const scope = backend?.skillRuntimeTransport?.publicationScope;
  return backend && scope?.trim()
    ? sha256Hex(JSON.stringify([backend.id, backend.runtimeId, scope]))
    : undefined;
}

export async function retireWorkspaceSkillGenerations(params: {
  qualified: SyncedSkillGeneration[];
  registeredConsumers?: string[];
  managedRemote?: GuestPublisher;
  targetWorkspaceDir: string;
  signal?: AbortSignal;
  stateOwnerPath?: SandboxStateOwnerPath;
  assertCurrent: () => void;
  retire: (run: (assertCurrent: () => void) => Promise<void>) => Promise<void>;
}): Promise<void> {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.sandbox.skills_retirement");
  const phase = (name: string) => phases.mark(name);
  const key = resolveUserPath(params.targetWorkspaceDir);
  const directory = path.join(key, "skills");
  await enqueueKeyedTask({
    tails: skillsSyncTails,
    key,
    signal: params.signal,
    task: async () => {
      const assertReady = retainMutationAuthority(() => {
        params.signal?.throwIfAborted();
        params.assertCurrent();
      });
      assertReady();
      await params.retire(async (assertRetirement) => {
        const assertCurrent = retainMutationAuthority(() => {
          assertReady();
          assertRetirement();
        });
        assertCurrent();
        const prepared = await syncSkillsFilesystem(
          { operation: "prepare", directory },
          assertCurrent,
          phase,
          params.stateOwnerPath,
        );
        assertCurrent();
        if (!prepared || !("target" in prepared)) {
          throw new Error("Sandbox generation retirement has no current directory.");
        }
        const registeredConsumers = params.registeredConsumers?.map((name) => sha256Hex(name));
        const manifest = parseSyncedSkillsManifest(prepared.manifest);
        const runtime = manifest?.runtime;
        const settledGuestCopies: SyncedGuestCopy[] = [];
        const remote = params.managedRemote;
        const retireGuest = remote?.skillRuntimeTransport?.retire;
        const owner = guestCopyOwner(remote);
        if (manifest && runtime?.guestCopies?.length && retireGuest && owner) {
          const defer = (error: unknown) => {
            assertCurrent();
            if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
              throw error;
            }
            skillsLogger.warn("Deferred old guest skill cleanup until the next idle turn", {
              error,
            });
          };
          let obsolete: Set<string>;
          try {
            const next = await planSkillRetirement(
              directory,
              runtime,
              params.qualified,
              async (arch) => {
                const node = await syncSkillsFilesystem(
                  { operation: "verify-node", target: prepared.target, arch },
                  assertCurrent,
                  phase,
                  params.stateOwnerPath,
                );
                return Boolean(node && "executable" in node);
              },
              registeredConsumers,
            );
            assertCurrent();
            obsolete = obsoleteSkillDestinations(
              runtime,
              next ?? { ...runtime, guestCopies: undefined },
              manifest.destinations,
            );
          } catch (error) {
            defer(error);
            return;
          }
          let deferred = false;
          for (const copy of runtime.guestCopies) {
            const { destination, revision, receipt } = copy;
            if (copy.owner !== owner || !obsolete.has(destination) || copy.retired) {
              continue;
            }
            try {
              const folder = path.join(directory, destination);
              const bundle = prepareSkillBundle(await readSkillBundleTree(folder));
              assertCurrent();
              if (bundle.revision !== revision) {
                deferred = true;
                continue;
              }
              const { signal } = createSkillRuntimeBudget(params.signal);
              await retireGuest({
                destination,
                files: bundle.files,
                receipt,
                signal,
              });
              assertCurrent();
              signal.throwIfAborted();
              settledGuestCopies.push(copy);
            } catch (error) {
              defer(error);
              deferred = true;
            }
          }
          if (
            deferred &&
            !settledGuestCopies.length &&
            !runtime.guestCopies.some((copy) => copy.retired)
          ) {
            return;
          }
        }
        const result = await syncSkillsFilesystem(
          {
            operation: "retire-generations",
            target: prepared.target,
            qualified: params.qualified,
            registeredConsumers,
            ...(settledGuestCopies.length ? { settledGuestCopies } : {}),
          },
          assertCurrent,
          phase,
          params.stateOwnerPath,
        );
        assertCurrent();
        syncedSkillsUsageCache.delete(directory);
        if (result && "retirementDeferred" in result) {
          skillsLogger.warn("Deferred old sandbox skill cleanup until the next idle turn", {
            code: result.retirementDeferred,
          });
        }
      });
    },
  });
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
    "stage" | "rootIdentity" | "requireFresh" | "budget"
  > & {
    contextKey: string;
    seedReleased?: boolean;
    onStarting?: (skillName: string) => void;
    onPending: (reason: string, skillName: string) => void;
    onSelection: (mode: "bind" | "qualify") => void;
    onQualified?: (qualified: SyncedSkillGeneration[]) => void;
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
  const task = async () => {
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
    const filesystem = (
      operation: Parameters<typeof syncSkillsFilesystem>[0],
      budget?: SkillRuntimeBudget,
    ) =>
      syncSkillsFilesystem(
        operation,
        assertCurrent,
        (phase) => phases.mark(`attempt.setup.sandbox.layout.skills_sync.${phase}`),
        params.stateOwnerPath,
        budget,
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
    const allowlist = resolveBundledAllowlist(params.config);
    const isEnabled = (skillKey: string, skillName: string) =>
      resolveSkillConfig(params.config, skillKey)?.enabled !== false &&
      (!allowlist || allowlist.has(skillKey) || allowlist.has(skillName));
    const globallyAllowed = (selection: { identity: string; skillName: string }) => {
      const skillKey = readSyncedSkillKey(selection);
      return skillKey !== undefined && isEnabled(skillKey, selection.skillName);
    };
    const generations = params.sandboxRuntime
      ? (manifest?.runtime?.generations ?? []).filter(globallyAllowed)
      : [];
    const legacyRetirements = params.sandboxRuntime
      ? (manifest?.runtime?.legacyRetirements ?? []).filter(globallyAllowed)
      : [];
    const sandboxRuntime = params.sandboxRuntime;
    const guestCopies = sandboxRuntime ? [...(manifest?.runtime?.guestCopies ?? [])] : [];
    const selections = new Map(
      sandboxRuntime
        ? manifest?.runtime?.selections
            ?.filter(globallyAllowed)
            .map((row) => [generationSlot(row), row])
        : undefined,
    );
    let runtimeSelectionChanged = false;
    const recordSelection = (identity: string, skillName: string, destination: string | null) => {
      if (!sandboxRuntime?.backend) {
        return;
      }
      const row = { contextKey: sandboxRuntime.contextKey, identity, skillName, destination };
      const slot = generationSlot(row);
      if (selections.get(slot)?.destination !== destination) {
        selections.set(slot, row);
        runtimeSelectionChanged = true;
      }
    };
    const canReport = (identity: string, destination: string) => {
      if (!sandboxRuntime || sandboxRuntime.backend) {
        return true;
      }
      const selection = selections.get(
        generationSlot({ contextKey: sandboxRuntime.contextKey, identity }),
      );
      return !selection || selection.destination === destination;
    };
    const runtimeState = (committed: SyncedSkillGeneration[]): SyncedSkillRuntime | undefined =>
      committed.length || legacyRetirements.length || selections.size || guestCopies.length
        ? {
            generations: committed,
            ...(guestCopies.length ? { guestCopies } : {}),
            ...(selections.size ? { selections: [...selections.values()] } : {}),
            ...(legacyRetirements.length ? { legacyRetirements } : {}),
          }
        : undefined;
    const knownRuntimeDestinations = skillRuntimeDestinations(runtimeState(generations));
    const pendingGuestCleanup = guestCopies.some(
      (copy) => !knownRuntimeDestinations.has(copy.destination),
    );
    const publishedGuestDestinations = new Set(guestCopies.map((copy) => copy.destination));
    if (params.sandboxRuntime && manifest?.runtime) {
      params.sandboxRuntime.onSelection(pendingGuestCleanup ? "qualify" : "bind");
      const revokedDestinations = skillRuntimeDestinations(manifest.runtime);
      for (const destination of knownRuntimeDestinations) {
        revokedDestinations.delete(destination);
      }
      if (
        revokedDestinations.size ||
        selections.size !== (manifest.runtime.selections?.length ?? 0)
      ) {
        for (const relativePath of revokedDestinations) {
          if (!publishedGuestDestinations.has(relativePath)) {
            await filesystem({ operation: "remove", target, relativePath });
          }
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
        invalidateSyncedSkillSources(targetDir);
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

    const released = new Map<string, ReleasedSkill>();
    if (sandboxRuntime && manifest) {
      const published = new Set(generations.map((row) => row.destination));
      for (const [identity, destination] of Object.entries(manifest.destinations)) {
        if (!isSkillRuntimeDestination(destination) || published.has(destination)) {
          continue;
        }
        const parsed = parseSkillIdentity(identity);
        if (parsed && isEnabled(parsed.skillKey, parsed.skillName)) {
          released.set(identity, { identity, skillName: parsed.skillName, destination });
        }
      }
      for (const { identity, skillName, destination, contextKey } of [
        ...legacyRetirements,
        ...selections.values(),
      ]) {
        if (
          destination &&
          !published.has(destination) &&
          (contextKey === sandboxRuntime.contextKey || !released.has(identity))
        ) {
          released.set(identity, { identity, skillName, destination });
        }
      }
    }
    const legacyEntries = (discovery?.entries ?? []).filter(
      (entry) =>
        entry.metadata?.sandboxRuntime === "node" &&
        released.has(resolveSyncedSkillIdentity(resolveSkillKey(entry), entry.skill.name)),
    );
    const omittedLegacyEntries = legacyEntries.filter((entry) => !entries.includes(entry));
    const preparedSources = discovery
      ? await prepareBundledSandboxSkillSources([...entries, ...omittedLegacyEntries], {
          directory: targetSkillsDir,
          bundledRoot: params.bundledSkillsDir ?? resolveBundledSkillsDir(),
          custodianAllowed: Boolean(resolveCustodianSkillAgentId(params.config, params.agentId)),
          claimedNames: [...discovery.entries, ...libraryEntries].map((entry) => entry.skill.name),
          released: [...released.values()],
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
              sandboxRuntime?.onSelection("qualify");
              recordSelection(generation.identity, generation.skillName, null);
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
    for (const entry of preparedSources.keys()) {
      const identity = resolveSyncedSkillIdentity(resolveSkillKey(entry), entry.skill.name);
      const prior = released.get(identity);
      if (prior) {
        preservedLegacyDestinations.set(identity, prior.destination);
      }
    }
    assertCurrent?.();
    const sourceVersion = getSkillsResourceVersion(sourceWorkspace);
    const skillsVersion = getSkillsSnapshotVersion(sourceWorkspace);
    entries.push(...libraryEntries);

    phases.mark("attempt.setup.sandbox.layout.skills_sync.plan");
    const resolveDestination = (filePath: string) =>
      resolveSandboxPath({ filePath, cwd: targetSkillsDir, root: targetSkillsDir });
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
        destinationPath = resolveDestination(base).resolved;
      } catch (error) {
        const message = error instanceof Error ? error.message : JSON.stringify(error);
        skillsLogger.warn(`Failed to resolve safe destination for ${entry.skill.name}: ${message}`);
        continue;
      }
      plans.push({ destinationPath, entry, identity, pin });
    }

    const preservedRuntime = new Set([
      ...knownRuntimeDestinations,
      ...publishedGuestDestinations,
      ...preservedLegacyDestinations.values(),
    ]);
    const committedGenerations = [...generations];
    const selectedRuntime = new Map<string, SyncedSkillGeneration>();
    const retainedUsage = new Map<string, SkillUsagePath>();
    const pendingRuntimePlans = new Set<string>();
    const runtimePending = new Map<string, string>();
    const runtimeCopies = new Map<
      string,
      { base: string; files: ReturnType<typeof projectSandboxSkillFiles> }
    >();
    if (runtimeSources.size) {
      sandboxRuntime?.onSelection("qualify");
    }
    const packagedSource = [...runtimeSources.values()].find((source) => source.kind === "ready");
    const verifyExisting = async (
      arch: LinuxNodeRuntimeArch,
      budget: SkillRuntimeBudget,
      cachedStamp?: string,
    ) => {
      const verified = await filesystem(
        { operation: "verify-node", target, arch, cachedStamp },
        budget,
      );
      if (!verified || !("executable" in verified)) {
        throw new Error("Sandbox runtime verification returned no executable.");
      }
      return verified;
    };
    const admissionFailure = (error: unknown) => {
      assertCurrent?.();
      sandboxRuntime?.signal?.throwIfAborted();
      if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
        throw error;
      }
      skillsLogger.warn("Sandbox skill runtime admission failed", { error });
      return {
        kind: "pending" as const,
        reason:
          error instanceof Error && hasErrnoCode(error, SANDBOX_NODE_REPAIR_REQUIRED)
            ? error.message
            : "Sandbox skill runtime admission failed. Resume the sandbox after repairing its runtime or preserving its data and recreating it.",
      };
    };
    const replacements =
      sandboxRuntime?.backend && sandboxRuntime.onQualified && manifest?.runtime
        ? [...skillRetirementCandidates(manifest.runtime).values()].filter(
            (row) => row.contextKey === sandboxRuntime.contextKey,
          )
        : [];
    let sharedBudget: SkillRuntimeBudget | undefined;
    const admissionBudget = () =>
      (sharedBudget ??= createSkillRuntimeBudget(sandboxRuntime?.signal));
    const admit = (requiredRuntime?: SandboxSkillRuntimeInvocation) =>
      sandboxRuntime &&
      admitSandboxSkillRuntime({
        ...sandboxRuntime,
        getBudget: admissionBudget,
        requireFresh: replacements.length > 0,
        rootIdentity: sha256Hex(
          JSON.stringify([
            target.directory,
            target.identity.realPath,
            target.identity.dev.toString(),
            target.identity.ino.toString(),
          ]),
        ),
        requiredRuntime,
        verifyExisting,
        stage:
          packagedSource && !requiredRuntime
            ? async (arch, budget) => {
                const staged = await filesystem(
                  {
                    operation: "stage-node",
                    target,
                    packageRoot: packagedSource.packageRoot,
                    arch,
                  },
                  budget,
                );
                if (!staged || !("executable" in staged)) {
                  throw new Error("Sandbox runtime staging returned no executable.");
                }
                return staged;
              }
            : undefined,
      }).catch(admissionFailure);
    const entryIdentity = async (name: string) => {
      assertCurrent?.();
      const stat = await fsp
        .lstat(path.join(targetSkillsDir, name), { bigint: true })
        .catch((error: unknown) => {
          if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENAMETOOLONG")) {
            throw error;
          }
          return undefined;
        });
      assertCurrent?.();
      return stat ? `${stat.dev}:${stat.ino}` : undefined;
    };
    const writeGeneration = async (
      destination: string,
      files: Awaited<ReturnType<typeof readSkillBundleTree>>,
      revision: string,
    ) => {
      const publication = await filesystem({
        operation: "generation",
        target,
        destination,
        files,
        revision,
      });
      assertCurrent?.();
      if (!publication || !("generation" in publication)) {
        throw new Error("Sandbox skill publication returned no result.");
      }
      return publication.generation;
    };
    const verifiedOffline = new Set<LinuxNodeRuntimeArch>();
    let releasedRuntimeReady: boolean | undefined;
    const canUseReleased = async () => {
      if (!sandboxRuntime?.backend) {
        return false;
      }
      releasedRuntimeReady ??= await canRunReleasedSkill(
        sandboxRuntime.backend,
        sandboxRuntime.signal,
        sandboxRuntime.pathPrepend,
        admissionBudget,
      ).catch((error: unknown) => {
        admissionFailure(error);
        return false;
      });
      assertCurrent?.();
      sandboxRuntime.signal?.throwIfAborted();
      return releasedRuntimeReady;
    };
    type RuntimeChoice = { usage: SkillUsagePath; generation?: SyncedSkillGeneration };
    type Plan = (typeof plans)[number];
    const select = (plan: Plan, { usage, generation }: RuntimeChoice) => {
      plan.destinationPath = path.dirname(usage.readPath);
      retainedUsage.set(plan.identity, usage);
      if (generation) {
        selectedRuntime.set(plan.identity, generation);
      } else {
        selectedRuntime.delete(plan.identity);
      }
    };
    const resolvePredecessor = async (
      plan: Plan,
      source: BundledSandboxSkillSource,
      rejected?: ReadonlySet<string>,
    ): Promise<RuntimeChoice | undefined> => {
      if (
        !sandboxRuntime ||
        !source.predecessors?.length ||
        !globallyAllowed({ identity: plan.identity, skillName: plan.entry.skill.name })
      ) {
        return undefined;
      }
      const prior = preservedLegacyDestinations.get(plan.identity);
      let destination = prior;
      const slot = generationSlot({
        contextKey: sandboxRuntime.contextKey,
        identity: plan.identity,
      });
      const live = sandboxRuntime.backend;
      if (
        !destination &&
        (live || !params.readOnlyTarget) &&
        plan.destinationPath &&
        source.kind === "ready" &&
        source.predecessors.includes(source.revision) &&
        !manifest?.destinations[plan.identity] &&
        (!selections.has(slot) || (live && selections.get(slot)?.destination === null)) &&
        !committedGenerations.some((row) => row.identity === plan.identity)
      ) {
        const name = path.basename(plan.destinationPath);
        if (!isSkillRuntimeDestination(name)) {
          return undefined;
        }
        preservedRuntime.add(name);
        if (live ? !(await canUseReleased()) : !sandboxRuntime.seedReleased) {
          return undefined;
        }
        if (!(await entryIdentity(name))) {
          const written = await writeGeneration(
            plan.destinationPath,
            source.files,
            source.revision,
          );
          if (!written.ok) {
            return undefined;
          }
        }
        destination = name;
      }
      if (!destination || rejected?.has(destination) || !canReport(plan.identity, destination)) {
        return undefined;
      }
      const folder = path.join(targetSkillsDir, destination);
      let revision: string;
      try {
        if (!(await fsp.lstat(folder)).isDirectory()) {
          return undefined;
        }
        revision = prepareSkillBundle(await readSkillBundleTree(folder)).revision;
      } catch {
        return undefined;
      } finally {
        assertCurrent?.();
        sandboxRuntime.signal?.throwIfAborted();
      }
      if (!source.predecessors.includes(revision)) {
        return undefined;
      }
      if (!prior) {
        if (source.kind !== "ready" || revision !== source.revision) {
          return undefined;
        }
        preservedLegacyDestinations.set(plan.identity, destination);
        runtimeSelectionChanged = true;
      }
      if (prior && sandboxRuntime.backend && !(await canUseReleased())) {
        return undefined;
      }
      return {
        usage: {
          skillName: plan.entry.skill.name,
          skillFile: plan.entry.skill.filePath,
          sourceFilePath: plan.entry.skill.filePath,
          readPath: path.join(folder, "SKILL.md"),
          skillSource: "bundled",
          sourceArtifact: source.relativePath,
          sourceRevision: revision,
        },
      };
    };
    const resolveGeneration = async (
      plan: Plan,
      source: BundledSandboxSkillSource,
      rejected?: ReadonlySet<string>,
    ): Promise<RuntimeChoice | undefined> => {
      if (!sandboxRuntime || source.retentionUnavailable) {
        return undefined;
      }
      const previous =
        source.retained ??
        committedGenerations.findLast(
          (generation) =>
            generation.identity === plan.identity &&
            generation.origin === source.relativePath &&
            generation.contextKey === sandboxRuntime.contextKey,
        );
      if (
        !previous ||
        rejected?.has(previous.destination) ||
        !canReport(plan.identity, previous.destination)
      ) {
        return undefined;
      }
      const usage = await readSyncedSkillGeneration(
        targetSkillsDir,
        previous,
        plan.entry.skill.filePath,
      );
      assertCurrent?.();
      if (!usage) {
        return undefined;
      }
      if (sandboxRuntime.backend) {
        const retained = await admit(previous.runtime);
        assertCurrent?.();
        if (!retained || retained.kind === "pending") {
          return undefined;
        }
      } else if (previous.runtime.kind === "bundled") {
        const arch = (["x64", "arm64"] as const).find(
          (candidate) =>
            path.posix.join(sandboxRuntime.guestSkillsDir, sandboxNodeExecutable(candidate)) ===
            previous.runtime.executable,
        );
        if (!arch) {
          return undefined;
        }
        if (!verifiedOffline.has(arch)) {
          const verified = await verifyExisting(arch, admissionBudget()).catch(admissionFailure);
          assertCurrent?.();
          if (!("executable" in verified) || verified.executable !== sandboxNodeExecutable(arch)) {
            return undefined;
          }
          verifiedOffline.add(arch);
        }
      }
      return { usage, generation: { ...previous } };
    };
    let checkpoint: SyncedSkillsManifest = manifest ?? {
      destinations: {},
      skillRootsFingerprint,
      skillsVersion: -1,
      sourceVersion: -1,
    };
    const writeCheckpoint = async (next: SyncedSkillsManifest) => {
      await filesystem({ operation: "manifest", target, durable: true, manifest: next });
      assertCurrent?.();
      checkpoint = next;
    };
    const publisher = sandboxRuntime?.backend;
    const transport = publisher?.skillRuntimeTransport;
    const publishSelection = transport?.publish;
    const owner = guestCopyOwner(publisher);
    const deliver =
      publisher &&
      publishSelection &&
      (async ({ usage, generation }: RuntimeChoice, verifyOnly = false) => {
        const folder = path.dirname(usage.readPath);
        const expected = generation?.revision ?? usage.sourceRevision;
        try {
          const destination = path.basename(folder);
          const originalHost =
            owner && !verifyOnly
              ? (guestCopies.find(
                  (copy) => copy.destination === destination && copy.revision === expected,
                )?.host ?? (await readSyncedSkillHost(folder)))
              : undefined;
          const files = await readSkillBundleTree(folder);
          const bundle = prepareSkillBundle(files);
          assertCurrent?.();
          if (bundle.revision !== expected) {
            throw new Error(
              "Sandbox skill files do not match the selected revision. Sync the skills and retry.",
            );
          }
          const { signal } = admissionBudget();
          signal.throwIfAborted();
          const request = { destination, files: bundle.files, signal };
          const matches = (row: SyncedGuestCopy) =>
            row.owner === owner && row.destination === destination;
          const known = guestCopies.find(matches);
          const recordCopy = async (receipt: string) => {
            assertCurrent?.();
            if (!owner || !originalHost || !isSkillRuntimeReceipt(receipt)) {
              throw new Error("Skill publication requires a scoped guest receipt.");
            }
            const copy = {
              owner,
              destination,
              revision: bundle.revision,
              receipt,
              host: originalHost,
            };
            const previous = guestCopies.findIndex(matches);
            if (previous < 0) {
              guestCopies.push(copy);
            } else {
              guestCopies[previous] = copy;
            }
            await writeCheckpoint({
              ...checkpoint,
              runtime: { generations: [], ...checkpoint.runtime, guestCopies: [...guestCopies] },
            });
          };
          const result =
            verifyOnly || (transport?.retire && !owner)
              ? (await transport?.verify?.(request)) === true
                ? "verified"
                : "failed"
              : await publishSelection({
                  ...request,
                  knownReceipt:
                    known?.revision === bundle.revision && !known.retired
                      ? known.receipt
                      : undefined,
                  checkpoint: owner ? recordCopy : undefined,
                });
          assertCurrent?.();
          if (typeof result === "object" && result) {
            await recordCopy(result.created);
            signal.throwIfAborted();
            return "verified" as const;
          }
          signal.throwIfAborted();
          if (result === "failed") {
            return result;
          }
          if (result === "occupied") {
            return { files, revision: bundle.revision };
          }
          if (result !== "verified") {
            throw new Error("The sandbox did not confirm skill delivery.");
          }
          return result;
        } catch (error) {
          assertCurrent?.();
          sandboxRuntime?.signal?.throwIfAborted();
          if (hasErrnoCode(error, "GATEWAY_STATE_OWNER_REQUIRED")) {
            throw error;
          }
          skillsLogger.warn("Remote sandbox skill publication failed", {
            skill: usage.skillName,
            error,
          });
          return "failed" as const;
        }
      });
    const deliveriesByPathAndRevision = new Map<
      string,
      Awaited<ReturnType<NonNullable<typeof deliver>>>
    >();
    const publish =
      deliver &&
      (async (choice: RuntimeChoice, phase: "publish" | "confirm" | "upgrade" = "publish") => {
        const { usage, generation } = choice;
        const key = JSON.stringify([usage.readPath, generation?.revision ?? usage.sourceRevision]);
        let result = deliveriesByPathAndRevision.get(key);
        if (!result) {
          result = await deliver(choice);
          if (
            phase === "upgrade" &&
            result === "failed" &&
            transport?.verify &&
            !sharedBudget?.signal.aborted
          ) {
            result = await deliver(choice, true);
          }
          if (phase !== "confirm" || result !== "failed") {
            deliveriesByPathAndRevision.set(key, result);
          }
        }
        return result;
      });
    const verifiedIncumbents = new Map<string, RuntimeChoice>();
    const retainAvailable = async (
      plan: Plan,
      source: BundledSandboxSkillSource,
      rejected?: ReadonlySet<string>,
    ) => {
      const choice =
        verifiedIncumbents.get(plan.identity) ??
        (sharedBudget?.signal.aborted
          ? undefined
          : ((await resolveGeneration(plan, source, rejected)) ??
            (await resolvePredecessor(plan, source, rejected))));
      if (!choice) {
        return false;
      }
      select(plan, choice);
      return true;
    };
    if (sandboxRuntime && runtimeSources.size > 0) {
      if (sandboxRuntime.backend && packagedSource) {
        for (const plan of plans) {
          const { identity } = plan;
          const source = runtimeSources.get(plan.entry);
          const slot = generationSlot({ contextKey: sandboxRuntime.contextKey, identity });
          const selection = selections.get(slot);
          const predecessor = preservedLegacyDestinations.get(identity);
          const initialDestination =
            manifest?.destinations[identity] === predecessor ? predecessor : undefined;
          const destination = selection ? selection.destination : initialDestination;
          if (!source || !destination || !plan.destinationPath) {
            continue;
          }
          const choice =
            predecessor === destination
              ? await resolvePredecessor(plan, source)
              : await resolveGeneration(plan, source);
          if (
            choice &&
            path.basename(path.dirname(choice.usage.readPath)) === destination &&
            (!publish || (await publish(choice, selection ? "confirm" : "upgrade")) === "verified")
          ) {
            verifiedIncumbents.set(identity, choice);
          }
        }
      }
      const admission = packagedSource ? await admit() : undefined;
      assertCurrent?.();
      for (const plan of plans) {
        const source = runtimeSources.get(plan.entry);
        if (!source || !plan.destinationPath) {
          continue;
        }
        const predecessor = preservedLegacyDestinations.get(plan.identity);
        if (
          predecessor &&
          (sandboxRuntime.backend || (admission && admission.kind !== "pending"))
        ) {
          const existing = legacyRetirements.find(
            (row) =>
              row.contextKey === sandboxRuntime.contextKey &&
              row.identity === plan.identity &&
              row.destination === predecessor,
          );
          const consumer = sandboxRuntime.backend && sha256Hex(sandboxRuntime.backend.runtimeId);
          if (!existing) {
            legacyRetirements.push({
              consumer,
              contextKey: sandboxRuntime.contextKey,
              identity: plan.identity,
              destination: predecessor,
              skillName: plan.entry.skill.name,
            });
          } else if (consumer && existing.consumer !== consumer) {
            existing.consumer = consumer;
            delete existing.qualified;
          }
        }
        if (!admission || admission.kind === "pending" || source.kind === "pending") {
          pendingRuntimePlans.add(plan.identity);
          if (
            source.kind === "ready" &&
            !sandboxRuntime.backend &&
            isSkillPromptVisible(plan.entry)
          ) {
            sandboxRuntime.onStarting?.(plan.entry.skill.name);
          }
          if (!(await retainAvailable(plan, source))) {
            plan.destinationPath = undefined;
            const previousDestination = manifest?.destinations[plan.identity];
            if (isSkillRuntimeDestination(previousDestination)) {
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
        const base = `${path.basename(plan.destinationPath)}-${revision}`;
        runtimeCopies.set(plan.identity, { base, files });
        const published = generations.findLast(
          (generation) =>
            generation.contextKey === sandboxRuntime.contextKey &&
            generation.identity === plan.identity &&
            generation.origin === source.relativePath &&
            generation.sourceRevision === source.revision &&
            generation.revision === revision &&
            generation.runtime.kind === runtime.kind &&
            generation.runtime.family === runtime.family &&
            generation.runtime.executable === runtime.executable,
        );
        const destination = published?.destination ?? base;
        plan.destinationPath = path.join(targetSkillsDir, destination);
        preservedRuntime.add(destination);
        const generation = {
          contextKey: sandboxRuntime.contextKey,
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

    const destinationKey = (name: string) => (prepared.caseSensitive ? name : name.toLowerCase());
    const usedDirNames = new Set([SANDBOX_NODE_DIRECTORY, ...preservedRuntime].map(destinationKey));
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
    const destinationUsed = async (name: string, fresh = false) => {
      if (usedDirNames.has(destinationKey(name))) {
        return true;
      }
      const identity = fresh || !prepared.caseSensitive ? await entryIdentity(name) : undefined;
      return identity !== undefined && (fresh || usedEntries.has(identity));
    };
    const allocateDestination = async (base: string, fresh = false) => {
      if (fresh && !isSkillRuntimeDestination(base)) {
        throw new Error("Invalid sandbox skill generation name.");
      }
      let name = base;
      for (let index = 2; await destinationUsed(name, fresh); index += 1) {
        name = `${base}-${index}`;
      }
      const destination = resolveDestination(`./${name}`);
      if (path.basename(destination.relative) !== name) {
        throw new Error("Expected a single sandbox skill directory.");
      }
      usedDirNames.add(destinationKey(name));
      await reserveEntry(name);
      return destination;
    };
    const ordinaryPlans = plans.filter(
      (plan): plan is typeof plan & { destinationPath: string } =>
        plan.destinationPath !== undefined && !runtimeSources.has(plan.entry),
    );
    const priorOrdinaryPlans = new Set<(typeof ordinaryPlans)[number]>();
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
      const next = await allocateDestination(path.basename(plan.destinationPath));
      plan.destinationPath = next.resolved;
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
      await writeCheckpoint({
        ...(runtimeState(committedGenerations)
          ? { runtime: runtimeState(committedGenerations) }
          : {}),
        destinations: Object.fromEntries([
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
      });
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
      if (!plan.destinationPath) {
        continue;
      }
      const { destinationPath, entry, pin } = plan;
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
          const copy = runtimeCopies.get(plan.identity)!;
          if (await entryIdentity(generation.destination)) {
            const next = await allocateDestination(copy.base, true);
            generation.destination = next.relative;
            plan.destinationPath = next.resolved;
          }
          const written = await writeGeneration(
            plan.destinationPath,
            copy.files,
            generation.revision,
          );
          if (!written.ok) {
            if (
              written.error !== "content-mismatch" &&
              (await retainAvailable(plan, runtimeSource))
            ) {
              skillsLogger.warn("Keeping the verified sandbox skill after publication failed", {
                skill: entry.skill.name,
                reason: written.error,
              });
              continue;
            }
            runtimePending.set(
              entry.skill.name,
              written.error === "write-failed"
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
    if (sandboxRuntime) {
      if (publish) {
        for (const plan of plans) {
          const { identity, entry } = plan;
          const usage = retainedUsage.get(identity);
          const source = runtimeSources.get(entry);
          if (!usage || !source || verifiedIncumbents.get(identity)?.usage === usage) {
            continue;
          }
          const destination = path.basename(path.dirname(usage.readPath));
          const rejected = new Set([destination]);
          const generation = selectedRuntime.get(identity);
          const result = await publish({ usage, generation });
          if (result === "verified") {
            continue;
          }
          if (typeof result === "object") {
            try {
              admissionBudget().signal.throwIfAborted();
              const relocationSuffix = `-${randomUUID()}`;
              const base = (runtimeCopies.get(identity)?.base ?? destination).slice(
                0,
                255 - relocationSuffix.length,
              );
              const { relative, resolved: nextPath } = await allocateDestination(
                base + relocationSuffix,
                true,
              );
              const written = await writeGeneration(nextPath, result.files, result.revision);
              if (!written.ok) {
                throw new Error("Could not allocate a fresh sandbox skill generation.");
              }
              const fresh = generation && { ...generation, destination: relative };
              const next = fresh
                ? await readSyncedSkillGeneration(targetSkillsDir, fresh, plan.entry.skill.filePath)
                : { ...usage, readPath: path.join(nextPath, "SKILL.md") };
              assertCurrent?.();
              admissionBudget().signal.throwIfAborted();
              if (!next) {
                throw new Error("Could not verify the new sandbox skill generation.");
              }
              rejected.add(relative);
              const relocated = { usage: next, generation: fresh };
              if ((await publish(relocated)) === "verified") {
                select(plan, relocated);
                runtimeSelectionChanged = true;
                continue;
              }
            } catch (error) {
              admissionFailure(error);
            }
          }
          if (await retainAvailable(plan, source, rejected)) {
            const previous = retainedUsage.get(identity)!;
            if (
              verifiedIncumbents.get(identity)?.usage === previous ||
              (!admissionBudget().signal.aborted &&
                (await publish({ usage: previous, generation: selectedRuntime.get(identity) })) ===
                  "verified")
            ) {
              pendingRuntimePlans.add(identity);
              continue;
            }
          }
          retainedUsage.delete(identity);
          selectedRuntime.delete(identity);
          plan.destinationPath = undefined;
          runtimePending.set(
            usage.skillName,
            "Could not verify the selected skill in the remote workspace. Check storage, permissions and existing skill contents before retrying.",
          );
        }
        assertCurrent?.();
      }
      for (const { entry, identity, destinationPath } of plans) {
        if (runtimeSources.has(entry)) {
          recordSelection(
            identity,
            entry.skill.name,
            destinationPath && retainedUsage.has(identity) ? path.basename(destinationPath) : null,
          );
        }
      }
      for (const selectedBundle of selectedRuntime.values()) {
        for (const retirement of legacyRetirements) {
          if (
            retirement.identity === selectedBundle.identity &&
            retirement.contextKey === selectedBundle.contextKey
          ) {
            if (retirement.replacement !== selectedBundle.destination) {
              delete retirement.qualified;
              retirement.replacement = selectedBundle.destination;
            }
          }
        }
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
      invalidateSyncedSkillSources(targetDir);
    }
    if (
      !copyFailed ||
      selectedRuntime.size > 0 ||
      (sandboxRuntime?.backend && runtimeSources.size)
    ) {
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
      const qualified = replacements.filter(
        (row) =>
          retainedUsage.has(row.identity) &&
          selectedRuntime.get(row.identity)?.destination === row.destination,
      );
      if (qualified.length || pendingGuestCleanup) {
        sandboxRuntime?.onQualified?.(qualified);
      }
      const canCacheUsage = params.readOnlyTarget
        ? ordinaryPlans.every((plan) => trees[plan.identity]) &&
          skillsVersion === getSkillsSnapshotVersion(sourceWorkspace) &&
          sourceVersion === getSkillsResourceVersion(sourceWorkspace)
        : true;
      if (
        canCacheUsage &&
        !failedPlanIndices.size &&
        !runtimePending.size &&
        !pendingRuntimePlans.size &&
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
  };
  const synced = await enqueueKeyedTask({
    tails: skillsSyncTails,
    key: targetDir,
    signal: params.sandboxRuntime?.signal,
    task,
  });
  assertCurrent?.();
  return synced;
}
