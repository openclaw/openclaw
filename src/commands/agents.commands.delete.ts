import fs from "node:fs";
import type { AgentsDeleteResult } from "../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import {
  AgentSharedStoreOwnerError,
  assertAgentSessionStoreDeletionSafe,
  isPathOwnedBySurvivingAgent,
  prepareAgentDeleteDatabases,
  readAgentDeleteDatabaseRegistry,
  readRegisteredAgentDatabasePaths,
  resolveSurvivingDatabaseFilePaths,
} from "../agents/agent-delete-databases.js";
import {
  findOverlappingWorkspaceAgentIds,
  formatSharedAuthStoreOwnerDeleteError,
  isInheritedAuthStoreOwner,
  isSharedAuthStoreOwner,
} from "../agents/agent-delete-safety.js";
import { normalizeAgentDirRegistryPath } from "../agents/agent-dir-registry.js";
import {
  AgentDeletionAuthorityRollbackError,
  AgentDeletionCommitUncertainError,
  withAgentDeletion,
  claimCompletedAgentDeletion,
} from "../agents/agent-lifecycle-registry.js";
import {
  listAgentIds,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  tryResolveSoleAgentId,
} from "../agents/agent-scope.js";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { resolveSharedAuthStorePath } from "../agents/auth-profiles/path-resolve.js";
import { resolveAuthProfileDatabasePath } from "../agents/auth-profiles/sqlite.js";
import {
  prepareLegacyWorkspaceStateReset,
  removeLegacyWorkspaceStateForReset,
} from "../agents/workspace-legacy-state.js";
import {
  deleteWorkspaceState,
  prepareWorkspaceStateDeletion,
} from "../agents/workspace-state-store.js";
import { formatCliCommand } from "../cli/command-format.js";
import { formatCliJsonFailure } from "../cli/failure-output.js";
import { isTerminalInteractive } from "../cli/terminal-interactivity.js";
import { replaceConfigFile } from "../config/config.js";
import { logConfigUpdated } from "../config/logging.js";
import {
  purgeAgentSessionStoreEntries,
  resolveSessionTranscriptsDirForAgent,
} from "../config/sessions.js";
import { withLocalAgentCronJobsRemoved } from "../cron/local-service.js";
import { resolveGatewayMutationFallback } from "../gateway/call-mutation-fallback.js";
import {
  buildGatewayConnectionDetails,
  callGateway,
  isImplicitLocalGatewayTarget,
} from "../gateway/call.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withAgentExecApprovalsRemoved } from "../infra/exec-approvals.js";
import { isPathInside } from "../infra/path-guards.js";
import { normalizeAgentIdStrict } from "../routing/session-key.js";
import { defaultRuntime as runtime, writeRuntimeJson } from "../runtime.js";
import { readAgentDeletionJournalAsync } from "../state/agent-deletion-journal.js";
import { shortenHomePath } from "../utils.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { createClackPrompter } from "../wizard/clack-prompter.js";
import { findAgentEntryIndex, listAgentEntries, pruneAgentConfig } from "./agents.config.js";
import { requireValidConfigForWrite } from "./config-validation.js";
import { describeHeldAgentStores } from "./doctor-agent-deletion-held.js";
import { moveToTrashResult } from "./trash-utils.js";

type AgentsDeleteOptions = {
  id: string;
  force?: boolean;
  permanent?: boolean;
  json?: boolean;
};

type AgentDeleteRemovedPath = NonNullable<AgentsDeleteResult["removed"]>[number];
type AgentDeleteFailedPath = NonNullable<AgentsDeleteResult["failed"]>[number];

/** A retired agent's prompt names every path still on disk before anything moves to Trash or is erased. */
function formatRetiredAgentDeletePrompt(
  agentId: string,
  paths: string[],
  permanent: boolean,
): string {
  const existing = [...new Set(paths)].filter((pathname) => fs.existsSync(pathname));
  return existing.length === 0
    ? `Agent "${agentId}" is not configured and none of its files were found on disk. Remove its database registration?`
    : [
        `Agent "${agentId}" is not configured, but these paths still exist and will be ${permanent ? "permanently erased" : "moved to Trash"}:`,
        ...existing.map((pathname) => `  ${pathname}`),
        permanent
          ? `Permanently erase agent "${agentId}" and its remaining files? This cannot be undone.`
          : `Delete agent "${agentId}" and its remaining files?`,
      ].join("\n");
}

