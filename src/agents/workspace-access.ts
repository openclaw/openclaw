import path from "node:path";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
} from "@openclaw/normalization-core/error-coercion";
import type { MemoryWorkspaceFiles } from "../../packages/memory-host-sdk/src/host/workspace-files.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { readPersistedMediaFacts, type MediaFact } from "../media/media-facts.js";
import { resourceWorkspaceKey } from "../memory/memory-artifact-identity.js";
import { normalizeMemoryArtifactRelativePath } from "../memory/memory-artifact-path.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import type { WorkspaceSkillLifecycle } from "../skills/lifecycle/workspace-types.js";
import type {
  WorkspaceSkillSourceRequest,
  WorkspaceSkillSources,
} from "../skills/loading/workspace-skill-sources.types.js";
import type { SkillResourceSourceReader } from "../skills/types.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.types.js";
import type { LocalAttachmentExecutionContext } from "./workspace-attachments.local.js";

type WorkspaceAttachmentTurn = {
  abortSignal?: AbortSignal;
  config?: OpenClawConfig;
  media?: MediaFact[];
  timeoutMs: number;
  requirePreparation?: boolean;
};

export type AgentWorkspaceMemoryResourceV1 = {
  version: 1;
  id: string;
  hostRoot?: string | null;
};

export type AgentWorkspaceAccess = {
  memoryResource?: AgentWorkspaceMemoryResourceV1;
  memoryFiles?: MemoryWorkspaceFiles;
  installSkillDependencies?: WorkspaceSkillLifecycle["installSkillDependencies"];
  loadSkills?: (request: WorkspaceSkillSourceRequest) => Promise<WorkspaceSkillSources>;
  watchSkills?: (
    request: Pick<WorkspaceSkillSourceRequest, "sourcePlan" | "executionWorkspaceDir">,
    onChange: (event: "change" | "unavailable" | "available") => void,
    signal: AbortSignal,
  ) => Promise<void>;
  skillResources?: SkillResourceSourceReader;
  applySkillRoot?: WorkspaceSkillLifecycle["applyExtractedSkillRoot"];
  recordSkillSourceInstall?: WorkspaceSkillLifecycle["recordSkillSourceInstall"];
  clawHubSkills?: Omit<
    WorkspaceSkillLifecycle,
    "installSkillDependencies" | "applyExtractedSkillRoot" | "recordSkillSourceInstall"
  >;
  bridge: Pick<
    SandboxFsBridge,
    | "readFile"
    | "readFileWithSource"
    | "readDirectory"
    | "writeFile"
    | "createFileExclusive"
    | "stat"
  >;
  outboundMedia?: {
    localRoots: readonly string[];
    readFile: (filePath: string, maxBytes: number) => Promise<Buffer>;
  };
  prepareTurnAttachments?: (
    turn: WorkspaceAttachmentTurn,
    assertCurrent: () => void,
  ) => Promise<string | undefined>;
};

type WorkspaceBinding = {
  access?: AgentWorkspaceAccess;
  inspectMemoryFile?: (relativePath: string, maxBytes: number) => Promise<Uint8Array>;
  active: boolean;
  declaration?: true;
  memoryResource: AgentWorkspaceMemoryResourceV1;
  memoryIdentityDeclared: boolean;
};
type WorkspaceMemoryResource = {
  id: string;
  workspaceDir: string;
  hostRoot?: string;
  hostRootDeclared: boolean;
  pendingHostRoots: Set<string>;
  unresolvedHostMappingBindings?: Set<WorkspaceBinding>;
  conflictingStoredHostRoot?: string;
  legacyWorkspaceKeys: Set<string>;
  revision: number;
  preparation?: { revision: number; promise: Promise<void> };
};
const bindings = new Map<string, WorkspaceBinding>();
const memoryResources = new Map<string, WorkspaceMemoryResource>();
const memoryHostRoots = new Set<string>();
let memoryResourceInventory: { stateDir: string; promise: Promise<void> } | undefined;

function restoreMemoryResourceInventory(): Promise<void> {
  const stateDir = resolveStateDir();
  if (memoryResourceInventory?.stateDir === stateDir) {
    return memoryResourceInventory.promise;
  }
  const promise = import("../memory/memory-artifact-provenance-store.js").then(async (owner) => {
    for (const stored of await owner.listMemoryArtifactResourceDescriptors()) {
      const current = memoryResources.get(stored.id);
      if (current?.hostRootDeclared && stored.hostRoot && current.hostRoot !== stored.hostRoot) {
        current.pendingHostRoots.add(stored.hostRoot);
        if (current.unresolvedHostMappingBindings?.size) {
          current.conflictingStoredHostRoot = stored.hostRoot;
        }
      }
      if (current?.hostRootDeclared || !stored.hostRoot) {
        continue;
      }
      const resource: WorkspaceMemoryResource = current ?? {
        id: stored.id,
        workspaceDir: stored.hostRoot,
        hostRootDeclared: false,
        pendingHostRoots: new Set<string>(),
        legacyWorkspaceKeys: new Set<string>(),
        revision: 0,
      };
      resource.hostRoot = stored.hostRoot;
      resource.legacyWorkspaceKeys.add(resourceWorkspaceKey(stored.hostRoot, null));
      resource.revision++;
      memoryResources.set(stored.id, resource);
      retainMemoryHostRoot(stored.hostRoot);
    }
  });
  memoryResourceInventory = { stateDir, promise };
  void promise.catch(() => {
    if (memoryResourceInventory?.promise === promise) {
      memoryResourceInventory = undefined;
    }
  });
  return promise;
}

