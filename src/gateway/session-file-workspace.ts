import { isDeepStrictEqual } from "node:util";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import { SANDBOX_AGENT_WORKSPACE_MOUNT } from "../agents/sandbox/constants.js";
import { resolveSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { resolveSandboxSession } from "../agents/sandbox/session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../agents/sandbox/shared.js";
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
    workspaceRoot: value.sandbox.workspaceRoot,
    workdir: value.sandbox.docker.workdir,
    binds: value.sandbox.docker.binds,
    tmpfs: value.sandbox.docker.tmpfs,
    librarySelections: value.librarySelections,
    worktreeId: value.worktreeId,
  });
  const prior =
    entry.priorWorkspace?.worktreeId === entry.worktree?.id ? entry.priorWorkspace : undefined;
  const past = entry.pastCheckouts?.filter((item) => item.sessionId === entry.sessionId) ?? [];
  let historical = false;
  if (message && (prior || past.length > 0) && entry.sessionId) {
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
    const boundaries =
      past.length > 0
        ? past.map((item) => item.through)
        : prior?.sessionId === entry.sessionId
          ? [prior.through]
          : [];
    if (
      boundaries.some(
        (through) => through.maxSeq !== null && anchor.generation !== through.generation,
      )
    ) {
      throw sessionMutationForbiddenError(
        "This message's file links are no longer available; open the file from this conversation's file list.",
      );
    }
    const reaches = ({ maxSeq }: { maxSeq: number | null }) =>
      maxSeq !== null && anchor.rawSeq <= maxSeq;
    // Boundaries are cumulative, so the first one that reaches this message owns it.
    const writtenIn = past.find(({ through }) => reaches(through));
    historical =
      past.length > 0
        ? Boolean(prior && writtenIn && !writtenIn.worktreeId)
        : prior?.sessionId === entry.sessionId &&
          anchor.generation === prior.through.generation &&
          reaches(prior.through);
    if (writtenIn?.worktreeId && writtenIn.worktreeId !== entry.worktree?.id) {
      throw sessionMutationForbiddenError(
        writtenIn.projectId === entry.projectId
          ? "This message's files were in a checkout that is no longer saved; open the file from this conversation's file list."
          : "This message's files are in a project this conversation has left; move back to that project to open them.",
      );
    }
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
  }
  if (historical && roots.root !== prior?.fileRoot) {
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
      };
    }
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
        !isDeepStrictEqual(entry.pastCheckouts, current.pastCheckouts) ||
        (historical &&
          !isDeepStrictEqual(expected, selection(policy(config, sourceEntry(current)))))
      ) {
        throw new SessionFileWorkspaceChangedError();
      }
    },
  };
}
