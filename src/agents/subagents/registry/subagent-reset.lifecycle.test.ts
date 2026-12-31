// oxfmt-ignore
import {
  runSubagentStateWorkerOperation,
  useSubagentControlFixture,
} from "./subagent-control.test-support.js";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { finalizeInboundContext } from "../../../auto-reply/reply/inbound-context.js";
import { enqueueFollowupRun, getFollowupQueueDepth } from "../../../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../../../auto-reply/reply/queue.test-helpers.js";
import { clearSessionQueues } from "../../../auto-reply/reply/queue/cleanup.js";
import { initSessionState } from "../../../auto-reply/reply/session.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../config/config.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../../../config/sessions/session-accessor.js";
import { createChatAbortContext } from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { sessionMutationHandlers } from "../../../gateway/server-methods/sessions-mutations.js";
import { registerInternalHook, unregisterInternalHook } from "../../../hooks/internal-hooks.js";
import {
  captureExecRequestOwners,
  withExecRequestTurn,
} from "../../../infra/exec-request-context.js";
import { usePreparedGatewayShellPath } from "../../../infra/gateway-shell-path.test-support.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import { beginSessionEffect } from "../../../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { isPidAlive } from "../../../shared/pid-alive.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { getSession, listRunningSessions } from "../../bash-process-registry.js";
import { createExecTool } from "../../bash-tools.exec-run.js";
import { isSubagentRegistryWriteCommand } from "../../subagent-test-fixtures.test-helpers.js";
import { killAllControlledSubagentRuns, killSessionSubagentRuns } from "./subagent-control-kill.js";
import * as killSession from "./subagent-control-session.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { registerSubagentRun } from "./subagent-registry.js";
import {
  writeChildSession,
  writeSubagentSessionEntry,
} from "./subagent-registry.persistence.test-support.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { resolveSubagentDisplayStatus } from "./subagent-session-metrics.js";

usePreparedGatewayShellPath();

const fixture = useSubagentControlFixture();
beforeEach(async () => captureRuntimeConfigAsyncReader()());
const parentKey = "agent:main:main";
const controllerKey = "agent:main:telegram:default:direct:123";
const childKey = (id: string) => "agent:main:subagent:" + id;

const writeSession = (sessionKey: string, defaultSessionId: string, lifecycleRevision?: string) =>
  writeChildSession(fixture.stateDir, sessionKey, defaultSessionId, lifecycleRevision);
const displayStatus = (id: string) => resolveSubagentDisplayStatus(subagentRuns.get(id)!);

function sessions(storePath: string) {
  return {
    read: (sessionKey: string) => loadSessionEntry({ storePath, sessionKey }),
    transcript: (sessionId: string) => loadTranscriptEvents({ storePath, sessionId }),
    patch: (
      sessionKey: string,
      fields: Partial<NonNullable<ReturnType<typeof loadSessionEntry>>>,
    ) => patchSessionEntryCore({ storePath, sessionKey }, (entry) => ({ ...entry, ...fields })),
  };
}

function expectResetResponse(respond: ReturnType<typeof vi.fn>, ok: boolean) {
  expect(respond).toHaveBeenCalledWith(
    ok,
    ok ? expect.objectContaining({ ok: true }) : undefined,
    ok
      ? undefined
      : expect.objectContaining({ message: expect.stringContaining("Reset did not complete") }),
  );
}