function assertBindingCurrent(key: string, binding: WorkspaceBinding): void {
  if (!binding.active || bindings.get(key) !== binding) {
    throw new WorkspaceAccessUnavailableError("Workspace access is stopped or not ready");
  }
}

const WORKSPACE_ACCESS_UNAVAILABLE_CODE = "WORKSPACE_ACCESS_UNAVAILABLE";

export class WorkspaceAccessUnavailableError extends Error {
  readonly code = WORKSPACE_ACCESS_UNAVAILABLE_CODE;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkspaceAccessUnavailableError";
  }
}

export function isWorkspaceAccessUnavailableError(error: unknown): boolean {
  return collectErrorGraphCandidates(error, (current) => [current.cause]).some(
    (candidate) => extractErrorCode(candidate) === WORKSPACE_ACCESS_UNAVAILABLE_CODE,
  );
}

function resolveMemoryResource(key: string, resource?: AgentWorkspaceMemoryResourceV1) {
  const memoryResource: AgentWorkspaceMemoryResourceV1 = resource ?? {
    version: 1 as const,
    id: JSON.stringify(["workspace-access", key]),
  };
  if (
    memoryResource.version !== 1 ||
    typeof memoryResource.id !== "string" ||
    !memoryResource.id.trim() ||
    memoryResource.id.length > 4096 ||
    memoryResource.id.includes("\0")
  ) {
    throw new Error("Invalid workspace memory resource identity");
  }
  if (
    memoryResource.hostRoot !== undefined &&
    memoryResource.hostRoot !== null &&
    (typeof memoryResource.hostRoot !== "string" ||
      !path.isAbsolute(memoryResource.hostRoot) ||
      memoryResource.hostRoot.includes("\0"))
  ) {
    throw new Error("Invalid workspace memory host root");
  }
  return Object.freeze({
    ...memoryResource,
    ...(typeof memoryResource.hostRoot === "string"
      ? { hostRoot: resolveIdentityPathViaExistingAncestorSync(memoryResource.hostRoot) }
      : {}),
  });
}

function memoryHostRootsOverlap(left: string, right: string): boolean {
  const inside = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  };
  return inside(left, right) || inside(right, left);
}

function createMemoryBinding(
  key: string,
  resource: AgentWorkspaceMemoryResourceV1,
  memoryIdentityDeclared: boolean,
): Pick<WorkspaceBinding, "memoryResource" | "memoryIdentityDeclared"> {
  const retainedResource = memoryResources.get(resource.id);
  const retainedRoot = retainedResource?.hostRoot;
  const activeBindings = [...bindings].filter(
    ([workspace, binding]) =>
      workspace !== key && binding.active && binding.memoryResource.id === resource.id,
  );
  const hasActiveBinding = activeBindings.length > 0;
  if (
    resource.hostRoot !== undefined &&
    hasActiveBinding &&
    (((retainedResource?.hostRootDeclared || retainedRoot !== undefined) &&
      (retainedRoot ?? null) !== resource.hostRoot) ||
      activeBindings.some(
        ([, binding]) =>
          binding.memoryResource.hostRoot !== undefined &&
          binding.memoryResource.hostRoot !== resource.hostRoot,
      ))
  ) {
    throw new Error("Conflicting physical host mappings for workspace memory resource");
  }
  const keys = [
    resourceWorkspaceKey(key, null),
    ...(resource.hostRoot ? [resourceWorkspaceKey(resource.hostRoot, null)] : []),
  ];
  const retained: WorkspaceMemoryResource = retainedResource ?? {
    id: resource.id,
    workspaceDir: key,
    hostRootDeclared: false,
    pendingHostRoots: new Set<string>(),
    legacyWorkspaceKeys: new Set<string>(),
    revision: 0,
  };
  const addedLegacyKey = keys.some((source) => !retained.legacyWorkspaceKeys.has(source));
  for (const source of keys) {
    retained.legacyWorkspaceKeys.add(source);
  }
  if (resource.hostRoot !== undefined) {
    if (retainedRoot === undefined && !retained.hostRootDeclared) {
      for (const [workspace, binding] of bindings) {
        if (
          workspace !== key &&
          binding.active &&
          binding.memoryResource.id === resource.id &&
          binding.memoryResource.hostRoot === undefined
        ) {
          (retained.unresolvedHostMappingBindings ??= new Set()).add(binding);
        }
      }
    }
    retained.hostRootDeclared = true;
    if (retainedRoot && retainedRoot !== resource.hostRoot) {
      retained.pendingHostRoots.add(retainedRoot);
    }
    retained.hostRoot = resource.hostRoot ?? undefined;
    if (retained.hostRoot) {
      memoryHostRoots.add(retained.hostRoot);
    }
  }
  if (retainedRoot !== retained.hostRoot || addedLegacyKey) {
    for (const candidate of memoryResources.values()) {
      const candidateRoot = candidate.hostRoot;
      if (candidate.id === resource.id || !candidateRoot) {
        continue;
      }
      if (
        [retainedRoot, retained.hostRoot].some(
          (root) => root && memoryHostRootsOverlap(root, candidateRoot),
        )
      ) {
        candidate.revision++;
      }
    }
  }
  retained.workspaceDir = key;
  retained.revision++;
  memoryResources.set(resource.id, retained);
  return { memoryResource: resource, memoryIdentityDeclared };
}

