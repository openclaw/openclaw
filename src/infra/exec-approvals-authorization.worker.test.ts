import path from "node:path";
import { MessageChannel } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { publishAgentDeletionJournalStatus } from "../state/agent-deletion-journal-status.js";
import * as stateDatabase from "../state/openclaw-state-db.js";
import type { WorkerWriteOperationContext } from "../state/worker-operation-registry.js";
import { sha256HexPrefixCore } from "./crypto-digest.js";
import { buildExecApprovalPolicyRuleKey } from "./exec-approval-policy-snapshot.js";
import { createExecApprovalPolicySnapshot } from "./exec-approvals-allow-always.js";
import { commitExecAuthorizationsInWorker } from "./exec-approvals-authorization.worker.js";
import type { ExecAuthorizationCommitInput } from "./exec-approvals-contracts.js";
import type { ExecApprovalsFile } from "./exec-approvals-core.js";
import { currentPolicyExec } from "./exec-approvals-current-policy.test-support.js";
import {
  snapshotFromExecApprovalsDatabase,
  writeExecApprovalsConfigRow,
} from "./exec-approvals-sqlite.js";
import { buildCwdBoundHashedArgPattern } from "./exec-command-resolution.js";
import * as workerAdmission from "./sqlite-worker-operation-admission.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(() => {
    vi.restoreAllMocks();
    stateDatabase.closeOpenClawStateDatabaseForTest();
    cleanup();
  }),
);
beforeEach(() => {
  vi.spyOn(workerAdmission, "requestSqliteWorkerOperationAdmission").mockImplementation(() => {});
});
const entry = { id: "echo", pattern: "/usr/bin/echo" };
const input = currentPolicyExec("echo first");
const usage = { ...input, matches: [entry] };
const changed = { ok: false, message: "Exec approval changed before execution" };
function fixture(agents: ExecApprovalsFile["agents"] = { main: { allowlist: [entry] } }) {
  const root = tempDirs.make("openclaw-exec-authorization-batch-");
  const options = {
    path: path.join(root, "state", "openclaw.sqlite"),
    env: { OPENCLAW_STATE_DIR: root },
  };
  const database = stateDatabase.openOpenClawStateDatabase(options);
  const save = (file: ExecApprovalsFile) => writeExecApprovalsConfigRow({ db: database.db, file });
  save({ version: 1, agents });
  const writes = vi.spyOn(stateDatabase, "runOpenClawStateWriteTransaction");
  const context: WorkerWriteOperationContext = {
    open: () => database,
    writeAdmitted: () => {
      throw new Error("Exec authorizations retain their custom admission");
    },
    stateOptions: () => options,
    write: (operation, transactionOptions) => {
      const { port1, port2 } = new MessageChannel();
      try {
        const write = stateDatabase.runOpenClawStateWriteTransaction;
        return workerAdmission.withSqliteWorkerOperationAdmission({ port: port1 }, () =>
          write(operation, { ...options, database }, transactionOptions),
        );
      } finally {
        port1.close();
        port2.close();
      }
    },
  };
  const commit = (...items: ExecAuthorizationCommitInput[]) =>
    commitExecAuthorizationsInWorker({ items }, context);
  return { database, save, writes, commit };
}

it("does not acquire writer admission for an unchanged authorization batch", () => {
  const { commit, writes } = fixture();
  expect(commit(input, input)).toEqual([{ ok: true }, { ok: true }]);
  expect(writes).not.toHaveBeenCalled();
});

it("rechecks the shell independently of a saved command and its usage metadata", () => {
  const receiver = { pattern: "/tools/sh", argPattern: "^-c " };
  const saved = {
    pattern: "=command:" + sha256HexPrefixCore(input.command, 16),
    source: "allow-always" as const,
  };
  const { commit, save, writes } = fixture({ main: { allowlist: [receiver, saved] } });
  const approved = {
    ...input,
    authorization: {
      ...input.authorization,
      requireExactCommandApproval: true,
      receiverRuleKey: buildExecApprovalPolicyRuleKey(receiver),
    },
  };
  expect(commit(approved)).toEqual([{ ok: true }]);
  expect(writes).not.toHaveBeenCalled();
  for (const changedReceiver of [
    [],
    [{ ...receiver, source: "allow-always" as const }],
    [{ ...receiver, argPattern: "^-ec " }],
  ]) {
    save({ version: 1, agents: { main: { allowlist: [...changedReceiver, saved] } } });
    expect(commit(approved)).toEqual([changed]);
  }
});

