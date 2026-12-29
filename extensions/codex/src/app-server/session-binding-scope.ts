import type { CodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import type { CodexNativeSubagentPendingAssignment } from "./native-subagent-pending-assignments.js";
import type { CodexAppServerBindingIdentity } from "./session-binding-record.js";
import type { CodexAppServerBindingStore } from "./session-binding.js";

export function scopeCodexRunBindingStore(params: {
  bindingStore: CodexAppServerBindingStore;
  logicalIdentity: Extract<CodexAppServerBindingIdentity, { kind: "session" }>;
  physicalIdentity: Extract<CodexAppServerBindingIdentity, { kind: "session" }>;
}): CodexAppServerBindingStore {
  const mapSessionIdentity = (
    identity: Extract<CodexAppServerBindingIdentity, { kind: "session" }>,
  ) =>
    identity.agentId === params.logicalIdentity.agentId &&
    identity.sessionId === params.logicalIdentity.sessionId &&
    identity.sessionKey?.trim() === params.logicalIdentity.sessionKey?.trim()
      ? params.physicalIdentity
      : identity;
  const mapIdentity = (identity: CodexAppServerBindingIdentity) =>
    identity.kind === "session" ? mapSessionIdentity(identity) : identity;
  const mapHistoryOwner = (
    identity: CodexAppServerBindingIdentity,
    owner: CodexNativeSubagentHistoryOwner,
  ): CodexNativeSubagentHistoryOwner => {
    const mapped = mapIdentity(identity);
    return identity.kind === "session" &&
      mapped.kind === "session" &&
      owner.sessionId === identity.sessionId
      ? { ...owner, sessionId: mapped.sessionId }
      : owner;
  };
  const mapAssignment = (
    identity: CodexAppServerBindingIdentity,
    row: CodexNativeSubagentPendingAssignment,
  ) => ({
    ...row,
    owner: mapHistoryOwner(identity, row.owner),
  });
  return {
    ...params.bindingStore,
    read: (identity) => params.bindingStore.read(mapIdentity(identity)),
    readAsync: (identity) => params.bindingStore.readAsync(mapIdentity(identity)),
    prepareRead: (identity) => params.bindingStore.prepareRead(mapIdentity(identity)),
    prepareNativeSubagentGuard: (identity, owner) =>
      params.bindingStore.prepareNativeSubagentGuard(
        mapIdentity(identity),
        mapHistoryOwner(identity, owner),
      ),
    prepareThreadOwnerGuard: (identity, owner) =>
      params.bindingStore.prepareThreadOwnerGuard(mapIdentity(identity), owner),
    readMany: (identities) => params.bindingStore.readMany(identities.map(mapIdentity)),
    readNativeSubagentAssignments: async (identity, owner, childThreadId, onAcknowledged) => {
      const restore = (row: CodexNativeSubagentPendingAssignment) => ({
        ...row,
        owner: { ...row.owner, sessionId: owner.sessionId },
      });
      const rows = await params.bindingStore.readNativeSubagentAssignments?.(
        mapIdentity(identity),
        mapHistoryOwner(identity, owner),
        childThreadId,
        onAcknowledged && ((entry) => onAcknowledged(restore(entry))),
      );
      return (rows ?? []).map(restore);
    },
    readNativeSubagentSubmissions: (identity, owner) =>
      params.bindingStore.readNativeSubagentSubmissions(
        mapIdentity(identity),
        mapHistoryOwner(identity, owner),
      ),
    hasOtherThreadOwner: (threadId, identity) =>
      params.bindingStore.hasOtherThreadOwner(
        threadId,
        identity ? mapIdentity(identity) : undefined,
      ),
    mutate: (identity, mutation, assertCurrent, authority) =>
      params.bindingStore.mutate(
        mapIdentity(identity),
        mutation.kind === "record-native-subagent-assignment" ||
          mutation.kind === "consume-native-subagent-assignment"
          ? {
              ...mutation,
              owner: mapHistoryOwner(identity, mutation.owner),
              assignment: mapAssignment(identity, mutation.assignment),
              // Conditional writes compare both saved owners in the physical store.
              // A logical peer would make a matching transaction look stale.
              ...(mutation.kind === "record-native-subagent-assignment" && mutation.firstTurn
                ? { firstTurn: mapAssignment(identity, mutation.firstTurn) }
                : {}),
              ...(mutation.kind === "consume-native-subagent-assignment" && mutation.supersededBy
                ? { supersededBy: mapAssignment(identity, mutation.supersededBy) }
                : {}),
            }
          : mutation.kind === "record-native-subagent-submission" ||
              mutation.kind === "consume-native-subagent-submission"
            ? { ...mutation, owner: mapHistoryOwner(identity, mutation.owner) }
            : mutation,
        assertCurrent,
        authority,
      ),
    prepareSessionGenerationReclaim: (identity) =>
      params.bindingStore.prepareSessionGenerationReclaim(mapSessionIdentity(identity)),
    adoptSessionGeneration: (identity, expectedPreviousSessionId, assertCurrent, authority) =>
      params.bindingStore.adoptSessionGeneration(
        mapSessionIdentity(identity),
        expectedPreviousSessionId,
        assertCurrent,
        authority,
      ),
    resetSessionGeneration: (identity) =>
      params.bindingStore.resetSessionGeneration(mapSessionIdentity(identity)),
    retireSessionGeneration: (identity) =>
      params.bindingStore.retireSessionGeneration(mapSessionIdentity(identity)),
    withSessionDeletion: (identity, assertCurrent, run) =>
      params.bindingStore.withSessionDeletion(mapSessionIdentity(identity), assertCurrent, run),
    withThreadArchiveFence: (run) => params.bindingStore.withThreadArchiveFence(run),
    withLease: (identity, run, options) =>
      params.bindingStore.withLease(mapIdentity(identity), run, options),
  };
}