async function prepareMemoryResource(resource: WorkspaceMemoryResource): Promise<void> {
  await restoreMemoryResourceInventory();
  if (
    resource.conflictingStoredHostRoot &&
    resource.conflictingStoredHostRoot !== resource.hostRoot &&
    [...(resource.unresolvedHostMappingBindings ?? [])].some((binding) => binding.active)
  ) {
    throw new Error("Conflicting physical host mappings for workspace memory resource");
  }
  if (resource.preparation?.revision === resource.revision) {
    return resource.preparation.promise;
  }
  const revision = resource.revision;
  const sourceWorkspaceKeys = [...resource.legacyWorkspaceKeys];
  const hostRoot = resource.hostRoot;
  const declaredHostRoot = resource.hostRootDeclared ? (hostRoot ?? null) : undefined;
  const previous = resource.preparation?.promise;
  const preparation = Promise.resolve(previous)
    .catch(() => {})
    .then(() => import("../memory/memory-artifact-provenance-store.js"))
    .then(async (owner) => {
      const retained = await owner.hasMemoryArtifactResourceIdentity(resource.id);
      if (retained) {
        await owner.retainMemoryArtifactResourceIdentity(resource.id, declaredHostRoot);
      }
      for (const sourceWorkspaceKey of sourceWorkspaceKeys) {
        await owner.initializeMemoryArtifactResource({
          sourceWorkspaceKey,
          resourceId: resource.id,
          hostRoot,
        });
      }
      if (hostRoot) {
        const shared = [...memoryResources.values()].filter(
          (candidate) => candidate.hostRoot && memoryHostRootsOverlap(hostRoot, candidate.hostRoot),
        );
        for (const candidate of shared) {
          if (candidate.id === resource.id) {
            continue;
          }
          for (const sourceWorkspaceKey of candidate.legacyWorkspaceKeys) {
            await owner.initializeMemoryArtifactResource({
              sourceWorkspaceKey,
              resourceId: candidate.id,
              hostRoot: candidate.hostRoot,
            });
          }
        }
        await owner.reconcileMemoryArtifactHostQuarantine({
          hostRoot,
          resourceId: resource.id,
          sharedHosts: shared.flatMap((candidate) =>
            candidate.hostRoot ? [{ hostRoot: candidate.hostRoot, resourceId: candidate.id }] : [],
          ),
          localRoots: [...memoryHostRoots],
        });
      }
      if (!retained) {
        await owner.retainMemoryArtifactResourceIdentity(resource.id, declaredHostRoot);
      }
      if (resource.revision === revision) {
        resource.pendingHostRoots.clear();
        resource.unresolvedHostMappingBindings = undefined;
        resource.conflictingStoredHostRoot = undefined;
      }
    });
  resource.preparation = { revision, promise: preparation };
  void preparation.catch(() => {
    if (resource.preparation?.promise === preparation) {
      resource.preparation = undefined;
    }
  });
  return preparation;
}

export function declareAgentWorkspaceAccess(
  workspaceDir: string,
  resource: AgentWorkspaceMemoryResourceV1,
): void;
export function declareAgentWorkspaceAccess(workspaceDir: string): void;
export function declareAgentWorkspaceAccess(
  workspaceDir: string,
  resource?: AgentWorkspaceMemoryResourceV1 | number | string,
  collection?: unknown,
): void {
  const descriptor =
    collection === undefined && typeof resource === "object" && resource !== null
      ? resource
      : undefined;
  const key = path.resolve(workspaceDir);
  const current = bindings.get(key);
  if (!current?.active) {
    const binding = {
      active: false,
      declaration: true as const,
      ...createMemoryBinding(key, resolveMemoryResource(key, descriptor), descriptor !== undefined),
    };
    bindings.set(key, binding);
  }
}

async function prepareMemoryResources(resourceIds: ReadonlySet<string>): Promise<void> {
  await Promise.all(
    [...memoryResources.values()]
      .filter((resource) => resourceIds.has(resource.id))
      .map(prepareMemoryResource),
  );
}

