import type {
  LocalWorkspacePauseReason,
  quiesceLocalWorkspace,
} from "../../agents/sandbox/local-workspace-quiescence.js";
import type { LocalWorkspacePausePhase } from "../../agents/sandbox/types.js";
import { timeWorktreePreparationPhase } from "../../agents/worktrees/preparation-timing.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { localWorkspaceProjectionPath } from "./local-workspace-checkout.js";
import {
  prepareLocalWorkspaceCheckpointCapture,
  removeLocalWorkspaceCheckpointCapture,
  retireLocalWorkspaceCheckpointCapture,
  type LocalWorkspaceCaptureDiagnostics,
  type LocalWorkspaceSyncOptions,
} from "./local-workspace-checkpoint.js";
import { projectionOperations } from "./local-workspace-state.js";
import type { LocalWorkspaceStore } from "./local-workspace-store.js";
import type { LocalWorkspaceOwner } from "./local-workspace-types.js";
import { workspaceSizeRecoveryPaths } from "./workspace-manifest-comparison.js";
import { isLocalWorkspaceBaseRefreshRef } from "./workspace-result-inventory.js";

const log = createSubsystemLogger("agents/worktrees");

export async function runLocalWorkspaceProjection<T>(
  owner: LocalWorkspaceOwner,
  store: LocalWorkspaceStore,
  run: (
    state: ReturnType<typeof projectionOperations>,
    quiescence?: Awaited<ReturnType<typeof quiesceLocalWorkspace>>,
    capture?: LocalWorkspaceSyncOptions["capture"],
  ) => Promise<T>,
  options: {
    provision?: boolean;
    archive?: boolean;
    reason?: LocalWorkspacePauseReason;
    onPhase?: (phase: LocalWorkspacePausePhase | "capturePreparation") => void;
  } = {},
) {
  using phases = observeDiagnosticsTimelinePhases(
    "attempt.setup.sandbox.workspace_selection.projection.operation",
  );
  owner.assertCurrent();
  options.onPhase?.("operation");
  let previous = store.get();
  // A reset may recover its prior result; another session incarnation cannot adopt it.
  if (
    previous &&
    previous.session_id === owner.sessionId &&
    previous.session_key === owner.sessionKey &&
    previous.agent_id === owner.agentId &&
    previous.lifecycle_revision !== owner.lifecycleRevision
  ) {
    previous = await store.update(
      previous,
      { lifecycle_revision: owner.lifecycleRevision },
      owner.workerAuthority,
    );
  }
  const reconcile =
    !options.provision &&
    (options.reason === undefined ||
      options.reason === "reconcile" ||
      options.reason === "preparation");
  let captured = false;
  const projectionPath = await localWorkspaceProjectionPath(owner);
  owner.assertCurrent();
  store.assertCurrent();
  const operations = projectionOperations(
    owner,
    store,
    previous,
    projectionPath,
    reconcile
      ? {
          pause: () => pause(),
          resume: () => resume(),
          capture: async (consume) => {
            await pause();
            markPhase("capture");
            const selected = capture;
            capture = undefined;
            captured ||= Boolean(selected);
            await (selected ? selected(consume) : consume());
          },
          markPhase: (phase) => markPhase(phase),
        }
      : undefined,
    options.reason,
    (phase) => markPhase(phase),
  );
  if (options.archive && previous?.baseline_ref) {
    // Integration and retirement share this lease. A recorded refusal needs no capture.
    await operations.assertArchiveReady();
  } else if (previous) {
    operations.current();
  }
  const { quiesceLocalWorkspace, parseLocalWorkspacePausedRuntimes } =
    await import("../../agents/sandbox/local-workspace-quiescence.js");
  const filesystemOptions = {
    env: owner.env,
    signal: store.signal,
    commitGuard: () => void operations.current(),
    workerAuthority: owner.workerAuthority,
  };
  let quiescence: Awaited<ReturnType<typeof quiesceLocalWorkspace>> | undefined;
  const markPhase = (phase: LocalWorkspacePausePhase) => {
    phases.mark(`attempt.setup.sandbox.workspace_selection.projection.${phase}`);
    quiescence?.markPhase(phase);
    options.onPhase?.(phase);
  };
  let paused = false;
  const diagnostics: LocalWorkspaceCaptureDiagnostics = { reason: "adaptive-direct" };
  const resume = async () => {
    if (paused) {
      options.onPhase?.("resume");
    }
    const started = performance.now();
    try {
      await quiescence?.resume();
      paused = false;
    } finally {
      diagnostics.resumeMs = (diagnostics.resumeMs ?? 0) + performance.now() - started;
    }
  };
  const pause = async () => {
    if (paused) {
      return;
    }
    options.onPhase?.("pause");
    quiescence =
      previous && !options.provision
        ? await timeWorktreePreparationPhase("runtimeQuiesce", () =>
            quiesceLocalWorkspace({
              env: owner.env,
              reason: options.reason,
              workspaceDir: previous.projection_path,
              retained: parseLocalWorkspacePausedRuntimes(
                operations.current().paused_runtimes_json,
              ),
              persist: (runtimes) =>
                operations.rememberPaused(runtimes.length ? JSON.stringify(runtimes) : null),
              assertCurrent: () => void operations.current(),
            }),
          )
        : undefined;
    paused = Boolean(quiescence);
    diagnostics.pausedAt = performance.now();
    options.onPhase?.("operation");
  };
  options.onPhase?.("capturePreparation");
  let capture =
    previous?.baseline_ref && reconcile
      ? await prepareLocalWorkspaceCheckpointCapture(
          previous.projection_path,
          filesystemOptions,
          () => timeWorktreePreparationPhase("runtimeResume", resume),
          pause,
          diagnostics,
        )
      : undefined;
  if (options.reason === "checkpoint") {
    await operations.prehash();
  }
  await pause();
  let accepted = false;
  try {
    const result = await run(
      operations,
      (quiescence || capture) && {
        get retired() {
          return quiescence?.retired ?? false;
        },
        retire: async () => {
          await pause();
          await quiescence?.retire();
        },
        resume,
        markPhase,
      },
      capture,
    );
    accepted = true;
    return result;
  } catch (error) {
    if (error instanceof Error && workspaceSizeRecoveryPaths(error).length > 0) {
      const { describeLocalWorkspaceRecovery } = await import("./local-workspace-recovery.js");
      throw await describeLocalWorkspaceRecovery(error, owner, operations);
    }
    throw error;
  } finally {
    try {
      // Retirement finished cleanup before removal could invalidate the old binding.
      // Imports keep the guest frozen until journal settlement. Command exports may
      // already have resumed after capture; their later journal touches canonical files only.
      if (!quiescence?.retired) {
        store.workerAuthority.assertCurrent?.();
      }
      const retained = quiescence?.retired ? undefined : store.get();
      if (
        retained &&
        !retained.journal_json &&
        !(retained.pending_target && isLocalWorkspaceBaseRefreshRef(retained.pending_ref))
      ) {
        if (quiescence) {
          await timeWorktreePreparationPhase("runtimeResume", resume);
        }
      }
      if (previous && (options.reason === "checkpoint" || captured)) {
        options.onPhase?.("cleanup");
        if (accepted) {
          await retireLocalWorkspaceCheckpointCapture(previous.projection_path, filesystemOptions);
        } else {
          await removeLocalWorkspaceCheckpointCapture(previous.projection_path, filesystemOptions);
        }
      }
    } finally {
      if (previous && options.reason === "checkpoint") {
        // Render the facts: plain journal output need not retain structured fields.
        log.info(
          `Local workspace checkpoint capture: worktree=${owner.worktree.id} path=${diagnostics.reason === "btrfs" ? "snapshot" : "paused"} reason=${diagnostics.reason}` +
            ` attemptedSnapshot=${diagnostics.copyMs !== undefined} cloneError=${diagnostics.cloneError ?? "-"}` +
            ` preCopyMs=${diagnostics.preCopyMs?.toFixed(1) ?? "-"} copyMs=${diagnostics.copyMs?.toFixed(1) ?? "-"}` +
            ` postCopyBeforeResumeMs=${diagnostics.postCopyBeforeResumeMs?.toFixed(1) ?? "-"} resumeMs=${diagnostics.resumeMs?.toFixed(1) ?? "-"} accepted=${accepted}`,
        );
      }
    }
  }
}
