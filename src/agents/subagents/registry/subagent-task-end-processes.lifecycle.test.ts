// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/users.js";
import * as sessionEvents from "../../../auto-reply/reply/session-event-handoff.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../config/config.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import { createChatAbortContext } from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { sessionMutationHandlers } from "../../../gateway/server-methods/sessions-mutations.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { isPidAlive } from "../../../shared/pid-alive.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { createTestOperatorAuthority } from "../../admitted-run-context.test-support.js";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agent-run-terminal-outcome.js";
import { getSession, listRunningSessions } from "../../bash-process-registry.js";
import { createExecTool } from "../../bash-tools.exec-run.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { killAllControlledSubagentRuns } from "./subagent-control-kill.js";
import { describeEndedSubagentCommands } from "./subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { registerSubagentRun, adoptPausedSubagentRunForFollowUp } from "./subagent-registry.js";
import { writeChildSession } from "./subagent-registry.persistence.test-support.js";

const fixture = useSubagentControlFixture();
beforeEach(async () => captureRuntimeConfigAsyncReader()());
const parentKey = "agent:main:main";
const sleeper = `${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 60000)'`;

/** Releases a latch file; ENOENT means it was already released, other errors propagate. */
function unlinkLatch(holdFile: string): void {
  try {
    unlinkSync(holdFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
}

async function resetParent() {
  const respond = vi.fn();
  await sessionMutationHandlers["sessions.reset"]!({
    params: { key: parentKey },
    context: createChatAbortContext({
      getRuntimeConfig,
      getSessionEventSubscriberConnIds: () => new Set(),
    }) as never,
    respond,
    client: { connect: { scopes: ["operator.admin"] } } as never,
    req: { type: "req", id: "reset", method: "sessions.reset" },
    isWebchatConnect: () => false,
  });
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }), undefined);
}

const yieldRun = (runId: string) =>
  mutateSubagentRuns([runId], (rows) => {
    const entry = structuredClone(rows.get(runId)!);
    expect(markSubagentRunPausedAfterYield({ entry })).toBe(true);
    return { value: undefined, postimages: new Map([[runId, entry]]) };
  });

function lifecycle(runId: string, childKey: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId, sessionKey: childKey, sessionId: runId, stream: "lifecycle", data });
}

function failure(data: Record<string, unknown>) {
  return (runId: string, childKey: string) => {
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      ms?: number,
      ...rest: unknown[]
    ) =>
      realSetTimeout(
        callback,
        ms === AGENT_RUN_TERMINAL_RETRY_GRACE_MS ? 0 : ms,
        ...rest,
      )) as unknown as typeof setTimeout);
    lifecycle(runId, childKey, data);
  };
}

async function startChildProcesses(childKey: string, runId?: string): Promise<number[]> {
  const pidOf = (text: string | undefined) => Number(/PID=(\d+)/.exec(text ?? "")?.[1]);
  return withEnvAsync(
    {
      OPENCLAW_SERVICE_MARKER: "task-end-test",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
      SHELL: "/bin/sh",
    },
    async () => {
      const exec = createExecTool({
        host: "gateway",
        mode: "full",
        ask: "off",
        allowBackground: true,
        notifyOnExit: false,
        scopeKey: childKey,
        ...(runId ? { runId } : {}),
        cwd: mkdtempSync(path.join(os.tmpdir(), "task-end-exec-")),
      });
      const ids: string[] = [];
      for (const args of [
        { command: `echo PID=$$; exec ${sleeper}`, background: true },
        { command: `echo PID=$$; exec ${sleeper}`, yieldMs: 200 },
      ]) {
        ids.push(((await exec.execute("start", args)).details as { sessionId: string }).sessionId);
      }
      await vi.waitFor(() =>
        expect(ids.map((id) => pidOf(getSession(id)?.aggregated))).not.toContain(Number.NaN),
      );
      const left = await exec.execute("left", {
        command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
      });
      return [
        ...ids.map((id) => pidOf(getSession(id)?.aggregated)),
        pidOf((left.details as { aggregated: string }).aggregated),
      ];
    },
  );
}

