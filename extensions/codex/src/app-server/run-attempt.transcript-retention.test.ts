import assert from "node:assert/strict";
import path from "node:path";
import { expectCollected } from "openclaw/plugin-sdk/test-env";
import { expect, it, vi } from "vitest";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { nativeHookRelayUnregisterQueue } from "./native-hook-relay-state.js";
import {
  createCodexRuntimePlanFixture,
  createParams,
  createRuntimeDynamicTool,
  createStartedThreadHarness,
  runCodexAppServerAttempt,
  setCodexTestModelSupportsTools,
  setupRunAttemptTestHooks,
  tempDir,
  threadStartResult,
  turnStartResult,
  userMessage,
} from "./run-attempt-test-harness.js";
import {
  appendSqliteHistoryMessage,
  attachSqliteSessionTarget,
  readTranscriptMessagesByIdentity,
} from "./sqlite-session.test-helpers.js";

const { histories, markers } = vi.hoisted(() => ({
  histories: [] as { array: WeakRef<object>; firstMessage: WeakRef<object> }[],
  markers: new Set<symbol>(),
}));

vi.mock(import("./run-attempt-context.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    async prepareCodexAttemptContext(...args) {
      const context = await actual.prepareCodexAttemptContext(...args);
      const { messages } = context.historyState;
      const firstMessage = messages[0];
      assert.ok(firstMessage);
      histories.push({ array: new WeakRef(messages), firstMessage: new WeakRef(firstMessage) });
      return context;
    },
  } satisfies typeof actual;
});

vi.mock(import("./dynamic-tools.js"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createCodexDynamicToolBridge(...args) {
      const bridge = actual.createCodexDynamicToolBridge(...args);
      const tool = bridge.availableTools.find(({ name }) => name === "retention_probe");
      assert.ok(tool);
      const marker: unknown = Object.getOwnPropertyDescriptor(
        tool,
        Symbol.for("openclaw.beforeToolCallWrapped"),
      )?.value;
      assert.ok(typeof marker === "symbol");
      markers.add(marker);
      return bridge;
    },
  } satisfies typeof actual;
});

setupRunAttemptTestHooks({ sessionOwner: null });

function sessionParams(session: number, turn: number) {
  const sessionId = `retention-${session}`;
  const params = createParams(
    path.join(tempDir, `${sessionId}.jsonl`),
    path.join(tempDir, "workspace"),
    {
      sessionId,
      sessionKey: `agent:main:${sessionId}`,
      runId: `run-${session}-${turn}`,
    },
  );
  params.runtimePlan = createCodexRuntimePlanFixture();
  setCodexTestModelSupportsTools(params, true);
  params.onToolOutcome = () => {};
  setCodexTestToolFactory(params, () => [createRuntimeDynamicTool("retention_probe")]);
  return params;
}

async function completeMirroredTurn(
  harness: ReturnType<typeof createStartedThreadHarness>,
  session: number,
  turn: number,
) {
  const params = sessionParams(session, turn);
  const storePath = path.join(tempDir, "sessions.sqlite");
  if (turn === 0) {
    await attachSqliteSessionTarget(params, storePath, params.sessionId);
    await appendSqliteHistoryMessage(params, userMessage("synthetic history ".repeat(14_000), 1));
  } else {
    params.agentId = "main";
    params.sessionTarget = {
      agentId: "main",
      sessionId: params.sessionId,
      sessionKey: `agent:main:${params.sessionId}`,
      storePath,
    };
  }
  const threadId = `thread-${session}`;
  const turnId = `turn-${session}-${turn}`;
  const run = runCodexAppServerAttempt(params);
  await run.waitForTurnAccepted();
  await harness.notify({
    method: "turn/completed",
    params: {
      threadId,
      turn: {
        id: turnId,
        status: "completed",
        items: [
          {
            type: "agentMessage",
            id: `reply-${turnId}`,
            phase: "final_answer",
            text: "Mirrored reply.",
          },
        ],
      },
    },
  });
  await run;
  expect((await readTranscriptMessagesByIdentity(params)).at(-1)).toMatchObject({
    role: "assistant",
    __openclaw: { mirrorIdentity: `${turnId}:assistant` },
  });
  vi.spyOn(harness.client, "addNotificationHandler").mockClear();
  harness.request.mockClear();
  harness.requests.length = 0;
}

it("releases completed Codex transcript histories while late hooks and tool metadata remain reachable", async () => {
  let session = -1;
  let turn = 0;
  const harness = createStartedThreadHarness(
    async (method) => {
      if (method === "thread/start" || method === "thread/resume") {
        return threadStartResult(`thread-${session}`);
      }
      if (method === "turn/start") {
        return turnStartResult(`turn-${session}-${turn}`);
      }
      return undefined;
    },
    { persistedThreads: [] },
  );
  try {
    await completeMirroredTurn(harness, session, turn);
    histories.length = 0;
    markers.clear();
    await nativeHookRelayUnregisterQueue.flush();
    const sessionCount = 4;
    const turnsPerSession = 3;
    for (session = 0; session < sessionCount; session++) {
      for (turn = 0; turn < turnsPerSession; turn++) {
        await completeMirroredTurn(harness, session, turn);
      }
    }
    expect(histories).toHaveLength(sessionCount * turnsPerSession);
    expect(markers.size).toBe(histories.length);
    await expectCollected(...histories.flatMap(({ array, firstMessage }) => [array, firstMessage]));
  } finally {
    await nativeHookRelayUnregisterQueue.flush();
    await harness.client.closeAndWait();
    histories.length = 0;
    markers.clear();
  }
}, 30_000);

it.each(["before", "after"])(
  "drains and releases a Codex hook relay disposed %s scheduling unregister",
  async (disposeWhen) => {
    const disposal = new AbortController();
    let drainCalls = 0;
    function scheduleRelay() {
      const relay = {
        childRouteSignal: disposal.signal,
        unregister: () => disposal.abort(),
        async drain() {
          drainCalls++;
        },
      };
      nativeHookRelayUnregisterQueue.schedule(relay, 60_000);
      return new WeakRef(relay);
    }

    try {
      if (disposeWhen === "before") {
        disposal.abort();
      }
      const relay = scheduleRelay();
      disposal.abort();
      await expectCollected(relay);
      expect(drainCalls).toBe(1);
    } finally {
      await nativeHookRelayUnregisterQueue.clear();
    }
  },
);