export async function agentsDeleteCommand(opts: AgentsDeleteOptions) {
  const failAgentsDelete = (message: string): void => {
    if (opts.json) {
      writeRuntimeJson(runtime, formatCliJsonFailure(message));
      runtime.exit(1, { resetStream: process.stderr });
    } else {
      runtime.error(message);
      runtime.exit(1);
    }
  };

  const writeSnapshot = await requireValidConfigForWrite(runtime);
  if (!writeSnapshot) {
    return;
  }
  const cfg = writeSnapshot.snapshot.sourceConfig;

  const input = opts.id?.trim();
  if (!input) {
    failAgentsDelete(
      `Agent id is required. Run ${formatCliCommand("openclaw agents list")} to choose one.`,
    );
    return;
  }

  const normalized = normalizeAgentIdStrict(input);
  if (!normalized.ok) {
    failAgentsDelete(
      `Agent "${input}" not found. Run ${formatCliCommand("openclaw agents list")} to see configured agents.`,
    );
    return;
  }
  const agentId = normalized.value;
  if (!opts.json && agentId !== input) {
    runtime.log(`Normalized agent id to "${agentId}".`);
  }
  const configured = findAgentEntryIndex(listAgentEntries(cfg), agentId) >= 0;
  // A retired agent (removed from config, still registered) is deleted like a configured one.
  const registeredDatabasePaths = await readRegisteredAgentDatabasePaths(agentId);
  const retired = !configured && registeredDatabasePaths.length > 0;
  let existingJournal = configured ? undefined : await readAgentDeletionJournalAsync(agentId);
  if (!configured && !retired && (!existingJournal || existingJournal.cleanupCompleted)) {
    failAgentsDelete(
      `Agent "${agentId}" not found. Run ${formatCliCommand("openclaw agents list")} to see configured agents.`,
    );
    return;
  }
  const currentAgentDir = configured || retired ? resolveAgentDir(cfg, agentId) : undefined;
  const safetyAgentDir = existingJournal?.agentDir ?? currentAgentDir;
  if (!safetyAgentDir) {
    throw new Error(`Agent "${agentId}" deletion has no state directory.`);
  }
  try {
    await assertAgentSessionStoreDeletionSafe(cfg, agentId);
  } catch (error) {
    if (!(error instanceof AgentSharedStoreOwnerError)) {
      throw error;
    }
    failAgentsDelete(error.message);
    return;
  }
  const sharedAuthOwnership = await prepareSharedAuthStoreOwnership();
  if (
    isSharedAuthStoreOwner({
      ownership: sharedAuthOwnership,
      agentAuthDbPath: resolveAuthProfileDatabasePath(safetyAgentDir),
      sharedAuthDbPath: resolveSharedAuthStorePath(),
    })
  ) {
    failAgentsDelete(formatSharedAuthStoreOwnerDeleteError(agentId));
    return;
  }

  if (agentId === tryResolveSoleAgentId(cfg)) {
    failAgentsDelete(`Agent "${agentId}" is the only configured agent and cannot be deleted.`);
    return;
  }
  if (isInheritedAuthStoreOwner(cfg, agentId)) {
    failAgentsDelete(
      `Agent "${agentId}" owns inherited credentials through agents.defaults.authInheritance.agentId and cannot be deleted. Relocate those credentials, then re-point or remove that binding before retrying.`,
    );
    return;
  }

  // A retired agent is no longer in config; only its completed deletion records its paths.
  let recorded: typeof existingJournal;
  if (configured || retired) {
    existingJournal = await readAgentDeletionJournalAsync(agentId);
    if (existingJournal?.cleanupCompleted) {
      recorded = retired ? existingJournal : undefined;
      existingJournal = undefined;
    }
  }
  const paths = existingJournal ?? recorded;
  const agentDir = paths?.agentDir ?? currentAgentDir;
  if (!agentDir) {
    throw new Error(`Agent "${agentId}" deletion has no state directory.`);
  }
  const workspaceDir = paths?.workspaceDir ?? resolveAgentWorkspaceDir(cfg, agentId);
  const sessionsDir = paths?.sessionsDir ?? resolveSessionTranscriptsDirForAgent(agentId);
  // Doctor holds these stores back after deletion history was lost; its restore-first
  // guidance is shown before the user confirms, and printed when --force skips the prompt.
  const heldGuidance = await describeHeldAgentStores(cfg, agentId, process.env);
  const heldNotice =
    heldGuidance.length > 0
      ? [
          `Warning: Doctor holds back ${heldGuidance.length === 1 ? "a store" : "stores"} of agent "${agentId}" because its deletion history was lost. Continuing deletes ${heldGuidance.length === 1 ? "it" : "them"} without restoration:`,
          ...heldGuidance.map((line) => `  ${line}`),
        ].join("\n")
      : undefined;

  if (opts.force) {
    if (heldNotice) {
      runtime.error(heldNotice);
    }
  } else {
    if (!isTerminalInteractive()) {
      failAgentsDelete("Non-interactive session. Re-run with --force.");
      return;
    }
    const prompter = createClackPrompter();
    const question = retired
      ? formatRetiredAgentDeletePrompt(
          agentId,
          [
            agentDir,
            ...(findOverlappingWorkspaceAgentIds(cfg, agentId, workspaceDir).length > 0
              ? []
              : [workspaceDir]),
            sessionsDir,
            ...registeredDatabasePaths,
          ],
          opts.permanent === true,
        )
      : opts.permanent
        ? `Permanently erase agent "${agentId}", its workspace, credentials, and transcripts? This cannot be undone.`
        : `Delete agent "${agentId}" and prune workspace/state?`;
    const confirmed = await prompter.confirm({
      message: heldNotice ? `${heldNotice}\n${question}` : question,
      initialValue: false,
    });
    if (!confirmed) {
      runtime.log("Cancelled.");
      return;
    }
  }

  const result = configured
    ? pruneAgentConfig(cfg, agentId)
    : { config: cfg, removedBindings: 0, removedAllow: 0, clearedOwnerRefs: [] };
  const reportDeletion = (
    cleanup: Pick<AgentsDeleteResult, "removedBindings" | "removed" | "failed" | "purgeFailed">,
    workspaceRetained: boolean,
    workspaceSharedWith: string[],
    extra?: { transport?: "gateway"; cronCleanupSkipped?: true },
  ) => {
    if (opts.json) {
      writeRuntimeJson(runtime, {
        agentId,
        workspace: workspaceDir,
        workspaceRetained: workspaceRetained || undefined,
        workspaceRetainedReason: workspaceRetained ? "shared" : undefined,
        workspaceSharedWith: workspaceRetained ? workspaceSharedWith : undefined,
        agentDir,
        sessionsDir,
        removedBindings: cleanup.removedBindings,
        removedAllow: result.removedAllow,
        clearedOwnerRefs: result.clearedOwnerRefs.length > 0 ? result.clearedOwnerRefs : undefined,
        removed: cleanup.removed,
        failed: cleanup.failed,
        ...(cleanup.purgeFailed ? { purgeFailed: true } : {}),
        ...extra,
      });
    } else {
      runtime.log(`Deleted agent: ${agentId}`);
      if (result.clearedOwnerRefs.length > 0) {
        runtime.log(`Cleared owner references: ${result.clearedOwnerRefs.join(", ")}`);
      }
      if (cleanup.purgeFailed === true) {
        runtime.error(
          `Warning: session-store purge failed for deleted agent "${agentId}"; source data was retained. Retry deletion after resolving the storage error.`,
        );
      }
      const trashed = (cleanup.removed ?? []).filter((entry) => entry.method === "trash");
      for (const entry of trashed) {
        const location = entry.trashPath ? ` (${shortenHomePath(entry.trashPath)})` : "";
        if (opts.permanent) {
          runtime.error(
            `Warning: ${entry.path} was moved to Trash${location} but could not be erased; empty Trash to finish.`,
          );
        } else if (extra?.transport === "gateway") {
          // Offline deletion already logged each move as it happened.
          runtime.log(`Moved to Trash: ${shortenHomePath(entry.path)}${location}`);
        }
      }
      for (const failure of cleanup.failed ?? []) {
        runtime.error(
          `Warning: path could not be moved to Trash: ${failure.reason}; remove it manually at ${failure.path}`,
        );
      }
    }
  };

  let gatewayAttempt: AgentsDeleteResult | "unreachable" | "credentials-required";
  const { url } = buildGatewayConnectionDetails({ config: cfg });
  const localTarget = await isImplicitLocalGatewayTarget({ config: cfg });
  try {
    gatewayAttempt = await callGateway<AgentsDeleteResult>({
      config: cfg,
      expectUrl: url,
      method: "agents.delete",
      params: { agentId, deleteFiles: true, ...(opts.permanent ? { permanent: true } : {}) },
      mode: GATEWAY_CLIENT_MODES.CLI,
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      requiredMethods: ["agents.delete"],
    });
  } catch (error) {
    const fallback = resolveGatewayMutationFallback({ error, localTarget });
    if (fallback === "unreachable" || fallback === "credentials-required") {
      gatewayAttempt = fallback;
    } else if (fallback === "non-local") {
      throw new Error(
        `${formatErrorMessage(error)}\nLocal agent state was left unchanged. Restore the Gateway connection and credentials, or run this command on the Gateway host (the far end of any SSH tunnel).`,
        { cause: error },
      );
    } else {
      throw error;
    }
  }
  if (typeof gatewayAttempt !== "string") {
    const workspaceSharedWith = opts.json
      ? findOverlappingWorkspaceAgentIds(cfg, agentId, workspaceDir)
      : [];
    reportDeletion(gatewayAttempt, workspaceSharedWith.length > 0, workspaceSharedWith, {
      transport: "gateway",
    });
    return;
  }

  return await withAgentDeletion(agentId, async (begin) => {
    existingJournal = await readAgentDeletionJournalAsync(agentId);
    if ((configured || retired) && existingJournal?.cleanupCompleted) {
      if (!(await claimCompletedAgentDeletion(agentId, existingJournal.operationId))) {
        throw new Error(`Agent "${agentId}" deletion tombstone changed before fresh deletion.`);
      }
      existingJournal = undefined;
    }
    if (!configured && !retired && (!existingJournal || existingJournal.cleanupCompleted)) {
      throw new Error(`Agent "${agentId}" deletion already completed.`);
    }
    await assertAgentSessionStoreDeletionSafe(cfg, agentId);
    const workspaceSharedWith = findOverlappingWorkspaceAgentIds(cfg, agentId, workspaceDir);

    const deleteFiles = existingJournal?.deleteFiles ?? true;
    const deletion = await begin(
      existingJournal ?? { agentId, agentDir, workspaceDir, sessionsDir, deleteFiles },
    );
    let rosterCommitted = !configured;
    try {
      if (deletion.entry.phase === "draining") {
        // Offline recovery cannot cancel a serving process; its leases must already be gone.
        await deletion.runWithWorker((scope, guard) =>
          scope.execute({ type: "agentDeletion.assertNoDatabaseLeases", input: { guard } }),
        );
        await deletion.retire();
      }
      await prepareAgentDeleteDatabases(cfg, agentId, agentDir, {}, deletion);
      await deletion.assertCurrentAsync();
      const commitRoster = async () =>
        await withAgentExecApprovalsRemoved(
          agentId,
          async () => {
            await deletion.assertCurrentAsync();
            if (configured) {
              await replaceConfigFile({
                ...writeSnapshot,
                sourceConfig: result.config,
                writeOptions: {
                  ...writeSnapshot.writeOptions,
                  allowedAgentRosterRemovals: [agentId],
                  beforeCommit: async () => {
                    await writeSnapshot.writeOptions.beforeCommit?.();
                    await deletion.assertCurrentAsync();
                  },
                  assertConfigPathForWrite: () => {
                    writeSnapshot.writeOptions.assertConfigPathForWrite?.();
                    deletion.assertCurrentFinal();
                  },
                  ...(opts.json ? { skipOutputLogs: true } : {}),
                },
              });
              rosterCommitted = true;
              if (!opts.json) {
                logConfigUpdated(runtime);
              }
            }
          },
          deletion,
        );
      if (gatewayAttempt === "unreachable") {
        await withLocalAgentCronJobsRemoved(agentId, () => cfg, commitRoster);
      } else {
        // Credential resolution fails before transport, so a live scheduler may still own the store.
        await commitRoster();
      }
      await deletion.assertCurrentAsync();
    } catch (error) {
      if (
        !existingJournal &&
        !rosterCommitted &&
        !(error instanceof AgentDeletionAuthorityRollbackError) &&
        !(error instanceof AgentDeletionCommitUncertainError)
      ) {
        await deletion.rollback();
      }
      throw error;
    }

    // Purge session store entries for this agent so orphaned sessions cannot be targeted (#65524).
    const purgeFailed = await purgeAgentSessionStoreEntries(cfg, agentId, {
      runDatabaseCleanup: deletion.runDatabaseCleanup,
    });
    await deletion.assertCurrentAsync();
    // Directory ownership is process-local; resolve survivors before the destructive recheck.
    for (const survivingAgentId of listAgentIds(result.config)) {
      resolveAgentDir(result.config, survivingAgentId);
    }
    const survivingDatabaseFilePaths = resolveSurvivingDatabaseFilePaths(
      await readAgentDeleteDatabaseRegistry(),
      agentId,
    );
    const sharedWithSurvivor = (pathname: string) =>
      isPathOwnedBySurvivingAgent(result.config, agentId, pathname, survivingDatabaseFilePaths);
    const workspaceRetained = sharedWithSurvivor(workspaceDir);

    const quietRuntime = opts.json ? { ...runtime, log: () => {} } : runtime;
    // Only trash the workspace if no other agent can depend on that path (#70890).
    let workspaceCleanupError: Error | undefined;
    const removed: AgentDeleteRemovedPath[] = [];
    const failed: AgentDeleteFailedPath[] = [];
    const removePath = async (pathname: string) => {
      const outcome = await moveToTrashResult(
        pathname,
        quietRuntime,
        deletion.assertCurrentFinal,
        undefined,
        { permanent: opts.permanent === true },
      );
      await deletion.assertCurrentAsync();
      if ("removed" in outcome) {
        removed.push(outcome.removed);
      } else {
        failed.push(outcome.failed);
      }
      return outcome;
    };
    if (deleteFiles && !purgeFailed && workspaceRetained) {
      quietRuntime.log(
        `Skipped workspace removal (shared with other agents${workspaceSharedWith.length ? `: ${workspaceSharedWith.join(", ")}` : ""}): ${workspaceDir}`,
      );
    } else if (deleteFiles && !purgeFailed) {
      const legacyPlan = await prepareLegacyWorkspaceStateReset(workspaceDir);
      const statePlan = await prepareWorkspaceStateDeletion(workspaceDir);
      const workspaceResult = await removePath(workspaceDir);
      if ("removed" in workspaceResult) {
        try {
          const legacyCleanup = await removeLegacyWorkspaceStateForReset(legacyPlan, {
            assertCurrent: deletion.assertCurrentFinal,
          });
          for (const warning of legacyCleanup.warnings) {
            quietRuntime.log(warning);
          }
          await deletion.assertCurrentAsync();
          await deleteWorkspaceState(statePlan, { deletion });
        } catch (error) {
          workspaceCleanupError = error instanceof Error ? error : new Error(String(error));
        }
      }
    }
    if (deleteFiles && !purgeFailed) {
      const canonicalAgentDir = normalizeAgentDirRegistryPath(agentDir);
      const databasePaths = deletion.entry.databasePaths.filter((pathname) => {
        const canonicalPath = normalizeAgentDirRegistryPath(pathname);
        return !isPathInside(canonicalAgentDir, canonicalPath) && !sharedWithSurvivor(pathname);
      });
      for (const directory of [agentDir, sessionsDir]) {
        if (!sharedWithSurvivor(directory)) {
          await removePath(directory);
        }
      }
      for (const databasePath of databasePaths) {
        await removePath(databasePath);
      }
    }
    if (workspaceCleanupError) {
      throw workspaceCleanupError;
    }
    await deletion.assertCurrentAsync();
    if (failed.length === 0 && !purgeFailed) {
      await deletion.finish({ unregisterDatabases: deleteFiles });
    }

    reportDeletion(
      {
        removedBindings: result.removedBindings,
        removed,
        failed,
        ...(purgeFailed ? { purgeFailed: true } : {}),
      },
      workspaceRetained,
      workspaceSharedWith,
      gatewayAttempt === "credentials-required" ? { cronCleanupSkipped: true } : undefined,
    );
    if (gatewayAttempt === "credentials-required") {
      runtime.error(
        `Warning: cron cleanup was skipped for deleted agent "${agentId}" because the Gateway could not be authenticated; scheduled jobs may remain.`,
      );
    }
  });
}