export async function prepareAgentWorkspaceMemoryResourceIdentity(
  expectedResourceId: string,
): Promise<string | undefined> {
  await restoreMemoryResourceInventory();
  const resource = memoryResources.get(expectedResourceId);
  if (resource) {
    await prepareMemoryResource(resource);
    return expectedResourceId;
  }
  const owner = await import("../memory/memory-artifact-provenance-store.js");
  return (await owner.hasMemoryArtifactResourceIdentity(expectedResourceId))
    ? expectedResourceId
    : undefined;
}

export async function listAgentWorkspaceMemoryResourceIds(): Promise<string[]> {
  const declared = [...memoryResources.keys()];
  const owner = await import("../memory/memory-artifact-provenance-store.js");
  return [...new Set([...declared, ...(await owner.listMemoryArtifactResourceIdentities())])];
}

export async function inspectAgentWorkspaceMemoryInventory() {
  const owner = await import("../memory/memory-artifact-provenance-store.js");
  const stored = new Map(
    (await owner.listMemoryArtifactResourceDescriptors()).map((resource) => [
      resource.id,
      resource,
    ]),
  );
  const resources = await Promise.all(
    [...new Set([...stored.keys(), ...memoryResources.keys()])].map(async (id) => {
      const previous = stored.get(id);
      const current = memoryResources.get(id);
      const hostRoot = current?.hostRootDeclared
        ? current.hostRoot
        : (current?.hostRoot ?? previous?.hostRoot ?? undefined);
      const matches = [...bindings].filter(([, binding]) => binding.memoryResource.id === id);
      const selected = matches.find(([, binding]) => binding.active) ?? matches[0];
      return {
        resourceId: id,
        workspaceDir: selected?.[0] ?? current?.workspaceDir ?? hostRoot,
        hostRoot,
        previousHostRoot: previous?.hostRoot ?? undefined,
        legacyWorkspaceKeys: await owner.listPendingMemoryArtifactResourceSources(id, [
          ...new Set([
            ...(current?.legacyWorkspaceKeys ?? []),
            ...(hostRoot ? [resourceWorkspaceKey(hostRoot, null)] : []),
          ]),
        ]),
      };
    }),
  );
  return { resources, localRoots: [...memoryHostRoots] };
}

export async function readAgentWorkspaceMemoryFileForInspection(
  workspaceDir: string,
  resourceId: string,
  relativePath: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const binding = bindings.get(path.resolve(workspaceDir));
  const normalized = normalizeMemoryArtifactRelativePath(relativePath);
  if (!normalized || binding?.memoryResource.id !== resourceId || !binding.inspectMemoryFile) {
    throw new WorkspaceAccessUnavailableError("Workspace memory resource changed");
  }
  return binding.inspectMemoryFile(normalized, maxBytes);
}

export async function admitAgentWorkspaceMemoryResource(resourceId: string): Promise<void> {
  if (!(await prepareAgentWorkspaceMemoryResourceIdentity(resourceId))) {
    throw new WorkspaceAccessUnavailableError("Workspace memory resource is not declared");
  }
}

export async function prepareAgentWorkspaceMemoryResourceById(
  resourceId: string,
  fallbackWorkspaceDir: string,
) {
  await restoreMemoryResourceInventory();
  const resource = memoryResources.get(resourceId);
  if (!resource) {
    return (await prepareAgentWorkspaceMemoryResourceIdentity(resourceId))
      ? { workspaceDir: path.resolve(fallbackWorkspaceDir), resourceId, hostRoot: undefined }
      : undefined;
  }
  const matches = [...bindings].filter(([, binding]) => binding.memoryResource.id === resourceId);
  const selected = matches.find(([, binding]) => binding.active) ?? matches[0];
  const workspaceDir = selected?.[0] ?? resource.workspaceDir;
  await prepareMemoryResource(resource);
  return { workspaceDir, resourceId, hostRoot: resource.hostRoot };
}

export async function prepareAgentWorkspaceMemoryHostTargets(hostPath: string) {
  await restoreMemoryResourceInventory();
  const canonicalHostPath = resolveIdentityPathViaExistingAncestorSync(hostPath);
  for (const resource of memoryResources.values()) {
    if (
      [...resource.pendingHostRoots].some((root) => memoryHostRootsOverlap(root, canonicalHostPath))
    ) {
      await prepareMemoryResource(resource);
    }
  }
  const targets: Array<{
    workspaceDir: string;
    hostRoot: string;
    resourceId: string;
    relativePath: string;
  }> = [];
  const seen = new Set<string>();
  for (const { id, hostRoot } of memoryResources.values()) {
    if (!hostRoot) {
      continue;
    }
    const relative = path.relative(hostRoot, canonicalHostPath);
    if (path.isAbsolute(relative)) {
      continue;
    }
    const relativePath = normalizeMemoryArtifactRelativePath(relative.split(path.sep).join("/"));
    const targetKey = JSON.stringify([id, relativePath]);
    if (!relativePath || seen.has(targetKey)) {
      continue;
    }
    const resource = await prepareAgentWorkspaceMemoryResourceById(id, hostRoot);
    if (!resource) {
      continue;
    }
    seen.add(targetKey);
    targets.push({ workspaceDir: resource.workspaceDir, hostRoot, resourceId: id, relativePath });
  }
  return targets;
}

