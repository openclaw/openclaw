import crypto from "node:crypto";
import {
  type ExecPolicyOverrides,
  prepareExecDefaults,
  resolveNodeExecEligibility,
  resolvePreparedExecDefaultsAsync,
} from "../../agents/exec-defaults.js";
import { withSandboxRuntimeStatusInWorker } from "../../agents/sandbox/runtime-status.js";
import type { SessionEntry } from "../../config/sessions.js";
import { applySessionEntryOperation } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { projectCompactionAccountingPatch } from "../../config/sessions/session-entry-projection.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import {
  composeSessionSourceAssertion,
  sessionEntryCommitGuardOptions,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { captureSessionTranscriptStorageEnvironment } from "../../config/sessions/transcript-target-binding.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadExecApprovalsReadOnlyAsync } from "../../infra/exec-approvals-store.js";
import { resolveSessionSkillExecutionWorkspace } from "../../skills/loading/workspace-skill-roots.js";
import { getRemoteSkillEligibility } from "../../skills/runtime/remote.js";
import { resolveReusableWorkspaceSkillSnapshot } from "../../skills/runtime/session-snapshot.js";
import { publishReplySessionEntry, type ReplySessionEntryHandle } from "./session-entry-handle.js";

async function persistSkillSnapshot(params: {
  sessionEntryHandle?: ReplySessionEntryHandle;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey: string;
  storePath?: string;
  currentEntry: SessionEntry;
  skillsSnapshot: SessionEntry["skillsSnapshot"];
  isFirstTurnInSession: boolean;
  assertCurrent?: SessionSourceAssertion;
  assertGenerationCurrent?: () => void;
}): Promise<SessionEntry | undefined> {
  params.assertCurrent?.();
  const updates = {
    ...(params.isFirstTurnInSession ? { systemSent: true } : {}),
    skillsSnapshot: params.skillsSnapshot,
  };
  if (!params.storePath) {
    const current = params.sessionEntryHandle
      ? params.sessionEntryHandle.get(params.sessionKey)
      : params.sessionStore?.[params.sessionKey];
    const nextEntry = { ...(current ?? params.currentEntry), ...updates };
    publishReplySessionEntry(params, nextEntry);
    return nextEntry;
  }
  const commitGuard = params.assertGenerationCurrent
    ? composeSessionSourceAssertion([params.assertCurrent, params.assertGenerationCurrent])
    : params.assertCurrent;
  const persistedEntry = await applySessionEntryOperation(
    {
      storePath: params.storePath,
      sessionKey: params.sessionKey,
    },
    { kind: "fields", patch: updates },
    { ...sessionEntryCommitGuardOptions(commitGuard), preserveActivity: true },
  );
  params.assertCurrent?.();
  publishReplySessionEntry(params, persistedEntry ?? undefined);
  return persistedEntry ?? undefined;
}