function resetRpc(
  respond: Parameters<
    NonNullable<(typeof sessionMutationHandlers)["sessions.reset"]>
  >[0]["respond"],
) {
  return sessionMutationHandlers["sessions.reset"]!({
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
}

function resetChat() {
  return initSessionState({
    ctx: finalizeInboundContext({
      Body: "/reset",
      From: "telegram:123",
      To: "telegram:123",
      ChatType: "direct",
      SessionKey: parentKey,
      Provider: "telegram",
    }),
    cfg: getRuntimeConfig(),
    commandAuthorized: true,
  });
}

function registerChild(
  runId: string,
  sessionEntry: Parameters<typeof registerSubagentRun>[0]["sessionEntry"],
  overrides: Partial<Parameters<typeof registerSubagentRun>[0]> = {},
) {
  return registerSubagentRun({
    runId,
    childSessionKey: childKey(runId),
    childAgentId: "main",
    sessionEntry,
    requesterSessionKey: parentKey,
    controllerSessionKey: controllerKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    task: runId,
    cleanup: "keep",
    expectsCompletionMessage: true,
    ...overrides,
  });
}

it.each([
  { suppressed: false, pendingWake: true, nested: false },
  { suppressed: true, pendingWake: true, nested: false },
  { suppressed: false, pendingWake: false, nested: false },
  { suppressed: false, pendingWake: false, nested: true },
])(
  "reset preserves a replacement child (suppressed=$suppressed, pendingWake=$pendingWake, nested=$nested)",
  async ({ suppressed, pendingWake, nested }) => {
    const storePath = await writeSession(parentKey, "reset-parent", "reset-parent-revision");
    const { read, patch } = sessions(storePath);
    if (nested) {
      await writeSession(childKey("active-parent"), "active-parent");
      await registerChild("active-parent", read(childKey("active-parent")), {
        controllerSessionKey: parentKey,
      });
      await pauseRun("active-parent");
    }
    const key = childKey("replaced");
    await writeSession(key, "original-child", "original-revision");
    await registerChild("original-run", read(key), {
      childSessionKey: key,
      controllerSessionKey: undefined,
      requesterSessionKey: nested ? childKey("active-parent") : parentKey,
      task: "old retained assignment",
      expectsCompletionMessage: false,
    });
    await updateRun("original-run", (entry) => {
      entry.execution = {
        status: "terminal",
        endedAt: 1_000,
        outcome: { status: "error", error: "original session incarnation changed" },
        suppressSessionEffects: suppressed ? true : undefined,
      };
      entry.completion = { required: false, capturedAt: 1_000, resultText: "stopped" };
      if (pendingWake) {
        entry.requesterSettleWake = { status: "pending", attemptCount: 0 };
      } else {
        delete entry.requesterSettleWake;
      }
    });
    await patch(key, { sessionId: "replacement-child", lifecycleRevision: "replacement-revision" });
    const replacement = read(key);
    const interruptReplacement = vi.fn();
    const replacementAdmission = await beginSessionEffect({
      scope: storePath,
      identities: [key, "replacement-child"],
      assertAllowed: () => {},
      onInterrupt: interruptReplacement,
    });
    const respond = vi.fn();
    try {
      await resetRpc(respond);
      expectResetResponse(respond, suppressed || !pendingWake);
      const parent = read(parentKey);
      if (suppressed || !pendingWake) {
        expect(parent?.lifecycleRevision).not.toBe("reset-parent-revision");
        expect(subagentRuns.get("original-run")).toMatchObject({
          execution: {
            outcome: { status: "error", error: "original session incarnation changed" },
          },
          ...(suppressed ? { suppressCompletionDelivery: true } : {}),
        });
        expect(subagentRuns.get("original-run")?.requesterSettleWake).toBeUndefined();
      } else {
        expect(parent?.lifecycleRevision).toBe("reset-parent-revision");
        expect(subagentRuns.get("original-run")?.requesterSettleWake).toBeDefined();
      }
      expect(read(key)).toEqual(replacement);
      expect(interruptReplacement).not.toHaveBeenCalled();
    } finally {
      replacementAdmission.release();
    }
  },
);

async function updateRun(runId: string, update: (draft: SubagentRunRecord) => void): Promise<void> {
  await mutateSubagentRuns([runId], (rows) => {
    const current = rows.get(runId);
    if (!current) {
      throw new Error("Reset fixture run missing");
    }
    const draft = structuredClone(current);
    update(draft);
    return { value: undefined, postimages: new Map([[runId, draft]]) };
  });
}

function expectUnfinishedYieldedRun(runId: string) {
  const entry = subagentRuns.get(runId);
  expect(displayStatus(runId), runId).toBe("waiting for external continuation");
  expect(entry, runId).toMatchObject({
    pauseReason: "sessions_yield",
    execution: { status: "terminal" },
  });
  expect(entry?.endedReason, runId).toBeUndefined();
  expect(entry?.execution.outcome, runId).toBeUndefined();
  expect(entry?.completion?.capturedAt, runId).toBeUndefined();
}

const pauseRun = (id: string) =>
  updateRun(id, (entry) => {
    expect(markSubagentRunPausedAfterYield({ entry })).toBe(true);
  });

it("resets overlapping terminal cycles in linear work without missing the live child", async () => {
  const storePath = await writeSession(parentKey, "scale-parent", "before-reset");
  const { read } = sessions(storePath);
  const live = "scale-live";
  await writeSession(childKey(live), live);
  await registerChild(live, read(childKey(live)), { queued: true });
  const history = 2048;
  let visits = 0;
  let measuring = false;
  let slice: Promise<number> | undefined;
  for (let i = 0; i < history; i++) {
    const runId = "history-" + i;
    subagentRuns.set(runId, {
      runId,
      childSessionKey: childKey(runId),
      requesterSessionKey: parentKey,
      controllerSessionKey: childKey("history-" + (i % 64 === 0 ? i + 63 : i - 1)),
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      task: runId,
      cleanup: "keep",
      createdAt: 1,
      cleanupCompletedAt: 2,
      execution: {
        status: "terminal",
        get endedAt() {
          visits++;
          if (measuring && !slice) {
            const start = performance.now();
            slice = new Promise((resolve) => {
              setImmediate(() => resolve(performance.now() - start));
            });
          }
          return 2;
        },
      },
    });
  }
  visits = 0;
  measuring = true;
  const start = performance.now();
  expect((await resetChat()).resetTriggered).toBe(true);
  const elapsed = performance.now() - start;
  const sliceMs = await slice;
  expect(displayStatus(live)).toBe("killed");
  expect(read(parentKey)?.lifecycleRevision).not.toBe("before-reset");
  expect(subagentRuns.get("history-0")?.killIntent).toBeUndefined();
  console.info({ visits, sliceMs, elapsed });
  expect.soft(visits).toBeGreaterThanOrEqual(history);
  expect.soft(visits).toBeLessThanOrEqual(history * 4);
  expect(sliceMs).toBeLessThan(250);
}, 120_000);

it("does not abort a new turn on the same child key during /reset", async () => {
  const storePath = await writeSession(parentKey, "rotating-parent");
  const id = "rotation-child";
  const key = childKey(id);
  await writeSession(key, "old-session", "old-revision");
  await registerChild(id, sessions(storePath).read(key), { expectsCompletionMessage: false });
  await updateRun(id, (row) => {
    row.execution = { status: "terminal", endedAt: Date.now(), outcome: { status: "ok" } };
  });
  const identity = { runId: id, sessionKey: key, sessionId: "old-session", agentId: "main" };
  const replacement = { ...identity, sessionId: "new-session" };
  const finish = createDeferredCore();
  let newer: Promise<void> | undefined;
  let newSignal: AbortSignal | undefined;
  const prepare = killSession.prepareSubagentKillSession;
  using _ = vi
    .spyOn(killSession, "prepareSubagentKillSession")
    .mockImplementationOnce(async (...args) => {
      newer = withExecRequestTurn({ identity: replacement }, async () => {
        newSignal = captureExecRequestOwners(replacement)?.[0]?.signal;
        await finish.promise;
      });
      return prepare(...args);
    });
  try {
    await withExecRequestTurn({ identity }, async () => {
      const oldSignal = captureExecRequestOwners(identity)?.[0]?.signal;
      expect((await resetChat()).resetTriggered).toBe(true);
      expect(oldSignal?.aborted).toBe(true);
      expect(newSignal?.aborted).toBe(false);
    });
  } finally {
    finish.resolve();
    await newer;
  }
});

it("RPC reset cancels live descendants beneath a completed child", async () => {
  const storePath = await writeSession(parentKey, "parent", "before-reset");
  const { read } = sessions(storePath);
  for (const id of ["completed-parent", "live-descendant"]) {
    await writeSession(childKey(id), id);
    await registerChild(id, read(childKey(id)), {
      controllerSessionKey: id === "completed-parent" ? parentKey : childKey("completed-parent"),
      requesterSessionKey: id === "completed-parent" ? parentKey : childKey("completed-parent"),
      expectsCompletionMessage: false,
    });
  }
  await updateRun("completed-parent", (entry) => {
    entry.execution = { status: "terminal", endedAt: 1_000, outcome: { status: "ok" } };
    delete entry.requesterSettleWake;
  });
  await pauseRun("live-descendant");
  const respond = vi.fn();
  await resetRpc(respond);
  expectResetResponse(respond, true);
  expect(read(parentKey)?.lifecycleRevision).not.toBe("before-reset");
  expect(displayStatus("live-descendant")).toBe("killed");
  expect(subagentRuns.get("completed-parent")?.execution.outcome).toEqual({ status: "ok" });
});

it.each(
  (["chat", "rpc"] as const).flatMap((boundary) =>
    [false, true].map((failed) => ({ boundary, failed })),
  ),
)(
  "$boundary reset accounts for requester/controller-owned children (failed=$failed)",
  async ({ boundary, failed }) => {
    fixture.announce.mockResolvedValue("delivered");
    const storePath = await writeSession(parentKey, "reset-parent-session");
    const { read, transcript } = sessions(storePath);
    await appendTranscriptMessage(
      { storePath, sessionKey: parentKey, sessionId: "reset-parent-session" },
      { message: { role: "user", content: "conversation before reset" } },
    );
    const previousTranscript = await transcript("reset-parent-session");
    const childTranscripts = new Map<string, Awaited<ReturnType<typeof loadTranscriptEvents>>>();
    for (const [id, requesterSessionKey, controllerSessionKey] of [
      ["requester-child", parentKey, controllerKey],
      ["controller-child", "agent:main:other-requester", parentKey],
      ["queued-child", parentKey, controllerKey],
      ["unrelated-child", "agent:main:other-requester", controllerKey],
    ] as const) {
      await writeSession(childKey(id), id);
      await appendTranscriptMessage(
        { storePath, sessionKey: childKey(id), sessionId: id },
        { message: { role: "user", content: "child conversation " + id } },
      );
      childTranscripts.set(id, await transcript(id));
      await registerChild(id, read(childKey(id)), {
        requesterSessionKey,
        controllerSessionKey,
        requesterDisplayKey: requesterSessionKey,
      });
      await updateRun(id, (entry) => {
        if (id === "queued-child") {
          entry.execution = { status: "queued" };
        } else {
          expect(markSubagentRunPausedAfterYield({ entry })).toBe(true);
        }
      });
    }
    const previousRevision = read(parentKey)?.lifecycleRevision;
    if (failed) {
      probe.command(
        stateWorker,
        async (command, options, scope) => {
          if (
            isSubagentRegistryWriteCommand(command) &&
            command.input.values.some(
              (row) =>
                row.run_id === "requester-child" && row.payload_json?.includes('"killIntent":{'),
            )
          ) {
            throw new Error("termination persistence refused");
          }
          return scope.execute(command, options);
        },
        { original: runSubagentStateWorkerOperation },
      );
    }
    if (boundary === "chat") {
      const reset = resetChat();
      if (failed) {
        await expect(reset).rejects.toThrow("Reset did not complete");
      } else {
        expect((await reset).resetTriggered).toBe(true);
      }
    } else {
      const respond = vi.fn();
      await resetRpc(respond);
      expectResetResponse(respond, !failed);
    }
    for (const id of ["requester-child", "controller-child", "queued-child"]) {
      expect
        .soft(displayStatus(id), id)
        .toBe(failed && id === "requester-child" ? "waiting for external continuation" : "killed");
      if (failed && id === "requester-child") {
        expectUnfinishedYieldedRun(id);
      }
      expect(read(childKey(id))?.sessionId).toBe(id);
    }
    expectUnfinishedYieldedRun("unrelated-child");
    for (const [sessionId, previous] of childTranscripts) {
      expect(await transcript(sessionId)).toEqual(previous);
    }
    if (failed) {
      expect(await transcript("reset-parent-session")).toEqual(previousTranscript);
      expect(read(parentKey)?.lifecycleRevision).toBe(previousRevision);
    }
  },
);

it.each(["chat", "rpc"] as const)(
  "%s reset drains parent then child admissions before committing the boundary",
  async (boundary) => {
    const storePath = await writeSession(parentKey, "parent", "before-reset");
    const { read, patch } = sessions(storePath);
    await writeSession(childKey("draining"), "draining");
    await registerChild("draining", read(childKey("draining")));
    const parentInterrupted = createDeferredCore();
    const childInterrupted = createDeferredCore();
    const interruptChild = vi.fn(() => childInterrupted.resolve());
    const parentAdmission = await beginSessionEffect({
      scope: storePath,
      identities: [parentKey, "parent"],
      assertAllowed: () => {},
      onInterrupt: () => parentInterrupted.resolve(),
    });
    const childAdmission = await beginSessionEffect({
      scope: storePath,
      identities: [childKey("draining"), "draining"],
      run: {
        runId: "draining",
        sessionKey: childKey("draining"),
        sessionId: "draining",
        agentId: "main",
      },
      assertAllowed: () => {},
      onInterrupt: interruptChild,
    });
    const respond = vi.fn();
    const reset = boundary !== "rpc" ? resetChat() : resetRpc(respond);
    try {
      await parentInterrupted.promise;
      expect(interruptChild).not.toHaveBeenCalled();
      expect(subagentRuns.get("draining")?.killIntent).toBeUndefined();
      parentAdmission.release();
      await childInterrupted.promise;
      expect(read(parentKey)?.lifecycleRevision).toBe("before-reset");
      await patch(childKey("draining"), { displayName: "finalized before reset" });
      childAdmission.release();
      await reset;
      if (boundary === "rpc") {
        expectResetResponse(respond, true);
      }
      expect(displayStatus("draining")).toBe("killed");
      expect(read(parentKey)?.lifecycleRevision).not.toBe("before-reset");
      expect(read(childKey("draining"))).toMatchObject({
        sessionId: "draining",
        displayName: "finalized before reset",
      });
    } finally {
      parentAdmission.release();
      childAdmission.release();
      await reset;
    }
  },
);

it("lifecycle requester cleanup respects agent ownership without granting ordinary controller authority", async () => {
  const cfg = getRuntimeConfig();
  for (const agentId of ["main", "work"]) {
    await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId,
      sessionKey: "agent:" + agentId + ":subagent:global-child",
      defaultSessionId: agentId,
    });
    await registerChild(
      agentId,
      { sessionId: agentId },
      {
        childSessionKey: "agent:" + agentId + ":subagent:global-child",
        childAgentId: agentId,
        requesterSessionKey: "global",
        controllerSessionKey: "agent:" + agentId + ":other-controller",
        requesterAgentId: agentId,
        requesterDisplayKey: "global",
      },
    );
    await pauseRun(agentId);
  }
  const ordinary = await killAllControlledSubagentRuns({
    cfg,
    controller: {
      controllerSessionKey: "global",
      controllerAgentId: "main",
      callerSessionKey: "global",
      callerIsSubagent: false,
      controlScope: "children",
    },
    runs: [...subagentRuns.values()],
  });
  expect(ordinary).toMatchObject({ status: "ok", killed: 0 });
  expectUnfinishedYieldedRun("main");
  expect(
    await killSessionSubagentRuns({ cfg, sessionKey: "global", agentId: "main" }),
  ).toMatchObject({ status: "ok", killed: 1 });
  expect(displayStatus("main")).toBe("killed");
  expectUnfinishedYieldedRun("work");
});