function retainMemoryHostRoot(hostRoot: string) {
  if (memoryHostRoots.has(hostRoot)) {
    return false;
  }
  memoryHostRoots.add(hostRoot);
  for (const resource of memoryResources.values()) {
    if (resource.hostRoot && memoryHostRootsOverlap(hostRoot, resource.hostRoot)) {
      resource.revision++;
    }
  }
  return true;
}

export async function prepareAgentWorkspaceMemoryLocalHostTargets(hostPath: string) {
  const canonicalHostPath = resolveIdentityPathViaExistingAncestorSync(hostPath);
  const owner = await import("../memory/memory-artifact-provenance-store.js");
  for (const root of await owner.findMemoryArtifactHostWorkspaceRoots(canonicalHostPath)) {
    retainMemoryHostRoot(root);
  }
  await prepareAgentWorkspaceMemoryHostTargets(canonicalHostPath);
  const roots = await owner.findMemoryArtifactHostWorkspaceRoots(canonicalHostPath);
  let changed = false;
  for (const root of roots) {
    changed = retainMemoryHostRoot(root) || changed;
  }
  if (changed) {
    await prepareAgentWorkspaceMemoryHostTargets(canonicalHostPath);
  }
  return roots.map((workspaceDir) => ({
    workspaceDir,
    relativePath: path.relative(workspaceDir, canonicalHostPath).split(path.sep).join("/"),
  }));
}

export async function prepareAgentWorkspaceMemoryHostResources(
  hostRoot: string,
  hostPath?: string,
): Promise<void> {
  await restoreMemoryResourceInventory();
  const canonicalHostRoot = resolveIdentityPathViaExistingAncestorSync(hostRoot);
  const target = hostPath
    ? resolveIdentityPathViaExistingAncestorSync(hostPath)
    : canonicalHostRoot;
  retainMemoryHostRoot(canonicalHostRoot);
  for (const resource of memoryResources.values()) {
    if (
      [resource.hostRoot, ...resource.pendingHostRoots].some(
        (root) => root && memoryHostRootsOverlap(target, root),
      )
    ) {
      await prepareMemoryResource(resource);
    }
  }
}