const liveInScope = (childKey: string) =>
  listRunningSessions().filter((session) => session.scopeKey === childKey);

type EndCause = {
  cause: string;
  keeps?: boolean;
  spawnMode?: "session";
  sessionKind?: "dashboard";
  end: (runId: string, childKey: string) => unknown;
};

it.each<EndCause>([
  {
    cause: "complete",
    end: (runId: string, key: string) => lifecycle(runId, key, { phase: "end" }),
  },
  { cause: "error", end: failure({ phase: "error", error: "400 scripted model failure" }) },
  { cause: "timeout", end: failure({ phase: "end", stopReason: "timeout" }) },
  {
    cause: "killed",
    end: () =>
      killAllControlledSubagentRuns({
        cfg: getRuntimeConfig(),
        controller: {
          controllerSessionKey: parentKey,
          controllerAgentId: "main",
          callerSessionKey: parentKey,
          callerIsSubagent: false,
          controlScope: "children",
        },
        runs: [...subagentRuns.values()],
      }),
  },
  {
    cause: "parent reset of a yielded child",
    end: async (runId: string) => {
      await yieldRun(runId);
      await resetParent();
    },
  },
  {
    cause: "yielded (keeps)",
    keeps: true,
    end: yieldRun,
  },
  {
    cause: "visible session (keeps)",
    keeps: true,
    spawnMode: "session",
    end: (runId: string, key: string) => lifecycle(runId, key, { phase: "end" }),
  },
  {
    cause: "visible run (keeps)",
    keeps: true,
    sessionKind: "dashboard",
    end: (runId: string, key: string) => lifecycle(runId, key, { phase: "end" }),
  },
])(
  "subagent task end: $cause",
  async ({ cause, end, keeps, spawnMode, sessionKind = "subagent" }) => {
    if (process.platform === "win32") {
      return;
    }
    const runId = cause.replace(/\W+/g, "-");
    const childKey = `agent:main:${sessionKind}:${runId}`;
    const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
    await writeChildSession(fixture.stateDir, childKey, runId);
    await registerSubagentRun({
      runId,
      childSessionKey: childKey,
      childAgentId: "main",
      sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
      requesterSessionKey: parentKey,
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      task: cause,
      cleanup: "keep",
      expectsCompletionMessage: false,
      ...(spawnMode ? { spawnMode } : {}),
    });
    const pids = await startChildProcesses(childKey);
    try {
      expect(pids.every(isPidAlive)).toBe(true);
      await end(runId, childKey);
      await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
        timeout: 30_000,
      });
      await fixture.settle();
      if (keeps) {
        expect(pids.filter(isPidAlive)).toEqual(pids);
        expect(liveInScope(childKey)).toHaveLength(3);
      } else {
        expect(pids.filter(isPidAlive)).toEqual([]);
        expect(liveInScope(childKey)).toEqual([]);
      }
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  },
  60_000,
);

it("a later publication of an ended child's row leaves a replacement session's processes", async () => {
  if (process.platform === "win32") {
    return;
  }
  const runId = "replaced-child";
  const childKey = `agent:main:subagent:${runId}`;
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: parentKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    task: "replaced",
    cleanup: "keep",
    expectsCompletionMessage: false,
  });
  lifecycle(runId, childKey, { phase: "end" });
  await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
    timeout: 30_000,
  });
  await fixture.settle();
  const pids = await startChildProcesses(childKey);
  try {
    await mutateSubagentRuns([runId], (rows) => ({
      value: undefined,
      postimages: new Map([[runId, { ...structuredClone(rows.get(runId)!), label: "renamed" }]]),
    }));
    await fixture.settle();
    expect(pids.filter(isPidAlive)).toEqual(pids);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);

