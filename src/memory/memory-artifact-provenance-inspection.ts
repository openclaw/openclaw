import fs from "node:fs/promises";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  getAgentWorkspaceAccess,
  inspectAgentWorkspaceMemoryInventory,
  readAgentWorkspaceMemoryFileForInspection,
  WorkspaceAccessUnavailableError,
} from "../agents/workspace-access.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../agents/workspace-bootstrap-read.js";
import { isMissingPathError } from "../infra/errors.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../infra/path-existence.js";
import { normalizeMemoryArtifactRelativePath } from "./memory-artifact-path.js";
import {
  listLegacyMemoryArtifactProvenance,
  memoryArtifactProvenanceForHash,
  normalizeStoredProvenance,
  openMemoryArtifactProvenanceStore,
  readLegacyMemoryArtifactProvenance,
  readMemoryArtifactHostRecoverySequence,
  resourceWorkspaceKey,
  toPublicProvenance,
  type MemoryArtifactProvenanceObservation,
} from "./memory-artifact-provenance-store.js";

type Resource = { workspaceDir: string; resourceId?: string | null };
type Inventory = Awaited<ReturnType<typeof inspectAgentWorkspaceMemoryInventory>>;
type Source = {
  workspaceKey: string;
  resourceId: string | null;
  root?: string;
  recoveryRoot?: string;
  legacy?: true;
  own?: true;
  fallback?: true;
};

function relativeMemoryPath(root: string, target: string) {
  const relative = path.relative(root, target);
  return path.isAbsolute(relative)
    ? undefined
    : normalizeMemoryArtifactRelativePath(relative.split(path.sep).join("/"));
}

function rootsOverlap(left: string, right: string) {
  const inside = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
  };
  return inside(left, right) || inside(right, left);
}

