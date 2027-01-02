import { isDeepStrictEqual } from "node:util";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { SANDBOX_AGENT_WORKSPACE_MOUNT } from "../agents/sandbox/constants.js";
import { sharedSandboxSourcesOverlapPrivateRoots } from "../agents/sandbox/mount-plan.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveSandboxSession } from "../agents/sandbox/session-selection.js";
import {
  legacySharedWorkspaceRoot,
  resolveSandboxWorkspaceLayoutPaths,
} from "../agents/sandbox/shared.js";
import { resolveSandboxWorkspaceRefusal } from "../agents/sandbox/workspace-layout.js";
import { listAgentWorkspaceDirs } from "../agents/workspace-dirs.js";
import { readSessionTranscriptAnchorsAsync } from "../config/sessions/session-transcript-anchor-read.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  SessionFileWorkspaceChangedError,
  sessionMutationForbiddenError,
} from "./session-mutation-authorization-error.js";
import {
  isUnscopedSessionHostWorkspace,
  resolveSessionWorkspaceRoots,
} from "./session-workspace-roots.js";

export type SessionFileSandboxWorkspace = {
  hostRoot: string;
  legacyHostRoot?: string;
  containerRoot: string;
  runtimeWorkspaceDir: string;
};

export async function prepareSessionFileWorkspace(
  cfg: OpenClawConfig,
  agentId: string,
  sessionKey: string,
  entry: Partial<InternalSessionEntry>,
  message?: { entryId: string; storePath: string },
) {
  const policy = (config: OpenClawConfig, current: Partial<InternalSessionEntry>) => ({
    config,
    roots: resolveSessionWorkspaceRoots(config, agentId, current),
    runtime: resolveSandboxRuntimeStatus({
      cfg: config,
      agentId,
      sessionKey,
      preparedSessionEntry: current,
    }),
    sandbox: resolveSandboxConfigForAgent(config, agentId),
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
    additionalWorkspaceRoots: value.sandbox.additionalWorkspaceRoots,
    agentWorkspaces:
      value.sandbox.scope === "shared" && value.sandbox.workspaceAccess === "none"
        ? listAgentWorkspaceDirs(value.config)
        : undefined,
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
    localSandbox && !selectedEntry.worktree?.id
      ? await resolveSandboxSession({
          config: cfg,
          agentId,
          sessionKey,
          skillsSnapshot: selectedEntry.skillsSnapshot,
          preparedRuntimeStatus: selected.runtime,
        })
      : null;
  const layout = sandbox
    ? resolveSandboxWorkspaceLayoutPaths({
        cfg: sandbox.cfg,
        rawSessionKey: sandbox.rawSessionKey,
        agentId: sandbox.runtime.agentId,
        isolationSubject: sandbox.runtime.isolationSubject,
        workspaceDir: roots.diffCwd,
      })
    : undefined;
  if (
    roots.root &&
    selected.runtime.sandboxed &&
    !selected.runtime.isolationSubject &&
    selected.sandbox.scope === "shared" &&
    selected.sandbox.workspaceAccess === "ro" &&
    (await sharedSandboxSourcesOverlapPrivateRoots(
      [...new Set([roots.root, roots.diffCwd ?? roots.root])],
      selected.sandbox,
    ))
  ) {
    throw sessionMutationForbiddenError(
      "Keep shared file sources separate from private workspace roots before opening files.",
    );
  }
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
    if (
      root &&
      (await resolveSandboxWorkspaceRefusal(root, layout?.scopeKey, {
        config: cfg,
        backend: selected.sandbox.backend,
        additionalWorkspaceRoots: sandbox?.cfg.additionalWorkspaceRoots,
      }))
    ) {
      throw sessionMutationForbiddenError(
        "Ask an administrator to check the sandbox workspace folder and shared mounts before opening files.",
      );
    }
    roots = { ...roots, root, spawnedCwd: undefined, diffCwd: undefined, readScope: "root" };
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
        legacyHostRoot:
          sandbox.cfg.workspaceAccess === "none" && roots.root === layout.workspaceDir
            ? legacySharedWorkspaceRoot(sandbox.cfg, layout.scopeKey)
            : undefined,
        hostRoot: readOnlyAgent ? layout.agentWorkspaceDir : layout.workspaceDir,
        containerRoot: readOnlyAgent ? SANDBOX_AGENT_WORKSPACE_MOUNT : sandbox.cfg.docker.workdir,
        runtimeWorkspaceDir: layout.workspaceDir,
      };
    }
  }
  if (
    historical &&
    roots.root !== prior?.fileRoot &&
    (!sandboxWorkspace?.legacyHostRoot || sandboxWorkspace.legacyHostRoot !== prior?.fileRoot)
  ) {
    throw sessionMutationForbiddenError(
      "The original file source is no longer admitted by this conversation's policy.",
    );
  }
  return {
    ...roots,
    sandboxWorkspace,
    historical,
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