export function registerAgentWorkspaceAccess(
  workspaceDir: string,
  access: AgentWorkspaceAccess,
): () => void {
  const key = path.resolve(workspaceDir);
  const declared = bindings.get(key);
  const memoryResource = resolveMemoryResource(
    key,
    access.memoryResource ?? (declared?.declaration ? declared.memoryResource : undefined),
  );
  if (
    declared?.declaration &&
    (declared.memoryResource.id !== memoryResource.id ||
      (declared.memoryResource.hostRoot !== undefined &&
        memoryResource.hostRoot !== undefined &&
        declared.memoryResource.hostRoot !== memoryResource.hostRoot))
  ) {
    throw new Error("Workspace memory resource differs from its declaration");
  }
  if (bindings.get(key)?.active) {
    throw new Error(`Workspace access is already registered: ${key}`);
  }
  const memoryIdentityDeclared =
    access.memoryResource !== undefined || declared?.memoryIdentityDeclared === true;
  const binding: WorkspaceBinding = {
    active: true,
    ...createMemoryBinding(key, memoryResource, memoryIdentityDeclared),
  };
  const lifetime = new AbortController();
  const assertCurrent = () => assertBindingCurrent(key, binding);
  const guardCall =
    <Args extends unknown[], Result>(
      call: (...args: Args) => Promise<Result>,
      assertActive = assertCurrent,
    ) =>
    async (...args: Args): Promise<Result> => {
      assertActive();
      const result = await call(...args);
      assertActive();
      return result;
    };
  const guardFileCall = <Args extends unknown[], Result>(
    call: (...args: Args) => Promise<Result>,
    assertActive = assertCurrent,
  ) =>
    guardCall(async (...args: Args) => {
      if (memoryIdentityDeclared) {
        await admitAgentWorkspaceMemoryResource(memoryResource.id);
      }
      assertActive();
      return call(...args);
    }, assertActive);
  binding.inspectMemoryFile = guardCall(async (relativePath: string, maxBytes: number) => {
    const memoryFiles = access.memoryFiles;
    const maintenance = memoryFiles?.maintenance;
    if (!maintenance) {
      return access.bridge.readFile({ filePath: relativePath, maxBytes });
    }
    memoryFiles.assertCurrent();
    const content = await maintenance.readFile(path.join(key, relativePath));
    memoryFiles.assertCurrent();
    return content;
  });
  const bridge: AgentWorkspaceAccess["bridge"] = {
    readFile: guardFileCall((params) => access.bridge.readFile(params)),
    writeFile: guardFileCall((params) => access.bridge.writeFile(params)),
    stat: guardFileCall((params) => access.bridge.stat(params)),
  };
  const createFileExclusive = access.bridge.createFileExclusive?.bind(access.bridge);
  if (createFileExclusive) {
    bridge.createFileExclusive = guardFileCall(createFileExclusive);
  }
  const readFileWithSource = access.bridge.readFileWithSource?.bind(access.bridge);
  if (readFileWithSource) {
    bridge.readFileWithSource = guardFileCall(readFileWithSource);
  }
  const readDirectory = access.bridge.readDirectory?.bind(access.bridge);
  if (readDirectory) {
    bridge.readDirectory = guardFileCall(readDirectory);
  }
  const boundAccess: AgentWorkspaceAccess = {
    memoryResource: Object.freeze({ ...memoryResource }),
    bridge: Object.freeze(bridge),
  };
  const outboundMedia = access.outboundMedia;
  if (outboundMedia) {
    const readFile = outboundMedia.readFile.bind(outboundMedia);
    boundAccess.outboundMedia = Object.freeze({
      localRoots: Object.freeze([...outboundMedia.localRoots]),
      readFile: guardCall(readFile),
    });
  }
  const memoryFiles = access.memoryFiles;
  if (memoryFiles) {
    const assertMemoryCurrent = () => {
      assertCurrent();
      memoryFiles.assertCurrent();
    };
    const guardMemoryCall = <Args extends unknown[], Result>(
      call: (...args: Args) => Promise<Result>,
    ) => guardFileCall(call, assertMemoryCurrent);
    const maintenance = memoryFiles.maintenance;
    boundAccess.memoryFiles = Object.freeze<MemoryWorkspaceFiles>({
      assertCurrent: assertMemoryCurrent,
      ...(maintenance
        ? {
            maintenance: Object.freeze<NonNullable<MemoryWorkspaceFiles["maintenance"]>>({
              readFile: guardMemoryCall(maintenance.readFile.bind(maintenance)),
              stat: guardMemoryCall(maintenance.stat.bind(maintenance)),
              listDirectory: guardMemoryCall(maintenance.listDirectory.bind(maintenance)),
              mkdir: guardMemoryCall(maintenance.mkdir.bind(maintenance)),
              rename: guardMemoryCall(maintenance.rename.bind(maintenance)),
              resolveWritePath: guardMemoryCall(maintenance.resolveWritePath.bind(maintenance)),
              async commitContent(params) {
                assertMemoryCurrent();
                if (memoryIdentityDeclared) {
                  await admitAgentWorkspaceMemoryResource(memoryResource.id);
                }
                assertMemoryCurrent();
                await maintenance.commitContent(params);
                try {
                  assertMemoryCurrent();
                } catch (cause) {
                  throw Object.assign(
                    new WorkspaceAccessUnavailableError(
                      "Workspace access stopped after Memory write committed",
                      { cause },
                    ),
                    { publication: "committed" as const },
                  );
                }
              },
              resolveDreamsPath: guardMemoryCall(maintenance.resolveDreamsPath.bind(maintenance)),
              readDreams: guardMemoryCall(maintenance.readDreams.bind(maintenance)),
              writeDreams: guardMemoryCall(maintenance.writeDreams.bind(maintenance)),
              replaceReport: guardMemoryCall(maintenance.replaceReport.bind(maintenance)),
              appendCorpus: guardMemoryCall(maintenance.appendCorpus.bind(maintenance)),
            }),
          }
        : {}),
      listFiles: guardMemoryCall((...params) => memoryFiles.listFiles(...params)),
      inspectFile: guardMemoryCall((...params) => memoryFiles.inspectFile(...params)),
      readFile: guardMemoryCall((params) => memoryFiles.readFile(params)),
      readForIndexing: guardMemoryCall((filePath) => memoryFiles.readForIndexing(filePath)),
      buildMultimodalChunk: guardMemoryCall((entry) => memoryFiles.buildMultimodalChunk(entry)),
      async watch(request, onChange, signal) {
        assertMemoryCurrent();
        if (memoryIdentityDeclared) {
          await admitAgentWorkspaceMemoryResource(memoryResource.id);
        }
        assertMemoryCurrent();
        const active = AbortSignal.any([signal, lifetime.signal]);
        active.throwIfAborted();
        await memoryFiles.watch(
          request,
          (event) => {
            if (!active.aborted) {
              assertMemoryCurrent();
              onChange(event);
            }
          },
          active,
        );
      },
    });
  }
  const prepareTurnAttachments = access.prepareTurnAttachments?.bind(access);
  if (prepareTurnAttachments) {
    boundAccess.prepareTurnAttachments = async (turn, assertRunCurrent) => {
      const assertPreparationCurrent = () => {
        assertCurrent();
        turn.abortSignal?.throwIfAborted();
        assertRunCurrent();
      };
      assertPreparationCurrent();
      const note = await prepareTurnAttachments(turn, assertPreparationCurrent);
      assertPreparationCurrent();
      return note;
    };
  }
  const installSkillDependencies = access.installSkillDependencies?.bind(access);
  if (installSkillDependencies) {
    boundAccess.installSkillDependencies = guardCall(installSkillDependencies);
  }
  const loadSkills = access.loadSkills?.bind(access);
  if (loadSkills) {
    boundAccess.loadSkills = async (request) => {
      assertCurrent();
      let result: WorkspaceSkillSources;
      try {
        result = await loadSkills(request);
      } catch (cause) {
        throw new WorkspaceAccessUnavailableError("Remote workspace skill discovery failed", {
          cause,
        });
      }
      assertCurrent();
      return result;
    };
  }
  const watchSkills = access.watchSkills?.bind(access);
  if (watchSkills) {
    boundAccess.watchSkills = async (request, onChange, signal) => {
      assertCurrent();
      const active = AbortSignal.any([signal, lifetime.signal]);
      active.throwIfAborted();
      await watchSkills(
        request,
        (event) => {
          if (!active.aborted && binding.active && bindings.get(key) === binding) {
            onChange(event);
          }
        },
        active,
      );
    };
  }
  const skillResources = access.skillResources;
  if (skillResources) {
    boundAccess.skillResources = Object.freeze({
      async readInstructions(filePath, options) {
        assertCurrent();
        options.signal?.throwIfAborted();
        const result = await skillResources.readInstructions(filePath, options);
        assertCurrent();
        options.signal?.throwIfAborted();
        return result;
      },
      resolveExplicitSkill: guardCall((selection) =>
        skillResources.resolveExplicitSkill(selection),
      ),
      readSkillFiles: guardCall((skill, options) => skillResources.readSkillFiles(skill, options)),
    });
  }
  const applySkillRoot = access.applySkillRoot?.bind(access);
  if (applySkillRoot) {
    boundAccess.applySkillRoot = guardCall((params) =>
      applySkillRoot({
        ...params,
        beforeInstall: async (mode) => {
          assertCurrent();
          const decision = await params.beforeInstall?.(mode);
          assertCurrent();
          return decision;
        },
      }),
    );
  }
  const recordSkillSourceInstall = access.recordSkillSourceInstall?.bind(access);
  if (recordSkillSourceInstall) {
    boundAccess.recordSkillSourceInstall = guardCall(recordSkillSourceInstall);
  }
  const clawHubSkills = access.clawHubSkills;
  if (clawHubSkills) {
    boundAccess.clawHubSkills = Object.freeze({
      planClawHubSkillUninstall: guardCall((params) =>
        clawHubSkills.planClawHubSkillUninstall(params),
      ),
      applyClawHubSkillUninstall: guardCall((plan, options) =>
        clawHubSkills.applyClawHubSkillUninstall(plan, {
          ...options,
          beforePersistentApply() {
            assertCurrent();
            options.beforePersistentApply?.();
          },
          beforeRollback() {
            assertCurrent();
            options.beforeRollback?.();
          },
        }),
      ),
      resolveClawHubSkillVerificationTarget: guardCall((params) =>
        clawHubSkills.resolveClawHubSkillVerificationTarget(params),
      ),
      readClawHubSkillsLockfile: guardCall((params) =>
        clawHubSkills.readClawHubSkillsLockfile(params),
      ),
      resolveRequestedUpdateSlug: guardCall((params) =>
        clawHubSkills.resolveRequestedUpdateSlug(params),
      ),
      resolveTrackedUpdateTarget: guardCall((params) =>
        clawHubSkills.resolveTrackedUpdateTarget(params),
      ),
      guardTrackedSkillLocalState: guardCall((params) =>
        clawHubSkills.guardTrackedSkillLocalState(params),
      ),
      preflightSkillOwnerState: guardCall((params) =>
        clawHubSkills.preflightSkillOwnerState(params),
      ),
      assertClawHubSkillInstallState: guardCall((params) =>
        clawHubSkills.assertClawHubSkillInstallState(params),
      ),
      readInstalledClawHubSkillFiles: guardCall((params) =>
        clawHubSkills.readInstalledClawHubSkillFiles(params),
      ),
      recordClawHubSkillInstall: guardCall((params) =>
        clawHubSkills.recordClawHubSkillInstall(params),
      ),
    });
  }
  binding.access = Object.freeze(boundAccess);
  bindings.set(key, binding);
  return () => {
    binding.active = false;
    lifetime.abort();
  };
}