function inspectionSources(params: Resource, inventory: Inventory, targetPath?: string) {
  const resourceId =
    params.resourceId === undefined
      ? (getAgentWorkspaceAccess(params.workspaceDir)?.memoryResource?.id ?? null)
      : params.resourceId;
  const resource = inventory.resources.find((candidate) => candidate.resourceId === resourceId);
  if (resourceId !== null && !resource) {
    throw new WorkspaceAccessUnavailableError("Workspace memory resource changed");
  }
  const root =
    resourceId === null
      ? resolveIdentityPathViaExistingAncestorSync(params.workspaceDir)
      : resource?.hostRoot;
  const hostPath =
    root && targetPath
      ? resolveIdentityPathViaExistingAncestorSync(path.join(root, targetPath))
      : undefined;
  const relevant = (candidate: string) =>
    Boolean(
      (root && rootsOverlap(root, candidate)) ||
      (hostPath && relativeMemoryPath(candidate, hostPath)),
    );
  const sources: Source[] = [
    {
      workspaceKey: resourceWorkspaceKey(params.workspaceDir, resourceId),
      resourceId,
      root,
      recoveryRoot: resource?.previousHostRoot ?? root,
      own: true,
    },
  ];
  const addLegacy = (candidate: Inventory["resources"][number], fallback = false) => {
    for (const workspaceKey of candidate.legacyWorkspaceKeys) {
      sources.push({
        workspaceKey,
        resourceId: null,
        root: candidate.hostRoot,
        recoveryRoot: candidate.hostRoot,
        legacy: true,
        ...(fallback ? { fallback: true as const } : {}),
      });
    }
  };
  if (resource) {
    addLegacy(resource, true);
  }
  if (root) {
    const roots = new Set([
      root,
      ...(hostPath ? [path.dirname(hostPath)] : []),
      ...inventory.localRoots.filter(relevant),
    ]);
    for (const candidate of inventory.resources) {
      if (!candidate.hostRoot || !relevant(candidate.hostRoot)) {
        continue;
      }
      roots.add(candidate.hostRoot);
      if (candidate.resourceId !== resourceId) {
        sources.push({
          workspaceKey: resourceWorkspaceKey("", candidate.resourceId),
          resourceId: candidate.resourceId,
          root: candidate.hostRoot,
          recoveryRoot: candidate.previousHostRoot ?? candidate.hostRoot,
        });
        addLegacy(candidate);
      }
    }
    const localRoots = new Set(roots);
    for (const known of roots) {
      for (let ancestor = path.dirname(known); ; ancestor = path.dirname(ancestor)) {
        localRoots.add(ancestor);
        if (path.dirname(ancestor) === ancestor) {
          break;
        }
      }
    }
    for (const localRoot of localRoots) {
      if (relevant(localRoot)) {
        sources.push({
          workspaceKey: resourceWorkspaceKey(localRoot, null),
          resourceId: null,
          root: localRoot,
          recoveryRoot: localRoot,
        });
      }
    }
  }
  const seen = new Set<string>();
  return {
    resourceId,
    root,
    hostPath,
    sources: sources.filter((source) => {
      const key = JSON.stringify([
        source.workspaceKey,
        source.resourceId,
        source.root,
        source.recoveryRoot,
        source.legacy,
        source.own,
        source.fallback,
      ]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    }),
  };
}

async function inspect(
  params: Resource & { relativePath: string; fileHash?: string },
  inventory: Inventory,
): Promise<MemoryArtifactProvenanceObservation | undefined> {
  const relativePath = normalizeMemoryArtifactRelativePath(params.relativePath);
  if (!relativePath) {
    return undefined;
  }
  const { resourceId, root, hostPath, sources } = inspectionSources(
    params,
    inventory,
    relativePath,
  );
  const currentHash =
    params.fileHash ??
    (await (
      root
        ? fs.readFile(path.join(root, relativePath))
        : resourceId !== null
          ? readAgentWorkspaceMemoryFileForInspection(
              params.workspaceDir,
              resourceId,
              relativePath,
              MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES,
            )
          : Promise.reject(new WorkspaceAccessUnavailableError("Workspace memory resource changed"))
    ).then(sha256Hex, (error: unknown) => (isMissingPathError(error) ? null : undefined)));
  let selected: MemoryArtifactProvenanceObservation | undefined;
  for (const source of sources) {
    if (!source.own && currentHash === null) {
      continue;
    }
    const paths = new Set([
      ...(source.own || source.fallback ? [relativePath] : []),
      ...(source.root && root
        ? [relativeMemoryPath(source.root, path.join(root, relativePath))]
        : []),
      ...(source.root && hostPath ? [relativeMemoryPath(source.root, hostPath)] : []),
    ]);
    for (const sourcePath of paths) {
      if (!sourcePath) {
        continue;
      }
      const stored = normalizeStoredProvenance(
        await (source.legacy
          ? readLegacyMemoryArtifactProvenance(source.workspaceKey, sourcePath)
          : openMemoryArtifactProvenanceStore(source.resourceId).lookup(
              `${source.workspaceKey}:${sha256Hex(sourcePath)}`,
            )),
        { workspaceKey: source.workspaceKey, relativePath: sourcePath },
      );
      if (!stored) {
        continue;
      }
      const recovery = source.recoveryRoot
        ? await readMemoryArtifactHostRecoverySequence(path.join(source.recoveryRoot, sourcePath))
        : -1;
      const candidate = memoryArtifactProvenanceForHash(stored, currentHash, recovery);
      if (
        candidate &&
        ((source.own && !selected) ||
          (source.fallback && !selected) ||
          (candidate.originClass === "untrusted" &&
            (selected?.originClass !== "untrusted" ||
              (candidate.quarantineMatchScope === "path" &&
                selected.quarantineMatchScope !== "path"))))
      ) {
        selected = candidate;
      }
    }
  }
  return selected;
}

export async function inspectMemoryArtifactProvenance(
  params: Resource & { relativePath: string; fileHash?: string },
) {
  return inspect(params, await inspectAgentWorkspaceMemoryInventory());
}

export async function listMemoryArtifactProvenanceForInspection(params: Resource) {
  const inventory = await inspectAgentWorkspaceMemoryInventory();
  const { root, sources } = inspectionSources(params, inventory);
  const paths = new Map<string, number>();
  for (const source of sources) {
    const entries = await (source.legacy
      ? listLegacyMemoryArtifactProvenance(source.workspaceKey)
      : openMemoryArtifactProvenanceStore(source.resourceId).entriesInKeyRange({
          keyStartInclusive: `${source.workspaceKey}:`,
          keyEndExclusive: `${source.workspaceKey};`,
          limit: Number.MAX_SAFE_INTEGER,
          order: "asc",
        }));
    for (const entry of entries) {
      const stored = normalizeStoredProvenance(entry.value, {
        workspaceKey: source.workspaceKey,
        relativePath: entry.value.relativePath,
      });
      const relativePath =
        stored && root && source.root
          ? relativeMemoryPath(root, path.join(source.root, stored.relativePath))
          : stored?.relativePath;
      if (relativePath && !paths.has(relativePath)) {
        paths.set(relativePath, entry.createdAt);
      }
    }
  }
  const selected = [];
  for (const [relativePath] of [...paths].toSorted((left, right) => left[1] - right[1])) {
    const provenance = await inspect({ ...params, relativePath }, inventory);
    if (provenance) {
      selected.push({ relativePath, provenance: toPublicProvenance(provenance) });
    }
  }
  return selected;
}
