import fs from "node:fs/promises";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { observeDiagnosticsTimelinePhases } from "../infra/diagnostics-timeline.js";
import { resolveUserPath } from "../utils.js";
import {
  createInactiveAdmittedRunError,
  readAdmittedRunOperatorAuthority,
  readPolicyPermissionCeiling,
  readRunExecutionGrant,
  resolveAdmittedRunActiveAssertion,
} from "./admitted-run-context.js";
import { resolveSessionAgentIds } from "./agent-scope.js";
import { runWithAgentToolSourceExecutionScope } from "./agent-tool-source-execution-guard.js";
import { resolveAttemptFsWorkspaceOnly } from "./embedded-agent-runner/run/attempt-prompt-helpers.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import type { resolveSandboxContext } from "./sandbox/context.js";
import {
  type resolveSandboxRuntimeStatus,
  resolvePreparedSandboxRuntimeStatus,
  resolveSessionSandboxGrant,
  type SandboxExecutionGrant,
  withSandboxRuntimeStatusInWorker,
} from "./sandbox/runtime-status.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import { prepareRunSessionPermissionPolicy } from "./session-permission-policy.js";
import { prepareSessionPlacementSandbox } from "./session-placement-admission.js";
import { recordRegistryWorktreeActivity } from "./worktrees/registry.js";
import { resolveSessionWorktree } from "./worktrees/session-lifecycle.js";

export type WorkspaceSandboxParams = Pick<
  EmbeddedRunAttemptParams,
  | "abortSignal"
  | "awaitSessionDiffBaseline"
  | "agentId"
  | "config"
  | "cwd"
  | "execOverrides"
  | "permissionMode"
  | "sandboxSessionKey"
  | "sandboxAgentId"
  | "sessionId"
  | "sessionKey"
  | "sessionRoot"
  | "skillsSnapshot"
  | "requireWorkspaceOnly"
  | "workspaceDir"
  | "nativePlacementSandbox"
> &
  Partial<Pick<EmbeddedRunAttemptParams, "runId" | "sessionForkRequest">> & {
    startSandboxInBackground?: boolean;
    admittedRunContext?: EmbeddedRunAttemptParams["admittedRunContext"];
    preparedRunAdmission?: EmbeddedRunAttemptParams["preparedRunAdmission"];
    placementSandbox?: Awaited<ReturnType<typeof resolveSandboxContext>>;
  };

function assertSandboxCwd(requestedCwd: string | undefined, workspaceDir: string) {
  if (requestedCwd && requestedCwd !== workspaceDir) {
    throw new Error(
      "cwd override is not supported for sandboxed embedded agent runs; omit cwd or use the agent workspace as cwd",
    );
  }
}

export function resolveHarnessWorkspace(
  workspaceDir: string,
  params: Pick<WorkspaceSandboxParams, "cwd" | "sessionRoot">,
  prepared:
    | Pick<
        Awaited<ReturnType<typeof resolveAttemptWorkspaceSandbox>>,
        | "sandbox"
        | "resolvedWorkspace"
        | "effectiveWorkspace"
        | "effectiveCwd"
        | "sessionPermissionRoot"
      >
    | undefined,
  sandbox: Awaited<ReturnType<typeof resolveSandboxContext>> | undefined,
) {
  const projected =
    prepared?.sandbox?.workspaceSource === "managed-worktree" && prepared.sandbox === sandbox;
  if (projected) {
    assertSandboxCwd(
      params.cwd ? resolveUserPath(params.cwd) : undefined,
      prepared.resolvedWorkspace,
    );
  }
  return {
    workspaceDir: projected ? prepared.effectiveWorkspace : workspaceDir,
    cwd: projected ? prepared.effectiveCwd : params.cwd,
    sessionRoot: projected ? prepared.sessionPermissionRoot : params.sessionRoot,
  };
}

export async function preparePluginHarnessWorkspace(
  params: WorkspaceSandboxParams & { agentId: string },
) {
  const placement = await prepareSessionPlacementSandbox(params);
  try {
    placement.assertCurrent();
    const workspace = await resolveAttemptWorkspaceSandbox({
      ...params,
      placementSandbox: placement.sandbox,
    });
    try {
      placement.assertCurrent();
      return {
        ...placement,
        workspace,
        [Symbol.dispose]: () => {
          workspace[Symbol.dispose]();
          placement[Symbol.dispose]();
        },
      };
    } catch (error) {
      workspace[Symbol.dispose]();
      throw error;
    }
  } catch (error) {
    placement[Symbol.dispose]();
    throw error;
  }
}