it("keeps a requesterless plugin turn's background command and wakes its session once", async () => {
  if (process.platform === "win32") {
    return;
  }
  const runId = "plugin-turn";
  const childKey = "agent:main:plugin-turn";
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: childKey,
    requesterAgentId: "main",
    requesterDisplayKey: childKey,
    task: "plugin turn",
    cleanup: "keep",
    startedByPluginId: "test-plugin",
    expectsCompletionMessage: false,
    spawnMode: "run",
  });
  const enqueue = sessionEvents.enqueueSessionEventForHost;
  const wakes = vi
    .spyOn(sessionEvents, "enqueueSessionEventForHost")
    .mockImplementation((...args) => enqueue(...args));
  const wakesBefore = wakes.mock.calls.length;
  // Use a held-open command that blocks until we signal it to exit.
  // The command watches for a marker file; when we delete it, the loop ends
  // and the command prints the completion message. This avoids race conditions
  // from an unconditional `sleep 2` that can exit before async settlement
  // finishes on a slow runner.
  const holdDir = mkdtempSync(path.join(os.tmpdir(), "plugin-turn-hold-"));
  const holdFile = path.join(holdDir, "hold.latch");
  writeFileSync(holdFile, "");
  const releaseCommand = () => unlinkLatch(holdFile);
  let pid: number | undefined;
  try {
    const started = await withEnvAsync(
      {
        OPENCLAW_SERVICE_MARKER: "task-end-test",
        OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        SHELL: "/bin/sh",
      },
      async () => {
        const exec = createExecTool({
          host: "gateway",
          mode: "full",
          ask: "off",
          allowBackground: true,
          notifyOnExit: true,
          agentId: "main",
          sessionKey: childKey,
          scopeKey: childKey,
          cwd: mkdtempSync(path.join(os.tmpdir(), "plugin-turn-exec-")),
        });
        const result = await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: childKey,
            operatorAuthority: createTestOperatorAuthority({
              profileId: GATEWAY_OWNER_PROFILE_ID,
              scopes: ["operator.admin"],
            }),
          },
          () =>
            exec.execute("start", {
              command: `while [ -f '${holdFile}' ]; do sleep 0.1; done; echo PLUGIN_TURN_DONE`,
              background: true,
            }),
        );
        return (result.details as { sessionId: string }).sessionId;
      },
    );
    // (Not needed for latch-file approach.)
    await vi.waitFor(() => {
      const session = getSession(started);
      expect(session?.backgrounded).toBe(true);
      expect(session?.notifyOnExit).toBe(true);
      pid = session?.pid;
    });
    expect(pid).toBeDefined();
    lifecycle(runId, childKey, { phase: "end" });
    await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
      timeout: 30_000,
    });
    await fixture.settle();
    // The command is still alive after the turn ends.
    expect(isPidAlive(pid!)).toBe(true);
    const survived = getSession(started);
    expect(survived?.requestCancelled).not.toBe(true);
    expect(survived?.notifyOnExit).toBe(true);
    // Release the held-open command so it can exit normally.
    releaseCommand();
    await vi.waitFor(() => expect(isPidAlive(pid!)).toBe(false), { timeout: 30_000 });
    await vi.waitFor(() => {
      const calls = wakes.mock.calls.slice(wakesBefore);
      const delivered = calls
        .map(([text]) => String(text))
        .filter((text) => text.includes("PLUGIN_TURN_DONE"));
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatch(/^Exec completed \([^)]*\):\nPLUGIN_TURN_DONE$/);
    }, 30_000);
    expect(
      wakes.mock.calls
        .slice(wakesBefore)
        .map(([text]) => String(text))
        .filter((text) => text.startsWith("Exec completed")),
    ).toHaveLength(1);
  } finally {
    releaseCommand();
    if (pid !== undefined) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    rmSync(holdDir, { recursive: true, force: true });
  }
}, 60_000);

it("still stops commands when a requester-bound plugin task ends", async () => {
  if (process.platform === "win32") {
    return;
  }
  const runId = "plugin-task";
  const childKey = `agent:main:plugin-task:${runId}`;
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: parentKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    requesterOrigin: { channel: "telegram", to: "98765" },
    task: "plugin task",
    cleanup: "keep",
    startedByPluginId: "test-plugin",
    expectsCompletionMessage: true,
    spawnMode: "run",
  });
  const pids = await startChildProcesses(childKey);
  try {
    expect(pids.every(isPidAlive)).toBe(true);
    lifecycle(runId, childKey, { phase: "end" });
    await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
      timeout: 30_000,
    });
    await fixture.settle();
    expect(pids.filter(isPidAlive)).toEqual([]);
    expect(liveInScope(childKey)).toEqual([]);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);

