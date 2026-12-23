import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { readDirectoryIdentity } from "@openclaw/fs-safe/advanced";
import { sha256File } from "@openclaw/fs-safe/durability";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import type { WorkerTaskHandler } from "@openclaw/worker-runtime/worker";
import {
  resolveSandboxFsPreparation,
  resolveSandboxFsPathWithMounts,
} from "../../agents/sandbox/fs-paths.js";
import { assertSandboxStateOwnerPathCurrent } from "../../agents/sandbox/state-owner-path.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { isPathInside } from "../../infra/path-guards.js";
import { applyProcessEnvKeys } from "../../infra/process-env.js";
import { withWorkerFsSafeNativeMode } from "../../infra/worker-fs-safe.js";
import { workerMutationAssertion } from "../../infra/worker-mutation-authority.js";
import { encodeNativeWorkerFailure } from "../../infra/worker-native-error.js";
import { serveWorkerTasks } from "../../infra/worker-task-server.js";
import {
  createPluginCache,
  withPluginCache,
  type PluginCache,
} from "../../plugins/plugin-cache.js";
import { pinConfigDir } from "../../utils.js";
import type { ResolvedPluginSkillRoot } from "../loading/plugin-skill-root.js";
import {
  resolvePluginSkillRoots,
  resolvePluginSkillRootsFromContributions,
} from "../loading/plugin-skills.js";
import type { Skill } from "../loading/skill-contract.js";
import { shouldSyncSkillPath } from "../loading/skill-paths.js";
import {
  appendLowerPrecedenceSkillRecords,
  mergeSkillRecords,
} from "../loading/skill-precedence.js";
import type { SkillSourceReadBatch } from "../loading/skill-root-loader.js";
import { buildSkillSnapshotProjection } from "../loading/skill-snapshot-projection.js";
import { tryRealpath } from "../loading/symlink-targets.js";
import { resolveWorkspaceSkillDirectories } from "../loading/workspace-skill-roots.js";
import { readWorkspaceSkillSources } from "../loading/workspace-skill-source-reader.js";
import {
  resolveWorkspaceSkillSourcePlan,
  splitSkillSourcePlan,
} from "../loading/workspace-skill-sources.js";
import { resolveSkillFileHost } from "../skill-file-host.js";
import type {
  SkillsDiscoveryInput,
  SkillsDiscoveryOutput,
  SkillsDiscoveryEnvironment,
  SkillsDiscoveryResult,
  SkillsSourcePlanInput,
} from "./discovery-worker-contract.js";
import { openSkillReadRoot } from "./resource-root.js";

function applyEnvironment(environment: SkillsDiscoveryEnvironment) {
  applyProcessEnvKeys(Object.keys(environment), environment);
  pinConfigDir();
}

function resolveInputPlan(input: SkillsSourcePlanInput, cache: PluginCache = createPluginCache()) {
  return withPluginCache(cache, () => {
    const options = input.options;
    const agentSkillContainers = new Set<string>();
    const pluginSkillRoots = options?.workspaceOnly
      ? []
      : input.pluginContributions
        ? resolvePluginSkillRootsFromContributions({
            contributions: input.pluginContributions,
            agentSkillContainers,
            pluginSkillsDir: options?.pluginSkillsDir,
          })
        : resolvePluginSkillRoots({
            workspaceDir: input.workspaceDir,
            agentSkillContainers,
            config: options?.config,
            pluginSkillsDir: options?.pluginSkillsDir,
            acpRuntimeAvailable: input.acpRuntimeAvailable,
          });
    const plan = resolveWorkspaceSkillSourcePlan(input.workspaceDir, {
      ...options,
      pluginSkillRoots,
      ...(input.agentSkillsDirs ? { agentSkillsDirs: input.agentSkillsDirs } : {}),
    });
    return { plan, agentSkillContainers };
  });
}