it.each(["sessionId", "lifecycleRevision"] as const)(
  "RPC reset preserves runtime and children of a replacement parent after a hook changes %s",
  async (field) => {
    const storePath = await writeSession(parentKey, "parent", "original");
    const { read, patch } = sessions(storePath);
    const replaceParent = async () => {
      await patch(parentKey, { [field]: "replacement" });
      enqueueFollowupRun(
        parentKey,
        createQueueTestRun({ prompt: "replacement follow-up" }),
        { mode: "followup" },
        "none",
        undefined,
        false,
      );
      await writeSession(childKey("replacement-child"), "replacement-child");
      await registerChild(
        "replacement-child",
        { sessionId: "replacement-child" },
        {
          requesterSessionKey: "agent:main:other-requester",
          controllerSessionKey: parentKey,
          requesterDisplayKey: "other requester",
          task: "replacement work",
        },
      );
      await pauseRun("replacement-child");
    };
    registerInternalHook("command:reset", replaceParent);
    const respond = vi.fn();
    try {
      await resetRpc(respond);
      expectUnfinishedYieldedRun("replacement-child");
      expect(respond).toHaveBeenCalledWith(false, undefined, expect.any(Object));
      expect(read(parentKey)?.[field]).toBe("replacement");
      expect(getFollowupQueueDepth(parentKey)).toBe(1);
    } finally {
      clearSessionQueues([parentKey], "reset");
      unregisterInternalHook("command:reset", replaceParent);
    }
  },
);