export async function prepareAgentWorkspaceMemoryResource(
  workspaceDir: string,
  expectedResourceId?: string,
) {
  if (
    expectedResourceId !== undefined &&
    bindings.get(path.resolve(workspaceDir))?.memoryResource.id !== expectedResourceId
  ) {
    return undefined;
  }
  const access = getAgentWorkspaceAccess(workspaceDir);
  if (!access) {
    return undefined;
  }
  const resourceId = access.memoryResource?.id;
  if (!resourceId) {
    throw new WorkspaceAccessUnavailableError("Workspace memory resource is unavailable");
  }
  await prepareMemoryResources(new Set([resourceId]));
  if (getAgentWorkspaceAccess(workspaceDir) !== access) {
    throw new WorkspaceAccessUnavailableError("Workspace access changed during memory preparation");
  }
  return { access, resourceId };
}

export function getAgentWorkspaceAccess(
  workspaceDir: string,
  capability?: keyof AgentWorkspaceAccess,
): AgentWorkspaceAccess | undefined {
  const key = path.resolve(workspaceDir);
  const binding = bindings.get(key);
  if (capability && binding?.access && !binding.access[capability]) {
    return undefined;
  }
  if (binding) {
    assertBindingCurrent(key, binding);
  }
  return binding?.access;
}

