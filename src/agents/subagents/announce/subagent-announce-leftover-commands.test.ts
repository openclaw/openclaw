import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  adoptSelectedSystemEventEntries,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../../infra/system-events.js";
import {
  acknowledgeNotifyOnExitFrom,
  addSession,
  clearFinishedSessionsForScopes,
  getFinishedSession,
  listFinishedSessions,
  markBackgrounded,
  markCancellationRequested,
  markExited,
  settleExecSessionFinalization,
  type ProcessSession,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import { maybeNotifyOnExit } from "../../bash-tools.exec-notify.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { settlePendingSubagentProcessTask } from "../registry/subagent-registry-execution-cleanup.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { seedSubagentRunForReadTest } from "../registry/subagent-registry.test-helpers.js";
import { readChildCompletionFindings } from "./subagent-announce-output.js";

const childSessionKey = "agent:main:subagent:leftover";
const startedAt = 1_000_000;
const endedAt = startedAt + 90_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(startedAt);
});

afterEach(() => {
  subagentRuns.clear();
  resetProcessRegistryForTests();
  resetSystemEventsForTest();
  vi.useRealTimers();
});

function startCommand(
  id: string,
  command: string,
  at: number,
  scope = childSessionKey,
): ProcessSession {
  vi.setSystemTime(at);
  const session = createProcessSessionFixture({ id, command, startedAt: at });
  Object.assign(session, {
    scopeKey: scope,
    sessionKey: scope,
    agentId: "main",
  });
  addSession(session);
  markBackgrounded(session);
  return session;
}

function exitCommand(session: ProcessSession, code: number, at: number) {
  vi.setSystemTime(at);
  markExited(session, code, null, code === 0 ? "completed" : "failed");
}

async function readFindings(
  overrides: Partial<Parameters<typeof createSubagentRunRecord>[0]> = {},
) {
  vi.setSystemTime(Math.max(Date.now(), endedAt + 5_000));
  seedSubagentRunForReadTest({
    runId: "leftover-run",
    childSessionKey,
    childAgentId: "main",
    childSessionIdentity: { sessionId: "leftover-session" },
    requesterStorePath: "/tmp/leftover-requester-store",
    controllerStorePath: "/tmp/leftover-requester-store",
    createdAt: startedAt,
    startedAt,
    endedAt,
    outcome: { status: "ok" },
    completion: { required: true, resultText: "Tests are running in the background." },
    ...overrides,
  });
  const run = subagentRuns.get("leftover-run")!;
  return (await readChildCompletionFindings([run], () => run)).text ?? "";
}

it("tells the requester which commands the finished child left running or never read", async () => {
  startCommand("tests", "bash scripts/run-tests.sh --all", startedAt + 10_000);
  const server = startCommand("server", "node scripts/serve.js", startedAt + 20_000);
  server.cleanupUncertain = true;
  exitCommand(
    startCommand("lint", "bash scripts/lint.sh", startedAt + 20_000),
    3,
    startedAt + 21_000,
  );
  const polled = startCommand("build", "pnpm build", startedAt + 30_000);
  exitCommand(polled, 0, startedAt + 31_000);
  polled.terminalPollObserved = true;
  startCommand("late", "sleep 600", endedAt + 1_000);

  const text = await readFindings();

  expect(text).toContain("Tests are running in the background.");
  expect(text).toContain(
    [
      "Commands left behind:",
      "<prompt-data>",
      "Command status:",
      "- bash scripts/run-tests.sh (ran 1m25s, still running)",
      "- node scripts/serve.js (ran 1m15s, stop not confirmed)",
      "",
      "Commands that exited; the worker never received the result:",
      "- bash scripts/lint.sh (code 3)",
      "</prompt-data>",
    ].join("\n"),
  );
  expect(text).not.toContain("pnpm build");
  expect(text).not.toContain("sleep 600");
});

it("reports a yielded command's exit whose wake never completed a child turn", async () => {
  const typecheck = startCommand("typecheck", "pnpm tsgo", startedAt + 20_000);
  typecheck.resumesYieldedRun = true;
  exitCommand(typecheck, 2, startedAt + 40_000);

  expect(await readFindings()).toContain("- pnpm tsgo (code 2)");
});