export async function ensureSkillSnapshot(params: {
  agentId: string;
  reader?: SessionEntryCohortReader;
  sessionEntry?: SessionEntry;
  sessionEntryHandle?: ReplySessionEntryHandle;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  sessionId?: string;
  isFirstTurnInSession: boolean;
  workspaceDir: string;
  executionWorkspaceDir?: string;
  cfg: OpenClawConfig;
  execOverrides?: ExecPolicyOverrides;
  skillFilter?: string[];
  skillOverrides?: Record<string, boolean>;
  assertCurrent?: SessionSourceAssertion;
}): Promise<{
  sessionEntry?: SessionEntry;
  skillsSnapshot?: SessionEntry["skillsSnapshot"];
  systemSent: boolean;
}> {
  const {
    agentId,
    sessionEntry,
    sessionEntryHandle,
    sessionStore,
    sessionKey,
    sessionId,
    isFirstTurnInSession,
    workspaceDir,
    cfg,
    skillFilter,
    skillOverrides,
  } = params;
  const env = captureSessionTranscriptStorageEnvironment(process.env);
  const cwd = process.cwd();
  let assertGenerationCurrent: (() => void) | undefined;
  const assertCurrent = () => {
    params.assertCurrent?.();
    params.reader?.assertAdmitted();
    assertGenerationCurrent?.();
  };
  assertCurrent();

  let nextEntry = sessionEntryHandle?.getCurrent() ?? sessionEntry;
  const execParams = {
    cfg,
    sessionEntry,
    sessionKey,
    agentId,
    execOverrides: params.execOverrides,
  };
  const existingSnapshot = nextEntry?.skillsSnapshot;
  const snapshotState = await withSandboxRuntimeStatusInWorker(
    execParams,
    {
      env,
      cwd,
      assertCurrent,
      reader: params.reader,
      retainReaderGeneration(check) {
        assertGenerationCurrent = check;
      },
    },
    async (sandbox) => {
      assertGenerationCurrent ??= params.reader?.captureGenerationAssertion();
      const execDefaults = await resolvePreparedExecDefaultsAsync(
        prepareExecDefaults(execParams, sandbox),
        () => loadExecApprovalsReadOnlyAsync({ env }),
      );
      assertCurrent();
      const nodeSkillsEligibility = resolveNodeExecEligibility(execParams, execDefaults);
      const result = await resolveReusableWorkspaceSkillSnapshot({
        assertCurrent,
        workspaceDir,
        ...resolveSessionSkillExecutionWorkspace(nextEntry, params.executionWorkspaceDir),
        config: cfg,
        agentId,
        skillFilter,
        skillOverrides,
        resolveEligibility: () => ({
          nodeSkills: nodeSkillsEligibility,
          remote: getRemoteSkillEligibility({ advertiseExecNode: nodeSkillsEligibility.canExec }),
        }),
        existingSnapshot,
        librarySelections: nextEntry?.skillLibrarySelections,
      });
      assertCurrent();
      return result;
    },
  );
  assertCurrent();
  const skillsSnapshot = snapshotState.snapshot;
  if (
    (sessionEntryHandle || sessionStore) &&
    sessionKey &&
    (isFirstTurnInSession || !existingSnapshot || snapshotState.shouldRefresh)
  ) {
    nextEntry = await persistSkillSnapshot({
      ...params,
      assertGenerationCurrent,
      sessionKey,
      currentEntry: nextEntry ?? {
        sessionId: sessionId ?? crypto.randomUUID(),
        updatedAt: Date.now(),
      },
      skillsSnapshot,
    });
    if (!nextEntry) {
      return { sessionEntry: undefined, skillsSnapshot: undefined, systemSent: false };
    }
  }

  if (sessionKey && (sessionEntryHandle || sessionStore)) {
    nextEntry = sessionEntryHandle ? sessionEntryHandle.getCurrent() : sessionStore?.[sessionKey];
  }
  return { sessionEntry: nextEntry, skillsSnapshot, systemSent: nextEntry?.systemSent ?? false };
}

export async function incrementCompactionCount(
  params: Parameters<typeof projectCompactionAccountingPatch>[1] & {
    agentId?: string;
    sessionEntry?: SessionEntry;
    sessionStore?: Record<string, SessionEntry>;
    sessionKey?: string;
    storePath: string;
    expectedSession?: Pick<
      InternalSessionEntry,
      "sessionId" | "lifecycleRevision" | "activeWriterRunId"
    >;
    authorize?: () => boolean;
  },
): Promise<number | undefined> {
  const { sessionStore, sessionKey, storePath, authorize } = params;
  if (!sessionKey || !storePath) {
    return undefined;
  }
  const cachedEntry = sessionStore?.[sessionKey] ?? params.sessionEntry;
  const initial: typeof params.expectedSession = params.expectedSession ?? cachedEntry;
  if (!initial) {
    return undefined;
  }
  const expected = {
    sessionId: initial.sessionId,
    lifecycleRevision: initial.lifecycleRevision,
    activeWriterRunId: initial.activeWriterRunId,
  };
  let committed = false;
  const authorityRevoked = new Error("compaction accounting authority revoked");
  try {
    const persisted = await applySessionEntryOperation(
      { agentId: params.agentId, storePath, sessionKey },
      {
        kind: "compaction-accounting",
        expected,
        accounting: {
          amount: params.amount,
          compactionKind: params.compactionKind,
          now: params.now,
          tokensAfter: params.tokensAfter,
          transcriptByteCompactionLatch: params.transcriptByteCompactionLatch,
        },
      },
      {
        onCommitted: (entry) => {
          committed = true;
          if (sessionStore) {
            sessionStore[sessionKey] = entry;
          }
        },
        workerGuard: {
          assertCurrent: authorize
            ? () => {
                if (!authorize()) {
                  throw authorityRevoked;
                }
              }
            : undefined,
        },
      },
    );
    return committed ? persisted?.compactionCount : undefined;
  } catch (error) {
    if (error === authorityRevoked) {
      return undefined;
    }
    throw error;
  }
}