it.skipIf(process.platform === "win32")(
  "rejects a pending shell permission that requires renewal without rejecting a manual rule",
  () => {
    const shell = "/tools/bash";
    const current = buildCwdBoundHashedArgPattern([shell, "-c", input.command], "/work");
    const previous = current.replace(":v2:", ":v1:");
    const { commit, save } = fixture();
    const check = (argPattern: string, generated: boolean) => {
      const rule = {
        pattern: shell,
        argPattern,
        ...(generated ? { source: "allow-always" as const } : {}),
      };
      save({ version: 1, agents: { main: { allowlist: [rule] } } });
      return commit({
        ...input,
        authorization: {
          ...input.authorization,
          receiverRuleKey: buildExecApprovalPolicyRuleKey(rule),
        },
      });
    };
    expect(check(previous, true)).toEqual([changed]);
    expect(check(current, true)).toEqual([{ ok: true }]);
    expect(check(previous, false)).toEqual([{ ok: true }]);
  },
);

it("coalesces usage writes and rereads policy after writer admission", () => {
  const write = stateDatabase.runOpenClawStateWriteTransaction;
  const { commit, save, writes } = fixture();
  writes.mockImplementationOnce((operation, owner, transactionOptions) => {
    save({ version: 1, defaults: { security: "deny" } });
    return write(operation, owner, transactionOptions);
  });
  const outcomes = commit(usage, { ...usage, command: "echo last" });
  expect(writes).toHaveBeenCalledTimes(1);
  expect(outcomes).toEqual([changed, changed]);
});

it("commits accepted usage once and preserves the agent deletion fence", () => {
  const { commit, database, writes } = fixture({
    main: { allowlist: [entry] },
    deleted: { allowlist: [entry] },
  });
  database.db
    .prepare(
      "INSERT INTO agent_deletion_journal(agent_id,operation_id,agent_dir,workspace_dir,sessions_dir,created_at) VALUES('deleted','deletion','/agent','/workspace','/sessions',1)",
    )
    .run();
  publishAgentDeletionJournalStatus(database.db, "deleted", "pending");
  const outcomes = commit(
    usage,
    { ...usage, agentId: "deleted" },
    { ...usage, command: "echo last" },
  );
  expect(writes).toHaveBeenCalledTimes(1);
  expect(outcomes).toMatchObject([{ ok: true }, { ok: false }, { ok: true }]);
  const { agents } = snapshotFromExecApprovalsDatabase(database.db).file;
  expect(agents?.main?.allowlist?.[0]?.lastUsedCommand).toBe("echo last");
  expect(agents?.deleted?.allowlist).toEqual([entry]);
});

it.each(["explicit-approval", "auto-review"] as const)(
  "rejects %s usage without its delayed policy snapshot",
  (source) => {
    const { commit, database } = fixture();
    expect(commit({ ...usage, authorization: { ...input.authorization, source } })).toEqual([
      changed,
    ]);
    expect(snapshotFromExecApprovalsDatabase(database.db).file.agents?.main?.allowlist).toEqual([
      entry,
    ]);
  },
);

it("blocks new durable grants without disabling existing grants or one-time approvals", () => {
  const durableEntry = { ...entry, source: "allow-always" as const };
  const { commit, database, save } = fixture();
  const file: ExecApprovalsFile = {
    version: 1,
    defaults: { security: "allowlist", ask: "on-miss", allowAlways: false },
    agents: { main: { allowlist: [durableEntry] } },
  };
  save(file);
  const existing = {
    ...usage,
    authorization: { ...usage.authorization, ask: "on-miss" as const },
  };
  expect(commit(existing)).toEqual([{ ok: true }]);
  const once: ExecAuthorizationCommitInput = {
    ...input,
    authorization: {
      source: "explicit-approval",
      security: "allowlist",
      ask: "on-miss",
      allowlistSatisfied: false,
      policySnapshot: createExecApprovalPolicySnapshot({ file, agentId: "main" }),
    },
  };
  expect(commit(once)).toEqual([{ ok: true }]);
  const before = snapshotFromExecApprovalsDatabase(database.db).raw;
  expect(
    commit({
      ...once,
      allowAlwaysDecision: { kind: "patterns", patterns: [{ pattern: "/usr/bin/new-command" }] },
    }),
  ).toEqual([{ ok: false, message: "Allow always is disabled by host policy" }]);
  expect(snapshotFromExecApprovalsDatabase(database.db).raw).toBe(before);
  save({ ...file, agents: { main: { allowlist: [] } } });
  expect(commit(existing)).toEqual([changed]);
  expect(commit(once)).toEqual([changed]);
});

it("invalidates a pending permanent decision when the host disables new grants", () => {
  const { commit, database, save } = fixture();
  const file = snapshotFromExecApprovalsDatabase(database.db).file;
  const pending: ExecAuthorizationCommitInput = {
    ...input,
    authorization: {
      ...input.authorization,
      source: "explicit-approval",
      policySnapshot: createExecApprovalPolicySnapshot({ file, agentId: "main" }),
    },
    allowAlwaysDecision: { kind: "patterns", patterns: [{ pattern: "/usr/bin/new-command" }] },
  };
  save({ ...file, defaults: { allowAlways: false } });
  const before = snapshotFromExecApprovalsDatabase(database.db).raw;
  expect(commit(pending)).toEqual([changed]);
  expect(snapshotFromExecApprovalsDatabase(database.db).raw).toBe(before);
});
