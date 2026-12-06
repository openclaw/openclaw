import assert from "node:assert/strict";
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawStateDatabaseAsync,
} from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach } from "vitest";
import {
  createCodexNativeSubagentHistoryOwner,
  type CodexNativeSubagentHistoryOwner,
} from "./native-subagent-history-owner.js";
import type { CodexNativeSubagentPendingAssignment as Assignment } from "./native-subagent-pending-assignments.js";
import type { CodexNativeSubagentSubmission as Submission } from "./native-subagent-submission.js";
import { createLazyCodexAppServerBindingStore } from "./session-binding-store.js";
import {
  CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
  CODEX_APP_SERVER_BINDING_NAMESPACE,
  createCodexAppServerBindingStore,
  type CodexAppServerThreadBinding,
} from "./session-binding.js";
import { createCodexSqliteTestBindingStateStore } from "./session-binding.sqlite.test-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    cleanup();
  }),
);
export const currentAuthority = () => undefined;
export const recordSubmission = "record-native-subagent-submission";
export const consumeSubmission = "consume-native-subagent-submission";
export const identity = {
  kind: "session" as const,
  agentId: "main",
  sessionId: "parent-session",
  sessionKey: "agent:main:submission-test",
};
export const binding = {
  threadId: "parent-thread",
  cwd: "/workspace",
  appServerRuntimeFingerprint: "runtime-one",
};
export const receipt: Submission = {
  parentTurnId: "parent-turn",
  callId: "call-one",
  childThreadId: "child-thread",
  submissionId: "child-turn-b",
  predecessorRunId: "codex-thread:child-thread:turn:child-turn-a",
  predecessorNativeTurnId: "child-turn-a",
};
export function makeAssignment(
  owner: CodexNativeSubagentHistoryOwner,
  overrides: Partial<Assignment> = {},
): Assignment {
  return {
    runId: "codex-thread:child-thread:turn:child-turn-b",
    childThreadId: receipt.childThreadId,
    nativeTurnId: receipt.submissionId,
    nativeParentThreadId: binding.threadId,
    owner,
    ...overrides,
  };
}

export function openState(root: string) {
  return createCodexSqliteTestBindingStateStore({
    namespace: CODEX_APP_SERVER_BINDING_NAMESPACE,
    maxEntries: CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
    overflowPolicy: "reject-new",
    env: { ...process.env, OPENCLAW_STATE_DIR: root },
  });
}

export async function reopenStore(root: string) {
  await closeOpenClawStateDatabaseAsync();
  resetPluginStateStoreForTests();
  const state = openState(root);
  return { state, store: createLazyCodexAppServerBindingStore(state) };
}

export async function fixture(initialReceipt?: Submission) {
  const root = tempDirs.make("codex-native-submission-");
  const state = openState(root);
  let store = createCodexAppServerBindingStore(state);
  const boundMutate = store.mutate.bind(store, identity);
  const mutate = (...args: Parameters<typeof boundMutate>) => store.mutate(identity, ...args);
  const owner = createCodexNativeSubagentHistoryOwner({
    parentThreadId: binding.threadId,
    sessionId: identity.sessionId,
    lifecycleRevision: "revision-one",
    binding,
  });
  assert(owner, "The fixture binding must have a history owner.");
  const assertCurrent = () => {
    if (store.read(identity)?.threadId !== binding.threadId) {
      throw new Error("Cancellation binding changed");
    }
  };
  const authority = { assertCurrent, assertCurrentAsync: async () => assertCurrent() };
  const assignmentStore = {
    ...authority,
    read: () => store.readNativeSubagentAssignments?.(identity, owner) ?? Promise.resolve([]),
    record: (assignment: Assignment, guard: () => void = currentAuthority) =>
      mutate({ kind: "record-native-subagent-assignment", owner, assignment }, guard),
    consume: (assignment: Assignment, guard: () => void) =>
      mutate({ kind: "consume-native-subagent-assignment", owner, assignment }, guard),
  };
  const submissionStore = {
    ...authority,
    read: () => store.readNativeSubagentSubmissions(identity, owner),
    record: (value: Submission, guard: () => void = currentAuthority) =>
      mutate({ kind: recordSubmission, owner, receipt: value }, guard),
    consume: (value: Submission, guard: () => void) =>
      mutate({ kind: consumeSubmission, owner, receipt: value }, guard),
  };
  await mutate({ kind: "set", binding });
  if (initialReceipt) {
    await submissionStore.record(initialReceipt);
  }
  return {
    root,
    state,
    store,
    owner,
    mutate,
    assertCurrent,
    assignmentStore,
    submissionStore,
    reopen: async () => {
      ({ store } = await reopenStore(root));
    },
    rotate: (threadId: string) =>
      mutate({
        kind: "replace-thread",
        expectedThreadId: binding.threadId,
        binding: { ...binding, threadId },
      }),
    patch: (patch: Partial<Omit<CodexAppServerThreadBinding, "threadId">>) =>
      mutate({ kind: "patch", threadId: binding.threadId, patch }),
    recordAssignment: assignmentStore.record,
    recordReceipt: submissionStore.record,
    readAssignments: assignmentStore.read,
    readSubmissions: submissionStore.read,
  };
}