async function prepareResourceRootIdentity(skill: Skill): Promise<Skill["resourceRootIdentity"]> {
  if (
    skill.disableModelInvocation ||
    resolveSkillFileHost(skill) === "workspace" ||
    !path.isAbsolute(skill.filePath)
  ) {
    return undefined;
  }
  if (skill.resourceRootIdentity) {
    return skill.resourceRootIdentity;
  }
  try {
    const identity = await readDirectoryIdentity(`${path.dirname(skill.filePath)}${path.sep}.`);
    return {
      realPath: identity.realPath,
      dev: identity.dev.toString(),
      ino: identity.ino.toString(),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const SCAN_PROGRESS_INTERVAL_MS = 250;
const MAX_DISCOVERY_DIGEST_BYTES = 8n * 1024n * 1024n;
const FILE_CHANGE_SAFETY_MARGIN_MS = 2000;

async function digestSyncedSkillTree(
  root: string,
  reusableBeforeNs: bigint,
  reportProgress: () => void,
): Promise<{ digest: string; stamp: string; usesFileIdentity: boolean } | undefined> {
  const hash = createHash("sha256");
  const stamp = createHash("sha256");
  let remaining = MAX_DISCOVERY_DIGEST_BYTES;
  let usesFileIdentity = false;
  const visit = async (file: string, relative: string): Promise<void> => {
    if (!shouldSyncSkillPath(file)) {
      return;
    }
    reportProgress();
    const stat = await fs.lstat(file, { bigint: true });
    stamp.update(`${stat.dev}\0${stat.ino}\0${stat.ctimeNs}\0`);
    if (stat.isDirectory()) {
      hash.update(`directory\0${relative}\0${stat.mode}\0`);
      for (const name of (await fs.readdir(file)).toSorted()) {
        await visit(path.join(file, name), `${relative}/${name}`);
      }
    } else if (stat.isSymbolicLink()) {
      hash.update(`link\0${relative}\0${await fs.readlink(file)}\0`);
    } else if (stat.isFile()) {
      if (stat.size > remaining) {
        if (
          stat.dev === 0n ||
          stat.ino === 0n ||
          stat.ctimeNs <= 0n ||
          stat.ctimeNs >= reusableBeforeNs
        ) {
          throw new Error("Skill file has no stable revision");
        }
        await fs.access(file, fs.constants.R_OK);
        usesFileIdentity = true;
        hash.update(
          `identity\0${relative}\0${stat.mode}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0`,
        );
        return;
      }
      remaining -= stat.size;
      const { digest } = await sha256File(file, { maxBytes: Number(stat.size) });
      hash.update(`file\0${relative}\0${stat.mode}\0${digest}\0`);
    }
  };
  try {
    await visit(root, "");
    return { digest: hash.digest("hex"), stamp: stamp.digest("hex"), usesFileIdentity };
  } catch {
    return undefined;
  }
}

const runTask: WorkerTaskHandler<SkillsDiscoveryOutput, SkillsDiscoveryInput> = (
  request,
  channel,
  control,
) => {
  channel?.consumeInput();
  if (request.kind === "companion") {
    return (async () => {
      const resource = await openSkillReadRoot(request);
      const { buffer } = await resource.read(request.relativePath, {
        maxBytes: request.maxBytes,
        symlinks: "reject",
        hardlinks: "reject",
      });
      return { kind: "companion" as const, buffer };
    })();
  }
  if (request.kind === "sandbox-path") {
    control.throwIfCancelled();
    return { kind: "sandbox-path", path: resolveSandboxFsPathWithMounts(request.input) };
  }
  if (request.kind === "sandbox-projection") {
    return { kind: "sandbox-projection", preparation: resolveSandboxFsPreparation(request.input) };
  }
  if (
    request.kind === "sandbox-mounts" ||
    request.kind === "sandbox-mount-sources" ||
    request.kind === "sync-filesystem"
  ) {
    if (request.authority && !channel) {
      throw new Error("Skills filesystem mutation requires its live host channel");
    }
    return control.runNativeSection<SkillsDiscoveryOutput>(async () => {
      const assertHost = request.authority
        ? workerMutationAssertion(
            request.authority,
            () => channel?.notify("authority"),
            control.throwIfCancelled,
          )
        : control.throwIfCancelled;
      const assertCurrent = () => {
        control.throwIfCancelled();
        if (request.stateOwnerPath) {
          assertSandboxStateOwnerPathCurrent(request.stateOwnerPath);
        }
        assertHost();
      };
      try {
        if (request.kind === "sync-filesystem") {
          const { runSkillsSyncFilesystem } =
            await import("../loading/workspace-skill-sync-files.js");
          return {
            kind: "sync-filesystem",
            prepared: await runSkillsSyncFilesystem(request.operation, assertCurrent, (phase) =>
              channel?.notify(phase),
            ),
          };
        }
        if (request.kind === "sandbox-mount-sources") {
          const { ensureReadOnlyWorkspaceSkillMountSources } =
            await import("../../agents/sandbox/workspace-mounts.js");
          return {
            kind: "sandbox-mount-sources",
            created: await ensureReadOnlyWorkspaceSkillMountSources(request.input, assertCurrent),
          };
        }
        const { prepareSandboxMountPlanFilesystem } =
          await import("../../agents/sandbox/mount-plan.prepare.js");
        return {
          kind: "sandbox-mounts",
          plan: await prepareSandboxMountPlanFilesystem(request.input, assertCurrent),
        };
      } catch (error) {
        const syncError = request.kind === "sync-filesystem" && error instanceof FsSafeError;
        return {
          kind: "filesystem-mutation-error",
          error: encodeNativeWorkerFailure(error),
          ...(syncError ? { code: error.code, details: error.details } : {}),
        };
      }
    });
  }
  if (request.kind === "library") {
    return import("../library/filesystem.kernel.js").then(
      async ({ executeSkillLibraryFilesystemTask }) => ({
        kind: "library" as const,
        result: await executeSkillLibraryFilesystemTask(request.input),
      }),
    );
  }
  if (request.kind === "plan") {
    applyEnvironment(request.input.environment);
    return { kind: "plan", plan: resolveInputPlan(request.input).plan };
  }
  if (request.kind === "project") {
    applyEnvironment(request.environment);
    const { resolvedSkills, discoverySkills, ...snapshot } = buildSkillSnapshotProjection(
      request.input,
    );
    const indices = new Map(request.input.eligible.map((entry, index) => [entry.skill, index]));
    const discoverable = new Set(discoverySkills);
    return Promise.all(
      request.input.eligible.map(async ({ skill }) =>
        discoverable.has(skill) ? prepareResourceRootIdentity(skill) : undefined,
      ),
    ).then((resourceRoots) => ({
      kind: "project" as const,
      snapshot,
      resolvedIndices: resolvedSkills!.map((skill) => indices.get(skill)!),
      discoveryIndices: discoverySkills!.map((skill) => indices.get(skill)!),
      resourceRoots,
    }));
  }
  if (request.kind === "status") {
    applyEnvironment(request.environment);
    return (async () => {
      const { readWorkspaceSkillStatusFacts } = await import("../discovery/status-files.js");
      return { kind: "status" as const, facts: readWorkspaceSkillStatusFacts(request.input) };
    })();
  }
  if (request.path === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = request.path;
  }
  const pluginCache = createPluginCache();
  const sourceReads = new Map<string, SkillSourceReadBatch>();
  const reusableBeforeNs = BigInt(request.startedAtMs - FILE_CHANGE_SAFETY_MARGIN_MS) * 1_000_000n;
  const syncedTreeDigests = new Map<string, ReturnType<typeof digestSyncedSkillTree>>();
  const plans = new Map<string, ReturnType<typeof resolveInputPlan>>();
  const selectPlan = (sourceInput: SkillsSourcePlanInput) => {
    const key = JSON.stringify(sourceInput);
    const plan = plans.get(key) ?? resolveInputPlan(sourceInput, pluginCache);
    plans.set(key, plan);
    return plan;
  };
  return (async () => {
    const results: SkillsDiscoveryResult[] = [];
    let reportedAt = 0;
    const report = (key: string) => {
      reportedAt = performance.now();
      channel?.notify(key);
    };
    for (const [index, { key, environment, selection }] of request.requests.entries()) {
      if (Atomics.load(request.released, index)) {
        continue;
      }
      report(key);
      applyEnvironment(environment);
      const { plan: resolvedPlan, agentSkillContainers } =
        selection.kind === "planned"
          ? selectPlan(selection.plan.input)
          : selection.plan
            ? selectPlan(selection.plan.input)
            : { plan: selection.request.sourcePlan, agentSkillContainers: undefined };
      const sourceRequest = {
        ...selection.request,
        sourcePlan:
          selection.kind === "selected" && selection.plan?.scope === "gateway"
            ? splitSkillSourcePlan(resolvedPlan).gatewayPlan
            : resolvedPlan,
      };
      const environmentKey = JSON.stringify(environment);
      let batch = sourceReads.get(environmentKey);
      if (!batch) {
        batch = new Map();
        sourceReads.set(environmentKey, batch);
      }
      const sources = await readWorkspaceSkillSources(sourceRequest, batch);
      await Promise.all(
        [...sources.entries, ...sources.executionEntries].map(async ({ skill }) => {
          skill.resourceRootIdentity = await prepareResourceRootIdentity(skill);
        }),
      );
      const entries = mergeSkillRecords(sources.entries, key, false);
      appendLowerPrecedenceSkillRecords(
        entries,
        mergeSkillRecords(sources.executionEntries, key, false),
        () => {},
      );
      const watchDirectories = new Set([
        ...(agentSkillContainers ?? []),
        ...sourceRequest.sourcePlan.roots.flatMap(
          ({ dir, terminal }: Pick<ResolvedPluginSkillRoot, "dir" | "terminal">) =>
            terminal && agentSkillContainers?.has(path.dirname(dir)) ? [] : [dir],
        ),
        ...(sourceRequest.executionWorkspaceDir
          ? resolveWorkspaceSkillDirectories(sourceRequest.executionWorkspaceDir).map(
              (root) => root.dir,
            )
          : []),
      ]);
      const physicalRoots = [...watchDirectories].map((directory) => tryRealpath(directory));
      for (const { skill } of [...sources.entries, ...sources.executionEntries]) {
        const target = tryRealpath(skill.baseDir);
        if (
          target &&
          !physicalRoots.some((directory) => directory && isPathInside(directory, target))
        ) {
          watchDirectories.add(target);
        }
      }
      const syncedRoots = new Set(
        [...sources.entries, ...sources.executionEntries]
          .filter(({ skill }) => !skill.filePath.startsWith("node://"))
          .map((entry) => entry.syncSourceDir ?? entry.skill.baseDir),
      );
      const syncedDigests: Array<[string, string]> = [];
      const syncedStamps: string[] = [];
      let usesFileIdentity = false;
      for (const root of [...syncedRoots].toSorted()) {
        let digest = syncedTreeDigests.get(root);
        if (!digest) {
          digest = digestSyncedSkillTree(root, reusableBeforeNs, () => {
            if (performance.now() - reportedAt >= SCAN_PROGRESS_INTERVAL_MS) {
              report(key);
            }
          });
          syncedTreeDigests.set(root, digest);
        }
        const observed = await digest;
        if (!observed) {
          break;
        }
        usesFileIdentity ||= observed.usesFileIdentity;
        syncedDigests.push([root, observed.digest]);
        syncedStamps.push(observed.stamp);
      }
      results.push({
        key,
        sources,
        watchDirectories: [...watchDirectories],
        plan: selection.plan ? resolvedPlan : undefined,
        fingerprint: sha256Hex(JSON.stringify([entries, sources.runtime])),
        ...(syncedDigests.length === syncedRoots.size
          ? {
              [usesFileIdentity ? "syncedTreeRevision" : "syncedContentDigest"]: sha256Hex(
                JSON.stringify(syncedDigests),
              ),
              syncedContentStamp: sha256Hex(JSON.stringify(syncedStamps)),
            }
          : {}),
      });
    }
    return { kind: "scan" as const, results };
  })();
};

serveWorkerTasks<SkillsDiscoveryOutput, SkillsDiscoveryInput>((request, channel, control) =>
  "nativeMode" in request
    ? withWorkerFsSafeNativeMode(request.nativeMode, () => runTask(request, channel, control))
    : runTask(request, channel, control),
);
