import "../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  captureExecRequestOwners,
  withExecRequestOwners,
  withExecRequestTurn,
} from "../infra/exec-request-context.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { maybeNotifyOnExit, prepareExecExitNotification } from "./bash-tools.exec-notify.js";

const enqueue = vi.hoisted(() => vi.fn());
// mock-isolation: Capture the completion wake without starting a session turn.
vi.mock("../auto-reply/reply/session-event-batch.js", () => ({
  enqueueBatchedSessionEventForHost: enqueue,
}));
vi.mock("../sessions/owed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/owed.js")>()),
  owe: vi.fn(async () => {
    throw new Error("database is locked");
  }),
}));

it.each([
  { launch: "untracked", promotes: false },
  { launch: "foreground", promotes: true },
  { launch: "service", promotes: false },
  { launch: "different owner", promotes: false },
  { launch: "different store", promotes: false },
])("enqueues a $launch result when its owed row cannot be stored", async ({ launch, promotes }) => {
  await withOpenClawTestState({ label: "exec-owe-failure" }, async (state) => {
    const sessionKey = "agent:main:exec-owe-failure";
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId: "exec-owe-failure",
      updatedAt: Date.now(),
    });
    enqueue.mockReturnValue({
      id: "wake",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    });
    const process = createProcessSessionFixture({ id: "owe-failure", backgrounded: true });
    Object.assign(process, {
      agentId: "main",
      sessionKey,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      exitCode: 0,
      startedByRunId: "launch-A",
    });
    try {
      await prepareExecExitNotification(process, false, false);
      if (launch !== "untracked") {
        const identity = {
          runId: launch === "different owner" ? "launch-B" : "launch-A",
          agentId: "main",
          sessionKey,
          sessionId: "exec-owe-failure",
          storePath: resolveOpenClawAgentSqlitePath({
            agentId: launch === "different store" ? "other" : "main",
            env: state.env,
          }),
        };
        await withExecRequestTurn({ identity, failedSourceReplyOwed: () => true }, async () => {
          Object.assign(
            process,
            withExecRequestOwners({}, captureExecRequestOwners(identity)),
            launch === "service" ? { independentService: true } : {},
          );
        });
      }
      addSession(process);

      enqueue.mockClear();
      await maybeNotifyOnExit(process, "completed", false);

      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0]?.[0]).toContain("Exec completed");
      expect(enqueue.mock.calls[0]?.[1]).toMatchObject({
        agentId: "main",
        sessionKey,
        source: "exec",
        sourceRunId: "launch-A",
        execResultStored: false,
        failedExecSourceReplyOwed: promotes ? expect.any(Function) : undefined,
      });
    } finally {
      resetProcessRegistryForTests();
    }
  });
});
