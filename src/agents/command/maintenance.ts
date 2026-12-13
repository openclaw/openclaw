import type { FollowupRun } from "../../auto-reply/reply/queue.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntrySourceAssertion } from "../../config/sessions/session-entry-source-authority.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  prepareAgentCommandExecutionIdentity,
  type AgentCommandAdmissionIngress,
} from "../agent-command-execution-identity.js";
import { createSessionMaintenanceFollowup } from "../session-maintenance/run.js";
import type { CommandMaintenanceProfiles } from "./attempt-execution.types.js";
import type { EmbeddedModelSelection } from "./model-selection.js";
import type { PreparedAgentCommandExecution } from "./prepare.js";
import type { EmbeddedSessionState } from "./session-preparation.js";
import type { AgentCommandOpts } from "./types.js";

/** Build a new system-owned request, without retaining foreground callbacks or writer custody. */
export function createCommandMaintenanceFollowup(params: {
  prepared: PreparedAgentCommandExecution;
  sessionEntry: SessionEntry;
  embeddedSessionState: EmbeddedSessionState;
  provider: string;
  model: string;
  thinkLevel: FollowupRun["run"]["thinkLevel"];
  /** The selected route's catalog; maintenance budgets its declared context window. */
  thinkingCatalog: FollowupRun["run"]["thinkingCatalog"];
  profiles: CommandMaintenanceProfiles;
  /** The command's trusted source owner status; it selects only the flush memory audience. */
  senderIsOwner: boolean | undefined;
  operatorAuthority?: FollowupRun["operatorAuthority"];
}): FollowupRun {
  const { prepared, sessionEntry } = params;
  return createSessionMaintenanceFollowup({
    run: {
      agentId: prepared.sessionAgentId,
      agentDir: prepared.agentDir,
      workspaceDir: prepared.workspaceDir,
      cwd: prepared.cwd,
      messageProvider: params.embeddedSessionState.runContext.messageChannel,
      agentAccountId: params.embeddedSessionState.runContext.accountId,
      chatType: sessionEntry.chatType,
      sessionUserProfileId: params.profiles.sessionUserProfileId,
      groupId: params.embeddedSessionState.runContext.groupId ?? undefined,
      groupChannel: params.embeddedSessionState.runContext.groupChannel ?? undefined,
      groupSpace: params.embeddedSessionState.runContext.groupSpace ?? undefined,
      skillsSnapshot: params.embeddedSessionState.skillsSnapshot,
      thinkingCatalog: params.thinkingCatalog,
      thinkLevel: params.thinkLevel,
      verboseLevel: params.embeddedSessionState.resolvedVerboseLevel ?? "off",
      timeoutMs: prepared.timeoutMs,
      senderIsOwner: params.senderIsOwner,
      ...(params.operatorAuthority ? { operatorAuthority: params.operatorAuthority } : {}),
    },
    sessionEntry,
    cfg: prepared.cfg,
    sessionKey: prepared.sessionKey,
    provider: params.provider,
    model: params.model,
    auth: params.profiles,
  });
}

type CommandPreflight = {
  prepared: PreparedAgentCommandExecution;
  opts: AgentCommandOpts;
  sessionEntry?: SessionEntry;
  embeddedSessionState: EmbeddedSessionState;
  modelSelection: EmbeddedModelSelection;
  lifecycleGeneration: string;
};

/** Bind recovery and runtime preparation to the session the command runs on. */
export function prepareCommandForegroundRun(
  params: CommandPreflight & { ingress: AgentCommandAdmissionIngress },
) {
  params.opts.abortSignal?.throwIfAborted();
  const entry = params.sessionEntry;
  const prepared = {
    ...params.prepared,
    ...(entry ? { sessionId: entry.sessionId, sessionEntry: entry } : {}),
  };
  if (entry && entry.sessionId !== params.prepared.sessionId) {
    params.modelSelection.sessionEntryForAttempt = {
      ...(params.modelSelection.sessionEntryForAttempt ?? entry),
      sessionId: entry.sessionId,
      lifecycleRevision: entry.lifecycleRevision,
    };
    params.modelSelection.sessionFile = prepared.sessionKey ?? entry.sessionId;
  }
  params.modelSelection.sessionEntry = entry;
  params.embeddedSessionState.sessionEntry = entry;
  return {
    prepared,
    admission: prepareAgentCommandExecutionIdentity({
      opts: params.opts,
      prepared,
      ingress: params.ingress,
      lifecycleGeneration: params.lifecycleGeneration,
    }),
  };
}

export async function readCommandMemoryCheckpointSessionEntry(params: {
  agentId: string;
  sessionKey?: string;
  storePath?: string;
  sessionStore?: Record<string, SessionEntry>;
  sessionEntry?: SessionEntry;
  sessionId: string;
  assertCurrent: () => void;
}): Promise<SessionEntry | undefined> {
  params.assertCurrent();
  if (!params.sessionKey || !params.storePath) {
    return (
      (params.sessionKey ? params.sessionStore?.[params.sessionKey] : undefined) ??
      params.sessionEntry
    );
  }
  const { sessionKey, storePath } = params;
  const sourceMoved = Symbol("source-session-moved");
  try {
    return await withSessionEntryReadOnlyInWorker(
      { agentId: params.agentId, storePath, sessionKey, readConsistency: "latest" },
      params.assertCurrent,
      async (read, owner) => {
        if (!read.ok) {
          throw read.error;
        }
        if (!read.value) {
          return undefined;
        }
        const source = captureSessionEntrySourceAssertion({
          scope: {
            agentId: params.agentId,
            sessionKey,
            storePath: owner.source?.path ?? storePath,
          },
          readSource: owner.source,
          expected: { sessionId: params.sessionId },
          fields: ["sessionId"],
          assertCurrent: params.assertCurrent,
          assertHostCurrent: params.assertCurrent,
          refuse: () => {
            throw sourceMoved;
          },
        });
        const authority = await source.prepareSessionSource();
        try {
          authority.assertCurrent();
          return read.value;
        } finally {
          authority.release?.();
        }
      },
    );
  } catch (error) {
    if (error === sourceMoved) {
      return undefined;
    }
    throw error;
  }
}
