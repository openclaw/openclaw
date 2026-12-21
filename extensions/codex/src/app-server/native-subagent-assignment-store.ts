import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createPreparedNativeSessionBindingAuthority } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import type { captureSessionEntryCurrentCheckAsync } from "openclaw/plugin-sdk/session-binding-runtime";
import { appendSessionTranscriptMessageByIdentityStrict } from "openclaw/plugin-sdk/session-transcript-runtime";
import type { CodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import type { CodexNativeSubagentAssignmentStore } from "./native-subagent-pending-assignments.js";
import type { CodexNativeSubagentSubmissionStore } from "./native-subagent-submission.js";
import type {
  CodexAppServerBindingIdentity,
  CodexAppServerBindingStore,
  CodexBindingAuthority,
} from "./session-binding.js";

export function createNativeSubagentSessionAuthority(
  parent: Awaited<ReturnType<typeof captureSessionEntryCurrentCheckAsync>> | undefined,
): CodexBindingAuthority | undefined {
  if (!parent) {
    return undefined;
  }
  return createPreparedNativeSessionBindingAuthority({
    lineage: [],
    source: parent.source,
    entryChecks: parent.entryCurrent ? [parent.entryCurrent] : [],
    assertCurrent: () => parent.source.assertScopeCurrent(),
  });
}

export function createNativeSubagentAssignmentStore(params: {
  bindingStore: CodexAppServerBindingStore;
  assertBindingCurrent: () => void;
  identity: CodexAppServerBindingIdentity;
  owner: CodexNativeSubagentHistoryOwner;
  assertLifecycleCurrentAsync?: () => Promise<void>;
  authority?: CodexBindingAuthority;
}): CodexNativeSubagentAssignmentStore {
  const { bindingStore, identity, owner } = params;
  const assertCurrent = params.assertBindingCurrent;
  const assertCurrentAsync = async () => {
    await params.assertLifecycleCurrentAsync?.();
    assertCurrent();
  };
  return {
    assertCurrent,
    assertCurrentAsync,
    read: async (childThreadId, onAcknowledged) => {
      const assignments =
        (await bindingStore.readNativeSubagentAssignments?.(
          identity,
          owner,
          childThreadId,
          onAcknowledged,
        )) ?? [];
      await assertCurrentAsync();
      return assignments;
    },
    record: (assignment, assertSourceCurrent, condition) =>
      bindingStore.mutate(
        identity,
        { kind: "record-native-subagent-assignment", owner, assignment, ...condition },
        assertSourceCurrent,
        params.authority,
      ),
    consume: async (assignment, assertSourceCurrent, reason) => {
      const undelivered = reason && "status" in reason ? reason : undefined;
      const applied = await bindingStore.mutate(
        identity,
        {
          kind: "consume-native-subagent-assignment",
          owner,
          assignment,
          ...(undelivered ? { undelivered: true } : {}),
          ...(reason && !("status" in reason) ? reason : {}),
        },
        assertSourceCurrent,
        params.authority,
      );
      if (applied && undelivered) {
        embeddedAgentLog.warn("Native subagent completion retired without delivery", {
          childThreadId: assignment.childThreadId,
          nativeTurnId: assignment.nativeTurnId,
          status: undelivered.status,
          childSessionKey: assignment.runId,
        });
        try {
          if (identity.kind !== "session" || !identity.sessionKey || !params.authority) {
            throw new Error("Native completion has no parent transcript authority.");
          }
          const note = await appendSessionTranscriptMessageByIdentityStrict({
            agentId: identity.agentId,
            sessionId: owner.sessionId,
            sessionKey: identity.sessionKey,
            preparation: { source: params.authority.prepared.source },
            updateMode: "inline",
            message: {
              role: "custom",
              customType: "openclaw.system-note",
              display: true,
              content:
                `A Codex subagent finished with status ${undelivered.status}, but its result couldn't be delivered to this chat, and OpenClaw has stopped trying. Its result is in the subagent's Codex thread history (thread ${assignment.childThreadId}${assignment.nativeTurnId ? `, turn ${assignment.nativeTurnId}` : ""}; child session key: ${assignment.runId}).`.slice(
                  0,
                  2_048,
                ),
              timestamp: Date.now(),
              idempotencyKey: `codex-undelivered:${owner.lifecycleRevision ?? owner.sessionId}:${assignment.childThreadId}:${assignment.nativeTurnId ?? "initial"}`,
            },
          });
          if (note.kind !== "result") {
            throw new Error(`Native completion note was ${note.kind}.`);
          }
        } catch (error) {
          embeddedAgentLog.warn("Could not persist native completion retirement note", {
            childSessionKey: assignment.runId,
            error: formatErrorMessage(error),
          });
        }
      }
      return applied;
    },
  };
}

export function createNativeSubagentSubmissionStore(params: {
  bindingStore: CodexAppServerBindingStore;
  assertBindingCurrent: () => void;
  identity: CodexAppServerBindingIdentity;
  owner: CodexNativeSubagentHistoryOwner;
  assertLifecycleCurrentAsync: () => Promise<void>;
  authority?: CodexBindingAuthority;
}): CodexNativeSubagentSubmissionStore {
  const { bindingStore, identity, owner } = params;
  const assertCurrent = params.assertBindingCurrent;
  return {
    assertCurrent,
    assertCurrentAsync: async () => {
      await params.assertLifecycleCurrentAsync();
      assertCurrent();
    },
    read: () => bindingStore.readNativeSubagentSubmissions(identity, owner),
    record: (receipt, assertSourceCurrent) =>
      bindingStore.mutate(
        identity,
        { kind: "record-native-subagent-submission", owner, receipt },
        assertSourceCurrent,
        params.authority,
      ),
    consume: (receipt, assertSourceCurrent) =>
      bindingStore.mutate(
        identity,
        { kind: "consume-native-subagent-submission", owner, receipt },
        assertSourceCurrent,
        params.authority,
      ),
  };
}
