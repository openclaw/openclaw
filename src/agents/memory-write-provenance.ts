import fs from "node:fs/promises";
import path from "node:path";
import { isMissingPathError, readErrorCause } from "../infra/errors.js";
import { resolveFilesystemPathPair } from "../infra/fs-safe-filesystem-worker.js";
import { logWarn } from "../logger.js";
import {
  createMemoryArtifactRemovalContext,
  normalizeMemoryArtifactRelativePath,
  prepareMemoryArtifactProvenanceRemoval,
  prepareMemoryArtifactProvenanceAbsence,
  reserveMemoryArtifactWriteProvenance,
  prepareMemoryArtifactMutation,
} from "../memory/memory-artifact-provenance.js";
import type { SandboxFsBridge } from "./sandbox/fs-bridge.types.js";
import {
  prepareAgentWorkspaceMemoryHostTargets,
  prepareAgentWorkspaceMemoryHostResources,
  prepareAgentWorkspaceMemoryLocalHostTargets,
  prepareAgentWorkspaceMemoryResourceById,
  WorkspaceAccessUnavailableError,
} from "./workspace-access.js";

export type MemoryWriteProvenanceObserver = {
  classifies: (absolutePath: string) => Promise<boolean>;
  write: (params: {
    absolutePath: string;
    contentBefore: string;
    contentAfter: string;
    commit: () => Promise<void>;
  }) => Promise<void>;
  remove: (params: {
    absolutePath: string;
    contentBefore: string;
    commit: () => Promise<void>;
  }) => Promise<void>;
};

type ProvenanceWriteOperations = {
  readFile: (absolutePath: string, signal?: AbortSignal) => Promise<Buffer | string>;
  writeFile: (absolutePath: string, content: string, signal?: AbortSignal) => Promise<void>;
  remove?: (absolutePath: string) => Promise<void>;
};

type MemoryArtifactMutationTarget = {
  relativePath: string;
  workspaceDir: string;
  resourceId: string | null;
  readContent: () => Promise<Buffer | undefined>;
};

export function withMemoryWriteProvenance<T extends ProvenanceWriteOperations>(
  operations: T,
  observer: MemoryWriteProvenanceObserver | undefined,
): T {
  if (!observer) {
    return operations;
  }
  const readContentBefore = (absolutePath: string, signal?: AbortSignal) =>
    operations
      .readFile(absolutePath, signal)
      .then((value) => (Buffer.isBuffer(value) ? value.toString("utf8") : value))
      .catch((error: unknown) => {
        if (!isMissingPathError(error) && !isMissingPathError(readErrorCause(error))) {
          throw error;
        }
        return "";
      });
  const remove = operations.remove;
  return {
    ...operations,
    writeFile: async (absolutePath: string, content: string, signal?: AbortSignal) => {
      const commit = () => {
        signal?.throwIfAborted();
        return operations.writeFile(absolutePath, content, signal);
      };
      if (!(await observer.classifies(absolutePath))) {
        await commit();
        return;
      }
      await observer.write({
        absolutePath,
        contentBefore: await readContentBefore(absolutePath, signal),
        contentAfter: content,
        commit,
      });
    },
    ...(remove
      ? {
          remove: async (absolutePath: string) => {
            const commit = () => remove(absolutePath);
            if (!(await observer.classifies(absolutePath))) {
              await commit();
              return;
            }
            await observer.remove({
              absolutePath,
              contentBefore: await readContentBefore(absolutePath),
              commit,
            });
          },
        }
      : {}),
  } as T;
}

function resolveMemoryRelativePath(root: string, absolutePath: string): string | undefined {
  const relativePath = path.relative(root, absolutePath);
  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath === ".." ||
    relativePath.startsWith(`..${path.sep}`)
  ) {
    return undefined;
  }
  return normalizeMemoryArtifactRelativePath(relativePath.replaceAll(path.sep, "/"));
}

function hasMemoryArtifactSuffix(absolutePath: string): boolean {
  const segments = absolutePath.split(path.sep);
  return segments.some((_, index) =>
    Boolean(normalizeMemoryArtifactRelativePath(segments.slice(index).join("/"))),
  );
}

