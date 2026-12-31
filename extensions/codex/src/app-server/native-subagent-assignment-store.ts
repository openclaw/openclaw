import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createPreparedNativeSessionBindingAuthority } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import type { captureSessionEntryCurrentCheckAsync } from "openclaw/plugin-sdk/session-binding-runtime";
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