it("keeps only non-task commands alive when a requester-bound task ends in a shared session", async () => {
  if (process.platform === "win32") {
    return;
  }
  const independentRunId = "plugin-independent";
  const requesterRunId = "plugin-requester";
  const chatTurnRunId = "chat-turn-op-1";
  const childKey = "agent:main:shared-session";
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, independentRunId);
  const enqueue = sessionEvents.enqueueSessionEventForHost;
  const wakes = vi
    .spyOn(sessionEvents, "enqueueSessionEventForHost")
    .mockImplementation((...args) => enqueue(...args));
  const wakesBefore = wakes.mock.calls.length;
  // Register the independent (requesterless) plugin turn first.
  await registerSubagentRun({
    runId: independentRunId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: childKey,
    requesterAgentId: "main",
    requesterDisplayKey: childKey,
    task: "independent plugin turn",
    cleanup: "keep",
    startedByPluginId: "test-plugin",
    expectsCompletionMessage: false,
    spawnMode: "run",
  });
  const holdDir = mkdtempSync(path.join(os.tmpdir(), "shared-hold-"));
  const holdFile = path.join(holdDir, "hold.latch");
  writeFileSync(holdFile, "");
  const releaseA = () => unlinkLatch(holdFile);
  // Start a held-open background command for the independent plugin turn,
  // tagged with its runId so the task-end cleanup can attribute ownership.
  let pidA: number | undefined;
  let pidChat: number | undefined;
  const startHeldCommand = async (runId: string, labelPrefix: string, marker: string) =>
    withEnvAsync(
      {
        OPENCLAW_SERVICE_MARKER: "task-end-test",
        OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        SHELL: "/bin/sh",
      },
      async () => {
        const exec = createExecTool({
          host: "gateway",
          mode: "full",
          ask: "off",
          allowBackground: true,
          notifyOnExit: true,
          agentId: "main",
          sessionKey: childKey,
          scopeKey: childKey,
          runId,
          cwd: mkdtempSync(path.join(os.tmpdir(), `shared-exec-${runId}-`)),
        });
        const result = await withGatewayToolCallerIdentity(
          {
            agentId: "main",
            sessionKey: childKey,
            operatorAuthority: createTestOperatorAuthority({
              profileId: GATEWAY_OWNER_PROFILE_ID,
              scopes: ["operator.admin"],
            }),
          },
          () =>
            exec.execute("start", {
              // The label prefix makes the rendered command label (first verb and
              // argument) unique per turn, so the requester notice can be
              // asserted against the labels it should and should not contain.
              command: `${labelPrefix}=1 sh -c "while [ -f '${holdFile}' ]; do sleep 0.1; done; echo ${marker}"`,
              background: true,
            }),
        );
        return (result.details as { sessionId: string }).sessionId;
      },
    );
  const startedA = await startHeldCommand(independentRunId, "HOLD_A_TURN", "A_DONE");
  await vi.waitFor(() => {
    const session = getSession(startedA);
    expect(session?.backgrounded).toBe(true);
    pidA = session?.pid;
  });
  expect(pidA).toBeDefined();
  // A background command started by an ordinary chat turn of the same session:
  // its run id is not one of the registry's runs, so the requester-bound task
  // must not stop it either.
  const startedChat = await startHeldCommand(chatTurnRunId, "HOLD_CHAT_TURN", "CHAT_TURN_DONE");
  await vi.waitFor(() => {
    const session = getSession(startedChat);
    expect(session?.backgrounded).toBe(true);
    pidChat = session?.pid;
  });
  expect(pidChat).toBeDefined();
  // End the independent plugin turn so it's retained in the session history.
  lifecycle(independentRunId, childKey, { phase: "end" });
  await vi.waitFor(
    () => expect(subagentRuns.get(independentRunId)?.execution.endedAt).toBeDefined(),
    { timeout: 30_000 },
  );
  await fixture.settle();
  // The independent turn's background command must survive.
  expect(isPidAlive(pidA!)).toBe(true);
  // Now register a requester-bound task against the same child session.
  await registerSubagentRun({
    runId: requesterRunId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: parentKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    requesterOrigin: { channel: "telegram", to: "12345" },
    task: "requester-bound plugin task",
    cleanup: "keep",
    startedByPluginId: "test-plugin",
    expectsCompletionMessage: true,
    spawnMode: "run",
  });
  // Start the requester-bound task's own held command, tagged with its runId
  // and a unique rendered label.
  let pidB: number | undefined;
  const startedB = await withEnvAsync(
    {
      OPENCLAW_SERVICE_MARKER: "task-end-test",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
      SHELL: "/bin/sh",
    },
    async () => {
      const exec = createExecTool({
        host: "gateway",
        mode: "full",
        ask: "off",
        allowBackground: true,
        notifyOnExit: false,
        agentId: "main",
        sessionKey: childKey,
        scopeKey: childKey,
        runId: requesterRunId,
        cwd: mkdtempSync(path.join(os.tmpdir(), "shared-exec-b-")),
      });
      const result = await exec.execute("start", {
        command: `HOLD_B_TASK=1 sh -c "exec ${sleeper}"`,
        background: true,
      });
      return (result.details as { sessionId: string }).sessionId;
    },
  );
  await vi.waitFor(() => {
    const session = getSession(startedB);
    expect(session?.backgrounded).toBe(true);
    pidB = session?.pid;
  });
  expect(pidB).toBeDefined();
  try {
    expect(isPidAlive(pidB!)).toBe(true);
    expect(isPidAlive(pidA!)).toBe(true);
    lifecycle(requesterRunId, childKey, { phase: "end" });
    await vi.waitFor(
      () => expect(subagentRuns.get(requesterRunId)?.execution.endedAt).toBeDefined(),
      { timeout: 30_000 },
    );
    await fixture.settle();
    // Only the requester-bound task's own command is cleaned up.
    expect(isPidAlive(pidB!)).toBe(false);
    // The independent plugin turn's and the ordinary chat turn's commands keep
    // running — they belong to other turns of the same session.
    expect(isPidAlive(pidA!)).toBe(true);
    expect(isPidAlive(pidChat!)).toBe(true);
    const sessionA = getSession(startedA);
    expect(sessionA?.requestCancelled).not.toBe(true);
    // The requester notice describes only the task's own command, asserted
    // against the rendered command labels: the task's label is present, and
    // neither preserved turn's label appears.
    const notice = describeEndedSubagentCommands(childKey, "main");
    expect(notice).toContain("HOLD_B_TASK=1");
    expect(notice).not.toContain("HOLD_A_TURN");
    expect(notice).not.toContain("HOLD_CHAT_TURN");
    // Release the independent command and let it exit normally; the session
    // receives exactly one completion wake for it.
    releaseA();
    await vi.waitFor(() => expect(isPidAlive(pidA!)).toBe(false), { timeout: 30_000 });
    await vi.waitFor(() => {
      const delivered = wakes.mock.calls
        .slice(wakesBefore)
        .map(([text]) => String(text))
        .filter((text) => text.includes("A_DONE"));
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatch(/^Exec completed \([^)]*\):\nA_DONE$/);
    }, 30_000);
  } finally {
    releaseA();
    for (const pid of [pidB, pidA, pidChat]) {
      if (pid !== undefined) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    rmSync(holdDir, { recursive: true, force: true });
    wakes.mockRestore();
  }
}, 60_000);