it.each(["chat", "rpc"] as const)(
  "%s reset stops the session's background service and a survivor before committing",
  async (boundary) => {
    if (process.platform === "win32") {
      return;
    }
    const storePath = await writeSession(parentKey, "parent", "before-reset");
    const { read } = sessions(storePath);
    const cwd = mkdtempSync(path.join(os.tmpdir(), "reset-exec-"));
    const sleeper = `${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 60000)'`;
    const pids: number[] = [];
    try {
      await withEnvAsync(
        {
          OPENCLAW_SERVICE_MARKER: "reset-exec-test",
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
            scopeKey: parentKey,
            cwd,
          });
          const service = await exec.execute("service", {
            command: `echo PID=$$; exec ${sleeper}`,
            background: true,
          });
          const { sessionId } = service.details as { sessionId: string };
          for (
            let attempt = 0;
            attempt < 100 && !/PID=\d+/.test(getSession(sessionId)?.aggregated ?? "");
            attempt += 1
          ) {
            await new Promise((resolve) => {
              setTimeout(resolve, 50);
            });
          }
          pids.push(Number(/PID=(\d+)/.exec(getSession(sessionId)!.aggregated)![1]));
          const left = await exec.execute("left", {
            command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
          });
          pids.push(
            Number(/PID=(\d+)/.exec((left.details as { aggregated: string }).aggregated)![1]),
          );
        },
      );
      expect(pids.every(isPidAlive)).toBe(true);
      const respond = vi.fn();
      await (boundary === "chat" ? resetChat() : resetRpc(respond));
      if (boundary === "rpc") {
        expectResetResponse(respond, true);
      }
      expect(read(parentKey)?.lifecycleRevision).not.toBe("before-reset");
      expect(pids.filter(isPidAlive)).toEqual([]);
      expect(listRunningSessions().filter((session) => session.scopeKey === parentKey)).toEqual([]);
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
