import { isDeepStrictEqual } from "node:util";
import {
  resolveSandboxWorkspaceAdmissionConfig,
  resolveSandboxWorkspaceMountConfigForAgent,
} from "../agents/sandbox/config.js";
import { SANDBOX_AGENT_WORKSPACE_MOUNT } from "../agents/sandbox/constants.js";
import {
  SandboxWorkspaceRecoveryError,
  toSandboxProvisioningError,
} from "../agents/sandbox/provisioning-error.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveSandboxSession } from "../agents/sandbox/session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
import { getAgentWorkspaceAccess } from "../agents/workspace-access.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  SessionFileWorkspaceChangedError,
  SessionMutationAuthorizationChangedError,
  sessionMutationForbiddenError,
} from "./session-mutation-authorization-error.js";
import {
  isUnscopedSessionHostWorkspace,
  resolveSessionWorkspaceRoots,
} from "./session-workspace-roots.js";

export type SessionFileSandboxWorkspace = {
  hostRoot: string;
  containerRoot: string;
  runtimeWorkspaceDir: string;
  previousHostRoot?: string;
};

export async function prepareSessionFileWorkspace(
  cfg: OpenClawConfig,
  agentId: string,
  sessionKey: string,
  entry: Partial<InternalSessionEntry>,
  message?: { entryId: string; storePath: string },
) {
  const policy = (config: OpenClawConfig, current: Partial<InternalSessionEntry>) => ({
    roots: resolveSessionWorkspaceRoots(config, agentId, current),
    runtime: resolveSandboxRuntimeStatus({
      cfg: config,
      agentId,
      sessionKey,
      preparedSessionEntry: current,
    }),
    sandbox: resolveSandboxWorkspaceMountConfigForAgent(config, agentId, { includeBrowser: false }),
    librarySelections: current.skillsSnapshot?.librarySelections ?? [],
    worktreeId: current.worktree?.id,
  });
  const selection = (value: ReturnType<typeof policy>) => ({
    roots: value.roots,
    agentId: value.runtime.agentId,
    sandboxed: value.runtime.sandboxed,
    sandboxRequired: value.runtime.sandboxRequired,
    isolationSubject: value.runtime.isolationSubject,
    effectiveAccess: value.runtime.workspaceAccess,
    backend: value.sandbox.backend,
    scope: value.sandbox.scope,
    workspaceAccess: value.sandbox.workspaceAccess,
    workspaceRoot: value.sandbox.workspaceRoot,
    workdir: value.sandbox.docker.workdir,
    binds: value.sandbox.docker.binds,
    tmpfs: value.sandbox.docker.tmpfs,
    librarySelections: value.librarySelections,
    worktreeId: value.worktreeId,
  });
  const prior =
    entry.priorWorkspace?.worktreeId === entry.worktree?.id ? entry.priorWorkspace : undefined;
  let historical = false;
  if (message && prior && entry.sessionId) {
    const { anchors } = await readSessionTranscriptAnchorsAsync(
      {
        agentId,
        sessionKey,
        sessionId: entry.sessionId,
        storePath: message.storePath,
      },
      { entryIds: [message.entryId] },
    );
    const anchor = anchors[0];
    if (!anchor) {
      throw sessionMutationForbiddenError(
        "This message is no longer in the conversation; reload the conversation to open its files.",
      );
    }
    if (
      prior.sessionId === entry.sessionId &&
      prior.through.maxSeq !== null &&
      anchor.generation !== prior.through.generation
    ) {
      throw sessionMutationForbiddenError(
        "This message's file links are no longer available; open the file from this conversation's file list.",
      );
    }
    historical =
      prior.sessionId === entry.sessionId &&
      anchor.generation === prior.through.generation &&
      prior.through.maxSeq !== null &&
      anchor.rawSeq <= prior.through.maxSeq;
  }
  const sourceEntry = (current: Partial<InternalSessionEntry>) =>
    historical && prior
      ? {
          ...current,
          worktree: undefined,
          sessionRoot: prior.workspaceDir,
          spawnedCwd: undefined,
          spawnedWorkspaceDir: prior.workspaceDir,
        }
      : current;
  const selectedEntry = sourceEntry(entry);
  const selected = policy(cfg, selectedEntry);
  const expected = structuredClone(selection(selected));
  const expectedCurrent = historical ? structuredClone(selection(policy(cfg, entry))) : expected;
  let roots = selected.roots;
  const localSandbox = Boolean(
    roots.root &&
    !selectedEntry.repositoryWorkspaceId &&
    !selectedEntry.execNode &&
    selected.runtime.sandboxed &&
    (selected.sandbox.backend === "docker" || selected.sandbox.backend === "podman"),
  );
  const sandbox =
    roots.root &&
    !selectedEntry.repositoryWorkspaceId &&
    !selectedEntry.worktree?.id &&
    selected.runtime.sandboxed &&
    (localSandbox || selected.sandbox.scope === "shared")
      ? await resolveSandboxSession({
          config: cfg,
          agentId,
          sessionKey,
          skillsSnapshot: selectedEntry.skillsSnapshot,
          preparedRuntimeStatus: selected.runtime,
        })
      : null;
  const layout =
    localSandbox && sandbox
      ? resolveSandboxWorkspaceLayoutPaths({
          cfg: sandbox.cfg,
          rawSessionKey: sandbox.rawSessionKey,
          agentId: sandbox.runtime.agentId,
          isolationSubject: sandbox.runtime.isolationSubject,
          workspaceDir: roots.diffCwd,
        })
      : undefined;
  let previousHostRoot: string | undefined;
  if (
    roots.root &&
    !selectedEntry.worktree?.id &&
    !selectedEntry.repositoryWorkspaceId &&
    !selectedEntry.execNode &&
    selected.runtime.sandboxed &&
    (selected.runtime.sandboxRequired
      ? selected.runtime.workspaceAccess
      : selected.sandbox.workspaceAccess) === "none"
  ) {
    const root = layout?.workspaceDir;
    roots = { ...roots, root, spawnedCwd: undefined, diffCwd: undefined, readScope: "root" };
    if (layout?.scopeKey === "shared") {
      previousHostRoot = layout.workspaceRoot;
    }
  }
  if (
    historical &&
    roots.root !== prior?.fileRoot &&
    (!previousHostRoot || previousHostRoot !== prior?.fileRoot)
  ) {
    throw sessionMutationForbiddenError(
      "The original file source is no longer admitted by this conversation's policy.",
    );
  }
  let sandboxWorkspace: SessionFileSandboxWorkspace | undefined;
  if (localSandbox && roots.root) {
    if (selectedEntry.worktree?.id) {
      sandboxWorkspace = {
        hostRoot: roots.root,
        containerRoot: selected.sandbox.docker.workdir,
        runtimeWorkspaceDir: roots.root,
      };
    } else if (sandbox && layout) {
      const readOnlyAgent = sandbox.cfg.workspaceAccess === "ro";
      sandboxWorkspace = {
        hostRoot: readOnlyAgent ? layout.agentWorkspaceDir : layout.workspaceDir,
        containerRoot: readOnlyAgent ? SANDBOX_AGENT_WORKSPACE_MOUNT : sandbox.cfg.docker.workdir,
        runtimeWorkspaceDir: layout.workspaceDir,
        previousHostRoot,
      };
    }
  }
  const sandboxedFileRoot =
    selected.runtime.sandboxed && !selectedEntry.repositoryWorkspaceId ? roots.root : undefined;
  return {
    ...roots,
    sandboxWorkspace,
    historical,
    prepareFiles: sandboxedFileRoot
      ? async (assertCurrent: () => void, administrator = false, access?: "read" | "diff") => {
          if (
            !selectedEntry.worktree?.id &&
            access !== "diff" &&
            sandboxedFileRoot !== layout?.sandboxWorkspaceDir &&
            getAgentWorkspaceAccess(sandboxedFileRoot)
          ) {
            return undefined;
          }
          try {
            const { prepareSandboxWorkspaceAdmission } =
              await import("../agents/sandbox/registry-lifecycle.js");
            await prepareSandboxWorkspaceAdmission(
              resolveSandboxWorkspaceAdmissionConfig(cfg, selected.sandbox.backend),
              assertCurrent,
              undefined,
              sandbox?.cfg.scope === "shared" && !sandbox.runtime.isolationSubject
                ? "shared"
                : "private",
            );
            if (sandbox && layout && sandbox.cfg.workspaceAccess !== "rw") {
              const { prepareManagedSandboxWorkspaceDirectory } =
                await import("../agents/sandbox/workspace-layout.js");
              const prepared = await prepareManagedSandboxWorkspaceDirectory({
                rootDir: layout.workspaceRoot,
                workspaceDir: layout.sandboxWorkspaceDir,
                create: layout.scopeKey === "shared" && sandbox.cfg.workspaceAccess === "none",
                fileAccess:
                  roots.root === layout.sandboxWorkspaceDir
                    ? access === "read"
                      ? "read"
                      : "reuse"
                    : "layout",
                guard: { assertHost: assertCurrent, beforeLegacyApply: assertCurrent },
                ...(layout.scopeKey === "shared"
                  ? {
                      shared: {
                        config: cfg,
                        agentWorkspaceDir: layout.agentWorkspaceDir,
                        sandbox: sandbox.cfg,
                      },
                    }
                  : {}),
              });
              if (access === "read" && roots.root === layout.sandboxWorkspaceDir) {
                return prepared ?? null;
              }
            }
            return undefined;
          } catch (error) {
            if (error instanceof SessionMutationAuthorizationChangedError) {
              throw error;
            }
            assertCurrent();
            if (administrator) {
              throw toSandboxProvisioningError(
                error instanceof SandboxWorkspaceRecoveryError ? error.administratorError : error,
                selected.sandbox.backend,
              );
            }
            throw error instanceof SandboxWorkspaceRecoveryError
              ? error
              : new SandboxWorkspaceRecoveryError(error);
          }
        }
      : undefined,
    unscopedHostRoot: isUnscopedSessionHostWorkspace(
      { cfg, agentId, sessionKey, entry: selectedEntry },
      { root: roots.root, sandboxed: selected.runtime.sandboxed },
    ),
    assertCurrent(config: OpenClawConfig, current: Partial<InternalSessionEntry>) {
      if (
        !isDeepStrictEqual(expectedCurrent, selection(policy(config, current))) ||
        !isDeepStrictEqual(entry.priorWorkspace, current.priorWorkspace) ||
        (historical &&
          !isDeepStrictEqual(expected, selection(policy(config, sourceEntry(current)))))
      ) {
        throw new SessionFileWorkspaceChangedError();
      }
    },
  };
}