it("still stops commands when a requesterless plugin call resumes a hidden task", async () => {
  if (process.platform === "win32") {
    return;
  }
  // A hidden native task had no channel delivery origin. After sessions_yield,
  // a requesterless plugin call resumes it: recovery stamps the plugin id on the
  // successor's execution, but the successor keeps the original task's
  // requester fields — it continues that task, so its leftover commands must
  // still be stopped when the adopted task ends.
  const runId = "adopted-native-task";
  const childKey = `agent:main:adopted:${runId}`;
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: parentKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    task: "adopted hidden task",
    cleanup: "keep",
    startedByPluginId: "test-plugin",
    expectsCompletionMessage: false,
    spawnMode: "run",
  });
  const pids = await startChildProcesses(childKey, runId);
  try {
    expect(pids.every(isPidAlive)).toBe(true);
    lifecycle(runId, childKey, { phase: "end" });
    await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
      timeout: 30_000,
    });
    await fixture.settle();
    expect(pids.filter(isPidAlive)).toEqual([]);
    expect(liveInScope(childKey)).toEqual([]);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);

it("still stops a requesterless hidden worker's commands in a one-shot session", async () => {
  if (process.platform === "win32") {
    return;
  }
  // `subagent.run` without completionDelivery can also start a fresh hidden
  // worker (for example `agent:main:subagent:search-helper`). Gateway
  // registration gives that run the same plugin id, absent delivery origin and
  // self-requester as an ongoing conversation turn, but the one-shot worker
  // session dies with its task, so its held command must still be stopped.
  const runId = "requesterless-hidden-worker";
  const childKey = `agent:main:subagent:${runId}`;
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: childKey,
    requesterAgentId: "main",
    requesterDisplayKey: childKey,
    task: "requesterless hidden worker",
    cleanup: "keep",
    startedByPluginId: "test-plugin",
    expectsCompletionMessage: false,
    spawnMode: "run",
  });
  const pids = await startChildProcesses(childKey, runId);
  try {
    expect(pids.every(isPidAlive)).toBe(true);
    lifecycle(runId, childKey, { phase: "end" });
    await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
      timeout: 30_000,
    });
    await fixture.settle();
    expect(pids.filter(isPidAlive)).toEqual([]);
    expect(liveInScope(childKey)).toEqual([]);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);

