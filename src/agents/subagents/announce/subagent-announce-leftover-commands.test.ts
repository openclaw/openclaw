import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  adoptSelectedSystemEventEntries,
  peekSystemEventEntries,
  resetSystemEventsForTest,
} from "../../../infra/system-events.js";
import {
  addSession,
  markBackgrounded,
  markExited,
  type ProcessSession,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../../bash-process-registry.test-support.js";
import { maybeNotifyOnExit } from "../../bash-tools.exec-notify.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { seedSubagentRunForReadTest } from "../registry/subagent-registry.test-helpers.js";
import { readChildCompletionFindings } from "./subagent-announce-output.js";

const mocks = vi.hoisted(() => ({ bindings: vi.fn() }));
vi.mock("../../../infra/outbound/session-binding-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/outbound/session-binding-service.js")>()),
  listSessionBindingsBySessionAsync: mocks.bindings,
}));

const childSessionKey = "agent:main:subagent:leftover";
const startedAt = 1_000_000;
const endedAt = startedAt + 90_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(startedAt);
  mocks.bindings.mockReset();
  mocks.bindings.mockResolvedValue([]);
});

afterEach(() => {
  subagentRuns.clear();
  resetProcessRegistryForTests();
  resetSystemEventsForTest();
  vi.useRealTimers();
});

function startCommand(id: string, command: string, at: number): ProcessSession {
  vi.setSystemTime(at);
  const session = createProcessSessionFixture({ id, command, startedAt: at });
  Object.assign(session, {
    scopeKey: childSessionKey,
    sessionKey: childSessionKey,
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
  vi.setSystemTime(endedAt + 5_000);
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
      "Commands still running when the task ended; OpenClaw stops them:",
      "- bash scripts/run-tests.sh (ran 1m20s, stopping)",
      "- node scripts/serve.js (ran 1m10s, stop not confirmed)",
      "Commands that exited before the task ended; the worker never received the result:",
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

it("shares one task-end visibility decision across notice reads for a confirmed-hidden receipt", async () => {
  startCommand("sleep", "sleep 600", startedAt + 10_000);
  mocks.bindings.mockResolvedValueOnce([
    { status: "active", targetKind: "subagent", metadata: { boundBy: "system" } },
  ]);
  mocks.bindings.mockRejectedValueOnce(new Error("binding read fault"));
  vi.setSystemTime(endedAt + 5_000);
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
    completion: { required: true, resultText: "Done." },
    spawnMode: "session",
    followupReceipt: true,
    hiddenFollowup: true,
  });
  const run = subagentRuns.get("leftover-run")!;
  expect((await readChildCompletionFindings([run], () => run)).text ?? "").not.toContain(
    "Commands left behind",
  );
  expect((await readChildCompletionFindings([run], () => run)).text ?? "").not.toContain(
    "Commands left behind",
  );
  expect(mocks.bindings).toHaveBeenCalledTimes(1);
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