export function createMemoryWriteProvenanceObserver(params: {
  mutationRoot: string;
  workspaceDir: string;
  resolveHostPath?: (filePath: string) => string | undefined | Promise<string | undefined>;
  resolveMemoryResource?: (
    filePath: string,
  ) => ReturnType<NonNullable<SandboxFsBridge["resolveMemoryResource"]>>;
  readMutationContent?: (filePath: string) => Promise<Buffer>;
  withMutation?: (operation: () => Promise<void>) => Promise<void>;
  resolveOriginClass: () => "agent" | "untrusted";
  sessionId?: string;
  sessionKey?: string;
  now?: () => number;
}): MemoryWriteProvenanceObserver {
  const now = params.now ?? Date.now;
  const resolveHostPath = params.resolveHostPath;
  const resolveAddress = async (absolutePath: string) => {
    const [mutationRoot, hostPath] = resolveHostPath
      ? await Promise.all([resolveHostPath(params.mutationRoot), resolveHostPath(absolutePath)])
      : [params.mutationRoot, absolutePath];
    if (hostPath === undefined) {
      return undefined;
    }
    const [root, target] = await resolveFilesystemPathPair([mutationRoot ?? hostPath, hostPath]);
    const relativePath =
      mutationRoot === undefined ? undefined : resolveMemoryRelativePath(root, target);
    return {
      relativePath,
      hostPath: target,
      workspaceDir: root,
    };
  };
  const readHostContent = async (hostPath: string) => {
    try {
      return await fs.readFile(hostPath);
    } catch (error) {
      if (!isMissingPathError(error) && !isMissingPathError(readErrorCause(error))) {
        throw error;
      }
      return undefined;
    }
  };
  const resolveTargets = async (absolutePath: string) => {
    const host = await resolveAddress(absolutePath);
    if (host?.relativePath) {
      await prepareAgentWorkspaceMemoryHostResources(host.workspaceDir, host.hostPath);
    }
    const targets: MemoryArtifactMutationTarget[] = host?.relativePath
      ? [
          {
            ...host,
            relativePath: host.relativePath,
            resourceId: null,
            readContent: () => readHostContent(host.hostPath),
          },
        ]
      : [];
    const addHostTargets = async (hostPath: string) => {
      for (const target of await prepareAgentWorkspaceMemoryLocalHostTargets(hostPath)) {
        if (
          !targets.some(
            (current) =>
              current.resourceId === null &&
              current.workspaceDir === target.workspaceDir &&
              current.relativePath === target.relativePath,
          )
        ) {
          targets.push({
            ...target,
            resourceId: null,
            readContent: () => readHostContent(hostPath),
          });
        }
      }
      for (const target of await prepareAgentWorkspaceMemoryHostTargets(hostPath)) {
        if (
          !targets.some(
            (current) =>
              current.resourceId === null &&
              current.workspaceDir === target.hostRoot &&
              current.relativePath === target.relativePath,
          )
        ) {
          targets.push({
            workspaceDir: target.hostRoot,
            resourceId: null,
            relativePath: target.relativePath,
            readContent: () => readHostContent(hostPath),
          });
        }
        if (
          !targets.some(
            (current) =>
              current.resourceId === target.resourceId &&
              current.relativePath === target.relativePath,
          )
        ) {
          targets.push({ ...target, readContent: () => readHostContent(hostPath) });
        }
      }
    };
    if (host && hasMemoryArtifactSuffix(host.hostPath)) {
      await addHostTargets(host.hostPath);
    }
    if (!params.resolveMemoryResource) {
      return targets;
    }
    const identified = await params.resolveMemoryResource(absolutePath);
    if (!identified || identified.version !== 1) {
      return targets;
    }
    const relativePath = normalizeMemoryArtifactRelativePath(identified.relativePath);
    if (!relativePath) {
      return targets;
    }
    const resource = await prepareAgentWorkspaceMemoryResourceById(
      identified.id,
      params.workspaceDir,
    );
    if (!resource) {
      throw new WorkspaceAccessUnavailableError(
        "Canonical workspace memory resource is not admitted; start its workspace provider first",
      );
    }
    const { resourceId, workspaceDir } = resource;
    if (resource.hostRoot) {
      const [, hostPath] = await resolveFilesystemPathPair([
        resource.hostRoot,
        path.join(resource.hostRoot, relativePath),
      ]);
      const hostRelativePath = resolveMemoryRelativePath(resource.hostRoot, hostPath);
      if (
        hostRelativePath &&
        !targets.some(
          (target) =>
            target.resourceId === null &&
            target.workspaceDir === resource.hostRoot &&
            target.relativePath === hostRelativePath,
        )
      ) {
        targets.push({
          workspaceDir: resource.hostRoot,
          resourceId: null,
          relativePath: hostRelativePath,
          readContent: () => readHostContent(hostPath),
        });
      }
      await addHostTargets(hostPath);
    }
    if (
      targets.some(
        (target) => target.resourceId === resourceId && target.relativePath === relativePath,
      )
    ) {
      return targets;
    }
    const readMutationContent = params.readMutationContent;
    if (!readMutationContent) {
      throw new Error("Memory resource mutation reader is unavailable");
    }
    targets.push({
      relativePath,
      workspaceDir,
      resourceId,
      readContent: async () => {
        try {
          return await readMutationContent(absolutePath);
        } catch (error) {
          if (!isMissingPathError(error) && !isMissingPathError(readErrorCause(error))) {
            throw error;
          }
          return undefined;
        }
      },
    });
    return targets;
  };
  const settleAll = async (operations: Array<Promise<unknown>>) => {
    const results = await Promise.allSettled(operations);
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) {
      throw new AggregateError(errors, "Memory provenance settlement failed");
    }
  };
  const observer: MemoryWriteProvenanceObserver = {
    classifies: async (absolutePath) => (await resolveTargets(absolutePath)).length > 0,
    write: async ({ absolutePath, contentAfter, commit }) => {
      const targets = await resolveTargets(absolutePath);
      const address = targets[0];
      if (!address) {
        await commit();
        return;
      }
      await (
        await prepareMemoryArtifactMutation(targets)
      )(async () => {
        const reservations: Array<{
          target: (typeof targets)[number];
          before: Buffer | undefined;
          reservation: Awaited<ReturnType<typeof reserveMemoryArtifactWriteProvenance>>;
        }> = [];
        const absenceContext = createMemoryArtifactRemovalContext();
        try {
          for (const target of targets) {
            const recoverAbsent = await prepareMemoryArtifactProvenanceAbsence(
              target,
              absenceContext,
            );
            const before = await target.readContent();
            if (before === undefined) {
              await recoverAbsent?.();
            }
            const reservation = await reserveMemoryArtifactWriteProvenance({
              workspaceDir: target.workspaceDir,
              resourceId: target.resourceId,
              relativePath: target.relativePath,
              contentBefore: before ?? new Uint8Array(),
              contentBeforeExists: before !== undefined,
              contentAfter,
              originClass: params.resolveOriginClass(),
              observedAt: now(),
              sessionId: params.sessionId,
              sessionKey: params.sessionKey,
            });
            reservations.push({ target, before, reservation });
          }
        } catch (error) {
          await settleAll(
            reservations.map(({ reservation }) => Promise.resolve(reservation?.rollback())),
          );
          throw error;
        }
        try {
          await commit();
        } finally {
          await settleAll(
            reservations.map(async ({ target, before, reservation }) => {
              const after = await target.readContent();
              if (after && !before?.equals(after)) {
                await reservation?.commit(after);
              } else {
                await reservation?.rollback();
              }
            }),
          );
        }
      });
    },
    remove: async ({ absolutePath, contentBefore, commit }) => {
      const targets = await resolveTargets(absolutePath);
      if (targets.length === 0) {
        await commit();
        return;
      }
      await (
        await prepareMemoryArtifactMutation(targets)
      )(async () => {
        const observe =
          Boolean(resolveHostPath) || targets.some((target) => target.resourceId !== null);
        const removalContext = createMemoryArtifactRemovalContext();
        const observed = await Promise.all(
          targets.map(async (target) => {
            const before = observe ? await target.readContent() : contentBefore;
            return {
              target,
              before,
              clear:
                before === undefined
                  ? undefined
                  : await prepareMemoryArtifactProvenanceRemoval(
                      {
                        workspaceDir: target.workspaceDir,
                        resourceId: target.resourceId,
                        relativePath: target.relativePath,
                        contentBefore: before,
                      },
                      removalContext,
                    ),
            };
          }),
        );
        let committed = false;
        try {
          await commit();
          committed = true;
        } finally {
          await settleAll(
            observed.map(async ({ target, before, clear }) => {
              const removed = observe
                ? before !== undefined && (await target.readContent()) === undefined
                : committed;
              if (!removed || before === undefined) {
                return;
              }
              const { relativePath } = target;
              try {
                await clear?.();
              } catch (error) {
                logWarn(`memory provenance cleanup failed for ${relativePath}: ${String(error)}`);
              }
            }),
          );
        }
      });
    },
  };
  const withMutation = params.withMutation;
  return withMutation
    ? {
        classifies: observer.classifies,
        write: (input) => withMutation(() => observer.write(input)),
        remove: (input) => withMutation(() => observer.remove(input)),
      }
    : observer;
}