export function captureAgentWorkspaceOutboundMedia(
  workspaceDir: string,
): NonNullable<AgentWorkspaceAccess["outboundMedia"]> | undefined {
  const key = path.resolve(workspaceDir);
  const binding = bindings.get(key);
  if (!binding) {
    return undefined;
  }
  const media = binding.access?.outboundMedia;
  if (binding.access && !media) {
    return undefined;
  }
  return {
    localRoots: media?.localRoots ?? [],
    async readFile(filePath, maxBytes) {
      assertBindingCurrent(key, binding);
      if (!media) {
        throw new Error("Remote workspace attachment access is unavailable");
      }
      return await media.readFile(filePath, maxBytes);
    },
  };
}

export async function prepareAgentWorkspaceAttachments(params: {
  workspaceDir: string;
  turn: WorkspaceAttachmentTurn & { userTurnTranscriptRecorder?: UserTurnTranscriptRecorder };
  assertCurrent: () => void;
  localExecution?: LocalAttachmentExecutionContext;
  requirePreparation?: boolean;
}): Promise<string | undefined> {
  if (!params.turn.media?.length && !params.turn.userTurnTranscriptRecorder) {
    return undefined;
  }
  const workspaceKey = path.resolve(params.workspaceDir);
  const binding = bindings.get(workspaceKey);
  const remoteOwned = binding !== undefined;
  if (params.localExecution && remoteOwned && !params.requirePreparation) {
    return undefined;
  }
  const localExecution = remoteOwned ? undefined : params.localExecution;
  const access = params.requirePreparation
    ? binding?.access
    : getAgentWorkspaceAccess(params.workspaceDir, "prepareTurnAttachments");
  if (!access?.prepareTurnAttachments && !localExecution && !params.requirePreparation) {
    return undefined;
  }
  const signal = params.requirePreparation
    ? AbortSignal.any([
        AbortSignal.timeout(params.turn.timeoutMs),
        ...(params.turn.abortSignal ? [params.turn.abortSignal] : []),
      ])
    : params.turn.abortSignal;
  const deadline = performance.now() + params.turn.timeoutMs;
  const assertTurnCurrent = () => {
    signal?.throwIfAborted();
    params.assertCurrent();
  };
  const assertCurrent = () => {
    assertTurnCurrent();
    if (
      (params.requirePreparation && bindings.get(workspaceKey) !== binding) ||
      getAgentWorkspaceAccess(params.workspaceDir) !== access
    ) {
      throw new Error("Workspace access changed during attachment preparation");
    }
  };
  const assertFactsCurrent = params.requirePreparation ? assertTurnCurrent : assertCurrent;
  assertFactsCurrent();
  const recorder = params.turn.userTurnTranscriptRecorder;
  const message = (await recorder?.resolveMessage()) ?? recorder?.message;
  assertFactsCurrent();
  const facts = (message ? readPersistedMediaFacts(message) : undefined) ?? params.turn.media ?? [];
  const attachments = facts.filter((fact) => fact.path?.trim() || fact.url?.trim());
  if (!attachments.length) {
    return undefined;
  }
  assertCurrent();
  if (params.requirePreparation && !access?.prepareTurnAttachments && !localExecution) {
    throw new Error(
      "Workspace attachments require a registered attachment provider; configure one for this execution environment before retrying",
    );
  }
  const batches = params.requirePreparation ? attachments.map((fact) => [fact]) : [facts];
  const notes = new Set<string>();
  let noteChars = 0;
  for (const [index, media] of batches.entries()) {
    let note: string | undefined;
    if (access?.prepareTurnAttachments) {
      note = await access.prepareTurnAttachments(
        {
          config: params.turn.config,
          media,
          timeoutMs: params.requirePreparation
            ? Math.max(0, Math.ceil(deadline - performance.now()))
            : params.turn.timeoutMs,
          abortSignal: signal,
          ...(params.requirePreparation ? { requirePreparation: true } : {}),
        },
        assertCurrent,
      );
    } else if (localExecution) {
      const { prepareLocalWorkspaceAttachments } = await import("./workspace-attachments.local.js");
      note = await prepareLocalWorkspaceAttachments({
        media,
        execution: localExecution,
        assertCurrent,
      });
    }
    assertCurrent();
    if (!params.requirePreparation) {
      return note;
    }
    if (!note?.trim()) {
      throw new Error(
        `Workspace attachment ${index + 1} could not be prepared; check that every attachment is available to the registered attachment provider before retrying`,
      );
    }
    if (!notes.has(note)) {
      noteChars += note.length + (notes.size ? 1 : 0);
      if (localExecution && noteChars > localExecution.maxChars) {
        throw new Error("Prepared workspace attachment paths exceed the available context budget");
      }
      notes.add(note);
    }
  }
  return [...notes].join("\n");
}