export async function resolveAttemptWorkspaceSandbox(params: WorkspaceSandboxParams) {
  using phases = observeDiagnosticsTimelinePhases("attempt.setup.workspace.policy");
  const pluginExecutionAuthority = readAdmittedRunOperatorAuthority(params.admittedRunContext);
  const participationCeiling = pluginExecutionAuthority?.participationCeiling;
  const assertRunCurrent = params.admittedRunContext
    ? resolveAdmittedRunActiveAssertion(params.admittedRunContext, params.abortSignal)
    : undefined;
  if (params.admittedRunContext && !assertRunCurrent) {
    throw createInactiveAdmittedRunError(
      params.admittedRunContext,
      "Sandbox preparation requires an active admitted run",
    );
  }
  const assertCurrent = composeSessionSourceAssertion([assertRunCurrent], (assertSource) => {
    params.abortSignal?.throwIfAborted();
    assertSource();
  });
  assertCurrent();
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: params.agentId,
  });
  const resolvedWorkspace = resolveUserPath(params.workspaceDir);
  const sessionKey = params.sessionKey?.trim() || params.sessionId;
  const sandboxSessionKey = params.sandboxSessionKey?.trim() || sessionKey;
  let preparedWorktreePath: string | undefined;
  let sessionWorktreePath: string | undefined;
  let workspaceNotice: string | undefined;
  let fullAccessConsentSessionId: string | undefined;
  let grant: SandboxExecutionGrant | undefined;
  let placementRequired = false;
  let placementToolPolicy: SandboxToolPolicy | undefined;
  if (params.sessionKey?.trim()) {
    const entry = await readSessionEntryReadOnlyInWorker(
      {
        agentId: sessionAgentId,
        sessionKey,
        storePath: resolveSessionStorePathCore(params.config?.session?.store, {
          agentId: sessionAgentId,
        }),
      },
      assertCurrent,
    );
    fullAccessConsentSessionId = entry?.fullAccessConsentSessionId;
    placementRequired =
      params.nativePlacementSandbox !== undefined &&
      resolveSessionSandboxGrant({
        cfg: params.config,
        agentId: sessionAgentId,
        sessionKey,
        entry,
      }) !== undefined;
    if (params.nativePlacementSandbox) {
      // A placed session keeps the sandbox tool policy it would get locally
      // (the same policy tools.effective previews); otherwise it gets the
      // placement's Gateway-local surface.
      const ordinary = resolvePreparedSandboxRuntimeStatus({
        cfg: params.config,
        agentId: sessionAgentId,
        sessionKey,
        preparedSessionEntry: entry ?? null,
      });
      placementToolPolicy = ordinary.sandboxed ? ordinary.toolPolicy : undefined;
    }
    if (sandboxSessionKey !== sessionKey) {
      grant = resolveSessionSandboxGrant({
        cfg: params.config,
        agentId: sessionAgentId,
        sessionKey,
        entry,
      });
    }
    if (entry?.worktree) {
      const prepared = await resolveSessionWorktree({
        binding: entry.worktree,
        label: entry.label ?? entry.displayName,
        sessionKey,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        assertCurrent,
        turn: true,
        ...(params.sessionForkRequest
          ? {}
          : { restore: { signal: params.abortSignal, runId: params.runId } }),
      });
      workspaceNotice = prepared?.notice;
      if (prepared) {
        await recordRegistryWorktreeActivity(
          prepared.context.environment,
          prepared.worktree,
          assertCurrent,
        );
      }
      preparedWorktreePath = prepared?.worktree.path;
      sessionWorktreePath =
        preparedWorktreePath ??
        (entry.sessionRoot === entry.spawnedCwd ? entry.sessionRoot : undefined);
    }
  }
  const prepareWorkspace = async (
    sandboxRuntimeStatus?: ReturnType<typeof resolveSandboxRuntimeStatus>,
  ) =>
    runWithAgentToolSourceExecutionScope(assertCurrent, async () => {
      assertCurrent();
      if (sandboxRuntimeStatus?.sandboxed) {
        phases.mark("attempt.setup.workspace.baseline_wait");
        await params.awaitSessionDiffBaseline?.();
        assertCurrent();
      }
      phases.mark("attempt.setup.workspace.mkdir");
      if (resolvedWorkspace !== preparedWorktreePath) {
        await fs.mkdir(resolvedWorkspace, { recursive: true });
      }
      assertCurrent();
      phases.mark("attempt.setup.workspace.sandbox");
      const sandboxRuntime = sandboxRuntimeStatus?.sandboxed
        ? await import("./sandbox/context.js")
        : undefined;
      assertCurrent();
      const sandbox =
        (params.nativePlacementSandbox &&
          (placementRequired || placementToolPolicy
            ? {
                ...params.nativePlacementSandbox,
                ...(placementRequired ? { required: true as const } : {}),
                ...(placementToolPolicy ? { tools: placementToolPolicy } : {}),
              }
            : params.nativePlacementSandbox)) ??
        (sandboxRuntime && sandboxRuntimeStatus
          ? await sandboxRuntime[
              params.startSandboxInBackground
                ? "resolveSandboxContextBeforeStart"
                : "resolveSandboxContext"
            ]({
              config: params.config,
              agentId: sandboxRuntimeStatus.agentId,
              execOverrides: params.execOverrides,
              sessionKey: sandboxSessionKey,
              skillsSnapshot: params.skillsSnapshot,
              workspaceDir: resolvedWorkspace,
              assertCurrent,
              abortSignal: params.abortSignal,
              admittedRunContext: params.admittedRunContext,
              preparedRuntimeStatus: sandboxRuntimeStatus,
            })
          : null);
      try {
        phases.mark("attempt.setup.workspace.roots");
        assertCurrent();
        const projectedWorkspace =
          sandbox?.enabled && sandbox.workspaceSource === "managed-worktree";
        const effectiveWorkspace =
          sandbox?.enabled && (sandbox.workspaceAccess !== "rw" || projectedWorkspace)
            ? (sandbox.workspaceCwd ?? sandbox.workspaceDir)
            : resolvedWorkspace;
        const requestedCwd = params.cwd ? resolveUserPath(params.cwd) : undefined;
        const destinationSessionRoot = readRunExecutionGrant(params)?.destinationSessionRoot;
        const sessionOwnRoot = projectedWorkspace
          ? sandbox.workspaceDir
          : (destinationSessionRoot ??
            params.sessionRoot ??
            (await fs.realpath(resolvedWorkspace)));
        const sessionPermissionRoot = participationCeiling?.source?.root ?? sessionOwnRoot;
        const sessionPermissionPolicy = await prepareRunSessionPermissionPolicy({
          root: sessionPermissionRoot,
          sourceRoot: sessionOwnRoot,
          mode: params.permissionMode,
          permissionCeiling: readPolicyPermissionCeiling(params.admittedRunContext),
          fullAccessConsentSessionId,
          pluginExecutionAuthority,
          config: params.config,
          agentId: sessionAgentId,
          sandboxAvailable: sandbox?.enabled === true,
          execOverrides: params.execOverrides,
        });
        if (sandbox?.enabled) {
          assertSandboxCwd(requestedCwd, resolvedWorkspace);
        }
        assertCurrent();
        if (effectiveWorkspace !== resolvedWorkspace) {
          await fs.mkdir(effectiveWorkspace, { recursive: true });
        }
        assertCurrent();
        phases.mark("attempt.setup.workspace.policy_finalize");
        return {
          effectiveCwd: sandbox?.enabled
            ? effectiveWorkspace
            : (requestedCwd ?? effectiveWorkspace),
          effectiveFsWorkspaceOnly: resolveAttemptFsWorkspaceOnly({
            config: params.config,
            sessionAgentId,
            requireWorkspaceOnly: params.requireWorkspaceOnly,
            admittedRunContext: params.admittedRunContext,
          }),
          effectiveWorkspace,
          resolvedWorkspace,
          ...(sessionWorktreePath ? { sessionWorktreePath } : {}),
          ...(workspaceNotice ? { workspaceNotice } : {}),
          sessionPermissionRoot,
          sessionPermissionPolicy,
          sandbox,
          ...(sandboxRuntimeStatus ? { sandboxRuntime: sandboxRuntimeStatus } : {}),
          sandboxReport: sandboxRuntimeStatus
            ? { mode: sandboxRuntimeStatus.mode, sandboxed: sandboxRuntimeStatus.sandboxed }
            : undefined,
          sandboxSessionKey,
          sessionAgentId,
          [Symbol.dispose]: () => sandbox?.[Symbol.dispose]?.(),
        };
      } catch (error) {
        sandbox?.[Symbol.dispose]?.();
        throw error;
      }
    });
  return await (params.placementSandbox || params.nativePlacementSandbox
    ? prepareWorkspace()
    : withSandboxRuntimeStatusInWorker(
        {
          cfg: params.config,
          agentId:
            params.sandboxAgentId ??
            (sandboxSessionKey === sessionKey ? sessionAgentId : undefined),
          sessionKey: sandboxSessionKey,
          grant,
        },
        { env: process.env, cwd: process.cwd(), assertCurrent },
        prepareWorkspace,
      ));
}