it("stops commands launched before a yielded task resumes through an adoption", async () => {
  if (process.platform === "win32") {
    return;
  }
  // A hidden run A launches a held command, then yields. A requesterless plugin
  // call resumes it as run B: yield adoption replaces A's registry row with the
  // successor, which keeps the original task identity (`taskRunId: A`). B's
  // commands and A's pre-yield command must both stop when B ends — the
  // pre-yield command still records `startedByRunId: A`.
  const previousRunId = "adopted-previous-run";
  const successorRunId = "adopted-successor-run";
  const childKey = "agent:main:adopted-shared";
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, previousRunId);
  const holdDir = mkdtempSync(path.join(os.tmpdir(), "adopted-hold-"));
  const holdFile = path.join(holdDir, "hold.latch");
  writeFileSync(holdFile, "");
  const releaseLatch = () => unlinkLatch(holdFile);
  let previousPid: number | undefined;
  const startHeld = async (runId: string, labelPrefix: string) =>
    withEnvAsync(
      {
        OPENCLAW_SERVICE_MARKER: "task-end-test",
        OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
        SHELL: "/bin/sh",
      },
      async () => {
        const exec = createExecTool({
          host: "gateway",
          mode: "full",
          ask: "off",
          allowBackground: true,
          notifyOnExit: false,
          agentId: "main",
          sessionKey: childKey,
          scopeKey: childKey,
          runId,
          cwd: mkdtempSync(path.join(os.tmpdir(), `adopted-exec-${runId}-`)),
        });
        const result = await exec.execute("start", {
          command: `${labelPrefix}=1 sh -c "while [ -f '${holdFile}' ]; do sleep 0.1; done; echo ${labelPrefix}_DONE"`,
          background: true,
        });
        return (result.details as { sessionId: string }).sessionId;
      },
    );
  try {
    // Register the hidden native run A and start its held command.
    await registerSubagentRun({
      runId: previousRunId,
      childSessionKey: childKey,
      childAgentId: "main",
      sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
      requesterSessionKey: parentKey,
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      task: "hidden task before yield",
      cleanup: "keep",
      expectsCompletionMessage: false,
      spawnMode: "run",
    });
    const startedPrevious = await startHeld(previousRunId, "HOLD_PREVIOUS");
    await vi.waitFor(() => {
      const session = getSession(startedPrevious);
      expect(session?.backgrounded).toBe(true);
      previousPid = session?.pid;
    });
    expect(previousPid).toBeDefined();
    // Yield A, then resume it through the same adoption path a requesterless
    // plugin call uses: the successor keeps the original task identity under
    // taskRunId and A's registry row is replaced.
    await yieldRun(previousRunId);
    const sessionEntry = loadSessionEntry({ storePath, sessionKey: childKey });
    const adopted = await adoptPausedSubagentRunForFollowUp({
      childSessionKey: childKey,
      childAgentId: "main",
      runId: successorRunId,
      task: "adopted hidden task",
      startedByPluginId: "test-plugin",
      sessionEntry,
    });
    expect(adopted).toBe(true);
    expect(subagentRuns.get(successorRunId)?.taskRunId).toBe(previousRunId);
    expect(subagentRuns.get(previousRunId)).toBeUndefined();
    expect(subagentRuns.get(successorRunId)?.taskHistoryRunIds).toEqual([previousRunId]);
    const startedSuccessor = await startHeld(successorRunId, "HOLD_SUCCESSOR");
    let successorPid: number | undefined;
    await vi.waitFor(() => {
      const session = getSession(startedSuccessor);
      expect(session?.backgrounded).toBe(true);
      successorPid = session?.pid;
    });
    expect(isPidAlive(previousPid!)).toBe(true);
    expect(isPidAlive(successorPid!)).toBe(true);
    // Yield B and resume once more: the final successor C replaces B's row and
    // carries the whole history (A under taskRunId, A and B under
    // taskHistoryRunIds). The command started during B's execution still
    // records startedByRunId: B, so it must stop with C and be named in the
    // notice alongside A's and C's own commands.
    await yieldRun(successorRunId);
    const finalRunId = "adopted-final-run";
    const adoptedAgain = await adoptPausedSubagentRunForFollowUp({
      childSessionKey: childKey,
      childAgentId: "main",
      runId: finalRunId,
      task: "adopted hidden task again",
      startedByPluginId: "test-plugin",
      sessionEntry,
    });
    expect(adoptedAgain).toBe(true);
    expect(subagentRuns.get(finalRunId)?.taskRunId).toBe(previousRunId);
    expect(subagentRuns.get(finalRunId)?.taskHistoryRunIds).toEqual([
      previousRunId,
      successorRunId,
    ]);
    expect(subagentRuns.get(successorRunId)).toBeUndefined();
    const startedFinal = await startHeld(finalRunId, "HOLD_FINAL");
    let finalPid: number | undefined;
    await vi.waitFor(() => {
      const session = getSession(startedFinal);
      expect(session?.backgrounded).toBe(true);
      finalPid = session?.pid;
    });
    expect(isPidAlive(previousPid!)).toBe(true);
    expect(isPidAlive(successorPid!)).toBe(true);
    expect(isPidAlive(finalPid!)).toBe(true);
    lifecycle(finalRunId, childKey, { phase: "end" });
    await vi.waitFor(() => expect(subagentRuns.get(finalRunId)?.execution.endedAt).toBeDefined(), {
      timeout: 30_000,
    });
    await fixture.settle();
    // The pre-yield command, the intermediate resume's command, and the final
    // successor's own command all stop; the requester notice names all three.
    expect(isPidAlive(finalPid!)).toBe(false);
    expect(isPidAlive(successorPid!)).toBe(false);
    expect(isPidAlive(previousPid!)).toBe(false);
    const notice = describeEndedSubagentCommands(childKey, "main");
    expect(notice).toContain("HOLD_PREVIOUS=1");
    expect(notice).toContain("HOLD_SUCCESSOR=1");
    expect(notice).toContain("HOLD_FINAL=1");
  } finally {
    releaseLatch();
    for (const session of listRunningSessions().filter((entry) => entry.scopeKey === childKey)) {
      if (session.pid !== undefined) {
        try {
          process.kill(session.pid, "SIGKILL");
        } catch {}
      }
    }
    rmSync(holdDir, { recursive: true, force: true });
  }
}, 60_000);