it("counts an exit notice the child's turn adopted as received, and reports nothing for a visible session", async () => {
  const lint = startCommand("lint", "bash scripts/lint.sh", startedAt + 20_000);
  exitCommand(lint, 3, startedAt + 21_000);
  await maybeNotifyOnExit(lint, "failed", true);
  const queued = peekSystemEventEntries(childSessionKey);
  expect(queued).toHaveLength(1);
  adoptSelectedSystemEventEntries(childSessionKey, queued);

  expect(await readFindings()).not.toContain("Commands left behind");

  startCommand("tests", "bash scripts/run-tests.sh", startedAt + 10_000);
  expect(await readFindings({ spawnMode: "session" })).not.toContain("Commands left behind");
});

function finishUnrelatedCommands(count: number) {
  for (let i = 0; i < count; i++) {
    const noise = startCommand("noise-" + i, "unrelated", startedAt + 10 + i, "agent:main:main");
    exitCommand(noise, 0, startedAt + 11 + i);
  }
}

it("keeps unread exits in the parent's report when other sessions evict the output", async () => {
  const lint = startCommand("lint", "pnpm lint", startedAt);
  lint.startedByTaskRunId = "leftover-run";
  exitCommand(lint, 3, startedAt + 1);
  const other = startCommand("other", "pnpm other", startedAt + 2);
  other.startedByTaskRunId = "other-run";
  exitCommand(other, 1, startedAt + 3);
  const build = startCommand("build", "pnpm build", startedAt + 4);
  exitCommand(build, 2, startedAt + 5);
  await maybeNotifyOnExit(build, "failed", true);
  finishUnrelatedCommands(50);
  expect(listFinishedSessions()).toHaveLength(50);
  expect(getFinishedSession(lint.id)).toBeUndefined();
  const text = await readFindings();
  expect(text).toContain("- pnpm lint (code 3)\n- pnpm build (code 2)");
  expect(text).not.toContain("pnpm other");

  adoptSelectedSystemEventEntries(childSessionKey, peekSystemEventEntries(childSessionKey));
  const afterDelivery = await readFindings();
  expect(afterDelivery).toContain("- pnpm lint (code 3)");
  expect(afterDelivery).not.toContain("pnpm build");
  clearFinishedSessionsForScopes([childSessionKey]);
  expect(await readFindings()).not.toContain("Commands left behind");
});

it("counts pruned and retained results together until the original expiry", async () => {
  for (let i = 0; i < 6; i++) {
    exitCommand(startCommand("check-" + i, "check " + i, startedAt + i), i, startedAt + i + 1);
  }
  finishUnrelatedCommands(49);
  expect(getFinishedSession("check-4")).toBeUndefined();
  const retained = getFinishedSession("check-5")!;
  const text = await readFindings();
  expect(text).toContain("- check 0 (code 0)");
  expect(text).toContain("- check 4 (code 4)\n- 1 more not shown");
  vi.setSystemTime(retained.expiresAt - 1);
  const beforeLastExpiry = await readFindings();
  expect(beforeLastExpiry).toContain("- check 5 (code 5)");
  expect(beforeLastExpiry).not.toContain("- check 4");
  expect(beforeLastExpiry).not.toContain("more not shown");
});

it("drops an evicted exit whose pending task lookup is rejected", async () => {
  const lint = startCommand("lint", "pnpm lint", startedAt);
  lint.taskOwnershipChecked = true;
  lint.pendingSubagentTask = {
    taskRunId: "leftover-run",
    runtimeKey: {},
    binding: Promise.resolve(true),
  };
  exitCommand(lint, 3, startedAt + 1);
  finishUnrelatedCommands(50);
  expect(await readFindings()).toContain("- pnpm lint (code 3)");

  settlePendingSubagentProcessTask(lint);
  await vi.waitFor(() => expect(lint.pendingSubagentTask).toBeUndefined());
  expect(await readFindings()).not.toContain("Commands left behind");
});

it("lists an evicted command that exited at task end under its status", async () => {
  const lint = startCommand("lint", "pnpm lint", startedAt);
  exitCommand(lint, 3, endedAt);
  finishUnrelatedCommands(50);
  expect(getFinishedSession(lint.id)).toBeUndefined();
  const text = await readFindings();
  expect(text).toMatch(/Command status:\n- pnpm lint \(ran \w+, exited, code 3\)/);
  expect(text).not.toContain("never received the result");
});

