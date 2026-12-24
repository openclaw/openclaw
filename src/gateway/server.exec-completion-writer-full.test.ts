import "../test-utils/prepare-compiled-subprocesses.js";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { acknowledgeNotifyOnExitFrom, addSession } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import {
  maybeNotifyOnExit,
  prepareExecExitNotification,
} from "../agents/bash-tools.exec-notify.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { fillWriterQueue } from "./full-queues.test-support.js";

const enqueue = vi.hoisted(() => vi.fn());
// mock-isolation: Capture the completion wake without starting a session turn.
vi.mock("../auto-reply/reply/session-event-batch.js", () => ({
  enqueueBatchedSessionEventForHost: enqueue,
}));

const sessionKey = "agent:main:exec-writer-full";

// Finish commands while the writer refuses every save. The callback runs before it drains.
async function finishWhileWriterIsFull(
  signal: AbortSignal,
  whileFull: (process: ReturnType<typeof createProcessSessionFixture>) => void,
  count = 1,
) {
  const cancel = vi.fn(() => true);
  enqueue.mockReset().mockReturnValue({
    id: "wake",
    cancel,
    accepted: Promise.resolve({ ok: true }),
    settled: new Promise(() => {}),
  });
  await withOpenClawTestState({ label: "exec-writer-full" }, async (state) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main" }), sessionKey, {
      sessionId: "writer-full",
      updatedAt: Date.now(),
    });
    const commands = Array.from({ length: count }, (_, index) =>
      Object.assign(
        createProcessSessionFixture({ id: `writer-full-${index}`, backgrounded: true }),
        {
          agentId: "main",
          sessionKey,
          notifyOnExit: true,
          notifyOnExitEmptySuccess: true,
          exitCode: 0,
          startedByRunId: "launch-A",
        },
      ),
    );
    try {
      for (const command of commands) {
        await prepareExecExitNotification(command, false, false);
        addSession(command);
      }
      using writer = fillWriterQueue();
      const notified = Promise.all(
        commands.map((command) => maybeNotifyOnExit(command, "completed", false)),
      );
      await delay(500);
      expect(enqueue).not.toHaveBeenCalled();
      commands.forEach(whileFull);
      writer.release();
      await withinTest(notified, signal);
    } finally {
      resetProcessRegistryForTests();
    }
  });
  return { cancel };
}

it("saves a finished command's result before delivering it when the database writer is full", async ({
  signal,
}) => {
  const { cancel } = await finishWhileWriterIsFull(signal, () => {});
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0]?.[1]).toMatchObject({ sessionKey, execResultStored: true });
  expect(cancel).not.toHaveBeenCalled();
});

it("saves every result when many commands finish together while the database writer is full", async ({
  signal,
}) => {
  await finishWhileWriterIsFull(signal, () => {}, 25);
  expect(enqueue.mock.calls.map(([, options]) => options.execResultStored)).toEqual(
    Array(25).fill(true),
  );
});

it("never delivers a result that the agent read while it was being saved", async ({ signal }) => {
  await finishWhileWriterIsFull(signal, (process) =>
    acknowledgeNotifyOnExitFrom(process, { agentId: "main", sessionKey }),
  );
  expect(enqueue).not.toHaveBeenCalled();
});