it("stops pre-upgrade durable commands in a one-shot worker session", async () => {
  if (process.platform === "win32") {
    return;
  }
  // Rows carried over from before run history was tracked carry only the root
  // taskRunId; a durable command started by a since-replaced intermediate run
  // records a run id that no surviving row knows. A dedicated one-shot worker
  // session has no other turns, so the original scope-and-time drain (kept for
  // one-shot sessions) must still stop and report that command.
  const runId = "pre-upgrade-final-run";
  const childKey = `agent:main:subagent:${runId}`;
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: parentKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    task: "pre-upgrade resumed task",
    cleanup: "keep",
    expectsCompletionMessage: false,
    spawnMode: "run",
  });
  await mutateSubagentRuns([runId], (rows) => {
    const entry = structuredClone(rows.get(runId)!);
    // Simulate a row carried over from before task history was tracked: only
    // the root task id survives, the intermediate runs are gone.
    entry.taskRunId = "pre-upgrade-root-run";
    entry.taskHistoryRunIds = undefined;
    return { value: undefined, postimages: new Map([[runId, entry]]) };
  });
  // A durable command left behind by a replaced intermediate run: its recorded
  // starting run id is unknown to every surviving row.
  const pidOf = (text: string | undefined) => Number(/PID=(\d+)/.exec(text ?? "")?.[1]);
  const pids = await withEnvAsync(
    {
      OPENCLAW_SERVICE_MARKER: "task-end-test",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
      SHELL: "/bin/sh",
    },
    async () => {
      const exec = createExecTool({
        host: "gateway",
        mode: "full",
        ask: "off",
        allowBackground: true,
        notifyOnExit: false,
        scopeKey: childKey,
        runId: "pre-upgrade-replaced-run",
        cwd: mkdtempSync(path.join(os.tmpdir(), "task-end-exec-")),
      });
      const ids: string[] = [];
      for (const args of [
        { command: `echo PID=$$; exec ${sleeper}`, background: true },
        { command: `echo PID=$$; exec ${sleeper}`, yieldMs: 200 },
      ]) {
        ids.push(((await exec.execute("start", args)).details as { sessionId: string }).sessionId);
      }
      await vi.waitFor(() =>
        expect(ids.map((id) => pidOf(getSession(id)?.aggregated))).not.toContain(Number.NaN),
      );
      return ids.map((id) => pidOf(getSession(id)?.aggregated));
    },
  );
  try {
    expect(pids.every(isPidAlive)).toBe(true);
    lifecycle(runId, childKey, { phase: "end" });
    await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
      timeout: 30_000,
    });
    await fixture.settle();
    // The one-shot worker session keeps the scope-and-time drain: the unknown
    // pre-upgrade command still stops, and the notice still reports it.
    expect(pids.filter(isPidAlive)).toEqual([]);
    expect(liveInScope(childKey)).toEqual([]);
    const notice = describeEndedSubagentCommands(childKey, "main");
    expect(notice).toContain("echo PID=");
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);

it("still cleans up a native spawn with a plugin: label but no startedByPluginId", async () => {
  if (process.platform === "win32") {
    return;
  }
  const runId = "native-plugin-label";
  const childKey = `agent:main:native-plugin:${runId}`;
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  // A native sessions_spawn run that happens to carry a `plugin:` display label
  // and no requesterOrigin — but without startedByPluginId, it is NOT a
  // Gateway-registered plugin turn and must still be cleaned up.
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: parentKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    task: "native spawn with plugin label",
    cleanup: "keep",
    label: "plugin:workflow",
    expectsCompletionMessage: false,
  });
  const pids = await startChildProcesses(childKey);
  try {
    expect(pids.every(isPidAlive)).toBe(true);
    lifecycle(runId, childKey, { phase: "end" });
    await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
      timeout: 30_000,
    });
    await fixture.settle();
    expect(pids.filter(isPidAlive)).toEqual([]);
    expect(liveInScope(childKey)).toEqual([]);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);