it.each([true, false])(
  "preserves task cancellation status after eviction (failed=%s)",
  async (failed) => {
    const earlier = startCommand("earlier", "pnpm earlier", startedAt);
    markCancellationRequested(earlier);
    exitCommand(earlier, 1, startedAt + 1);
    const session = startCommand("server", "pnpm server", startedAt + 2);
    session.startedByTaskRunId = "leftover-run";
    session.requestCancelled = true;
    markCancellationRequested(session);
    session.finalizing = true;
    vi.setSystemTime(endedAt + 2);
    markExited(session, 1, null, "failed", "manual-cancel");
    finishUnrelatedCommands(50);
    expect(getFinishedSession(session.id)).toBeUndefined();
    session.finalizationFailed = failed;
    settleExecSessionFinalization(session);

    const report = await readFindings();
    expect(report).toContain("Command status:");
    expect(report).toContain(
      `- pnpm server (ran 1m30s, ${failed ? "stop not confirmed" : "stopped"})`,
    );
    expect(report).not.toContain("pnpm earlier");
    expect(report).not.toContain("never received the result");
  },
);

it("keeps an unconfirmed stop on evicted commands that exited at task end", async () => {
  const survivors = startCommand("survivors", "pnpm survivors", startedAt);
  survivors.cleanupUncertain = true;
  exitCommand(survivors, 0, endedAt);
  const finalizing = startCommand("finalizing", "pnpm finalizing", startedAt + 1);
  finalizing.finalizing = true;
  exitCommand(finalizing, 0, endedAt);
  finishUnrelatedCommands(50);
  expect(getFinishedSession(finalizing.id)).toBeUndefined();
  finalizing.finalizationFailed = true;
  settleExecSessionFinalization(finalizing);

  const text = await readFindings();

  expect(text).toMatch(/- pnpm survivors \(ran \w+, stop not confirmed\)/);
  expect(text).toMatch(/- pnpm finalizing \(ran \w+, stop not confirmed\)/);
});

it.each(["scope", "command"])(
  "frees %s capacity after rejecting provisional ownership",
  async (limit) => {
    exitCommand(startCommand("lint", "pnpm lint", startedAt), 3, startedAt + 1);
    const rejected = Array.from({ length: 127 }, (_, i) => {
      const scope = limit === "scope" ? `agent:main:subagent:rejected-${i}` : childSessionKey;
      const session = startCommand(`rejected-${i}`, "pnpm ignored", startedAt + 2 + i, scope);
      session.taskOwnershipChecked = true;
      session.pendingSubagentTask = {
        taskRunId: "leftover-run",
        runtimeKey: {},
        binding: Promise.resolve(true),
      };
      exitCommand(session, 0, startedAt + 3 + i);
      return session;
    });
    finishUnrelatedCommands(50);
    for (const session of rejected) {
      settlePendingSubagentProcessTask(session);
    }
    await vi.waitFor(() =>
      expect(rejected.every((session) => !session.pendingSubagentTask)).toBe(true),
    );

    const scope = limit === "scope" ? "agent:main:subagent:last" : childSessionKey;
    exitCommand(startCommand("last", "pnpm last", startedAt + 200, scope), 1, startedAt + 201);
    finishUnrelatedCommands(100);
    const report = await readFindings();
    expect(report).toContain("- pnpm lint (code 3)");
    expect(report).not.toContain("pnpm ignored");
    if (limit === "command") {
      expect(report).toContain("- pnpm last (code 1)");
    }
  },
);

it("frees the place of a subagent whose evicted exits were all read", async () => {
  exitCommand(startCommand("lint", "pnpm lint", startedAt), 3, startedAt + 1);
  const read = Array.from({ length: 127 }, (_, i) => {
    const scope = `agent:main:subagent:read-${i}`;
    const session = startCommand(`read-${i}`, "pnpm read", startedAt + 2 + i, scope);
    exitCommand(session, 0, startedAt + 3 + i);
    return session;
  });
  finishUnrelatedCommands(50);
  for (const session of read) {
    acknowledgeNotifyOnExitFrom(session, { agentId: "main", sessionKey: session.sessionKey! });
  }
  const last = startCommand("last", "pnpm last", startedAt + 200, "agent:main:subagent:last");
  exitCommand(last, 1, startedAt + 201);
  finishUnrelatedCommands(100);
  expect(await readFindings()).toContain("- pnpm lint (code 3)");
});
