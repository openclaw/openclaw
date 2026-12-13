import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import { buildCreatedSessionGoal } from "./goals-transitions.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  persistSessionTranscriptTurn,
  replaceSessionEntrySync,
  type SessionTranscriptTurnPersistOptions as TurnOptions,
} from "./session-accessor.js";
import { loadTranscriptEventsSync } from "./session-accessor.sqlite-read.js";
import { resolveSqliteScope, toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { useTempSessionsFixture } from "./test-helpers.js";
import type { SessionEntry } from "./types.js";

describe("first transcript turn initialization", () => {
  const fixture = useTempSessionsFixture("openclaw-first-goal-turn-");
  const now = Date.now();
  const sessionId = "first-goal-session";
  const scope = () => ({
    agentId: "main",
    sessionKey: "agent:main:main",
    sessionId,
    storePath: fixture.storePath(),
  });
  const operation = {
    operationId: "first-goal-operation",
    objective: "  /stop\nkeep the objective literal\n",
  };
  const baseEntry: SessionEntry = {
    sessionId,
    updatedAt: now,
    sessionStartedAt: now,
    lifecycleRevision: "first-lifecycle",
    createdAt: now,
    createdVia: "operator",
    createdActor: { type: "human", source: "profile", id: "operator-profile" },
    sandbox: "required",
  };
  const initialSessionEntry: SessionEntry = {
    ...baseEntry,
    goal: buildCreatedSessionGoal(baseEntry, { objective: operation.objective }, now),
  };
  const userMessage = () => ({ role: "user" as const, content: operation.objective });
  type ShouldAppend = NonNullable<TurnOptions["messages"]>[number]["shouldAppend"];
  const preparingMessage = (shouldAppend: ShouldAppend) => [
    { message: userMessage(), shouldAppend },
  ];
  const database = () => openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())));
  const counts = () =>
    database()
      .db.prepare(
        `SELECT
          (SELECT count(*) FROM session_nodes) AS nodes,
          (SELECT count(*) FROM session_windows) AS windows,
          (SELECT count(*) FROM transcript_events) AS events`,
      )
      .get();
  const admit = (options: Partial<TurnOptions> = {}) =>
    persistSessionTranscriptTurn(scope(), {
      config: {},
      expectedSessionId: sessionId,
      initialSessionEntry,
      messages: [
        { message: { ...userMessage(), idempotencyKey: `${operation.operationId}:user` } },
      ],
      sessionLifecyclePatch: {
        status: undefined,
        lifecycleRunId: operation.operationId,
      },
      updateMode: "none",
      ...options,
    });

  beforeEach(() => setRuntimeConfigSnapshot({ session: { store: fixture.storePath() } }));
  afterEach(() => {
    vi.restoreAllMocks();
    closeOpenClawAgentDatabasesForTest();
    clearRuntimeConfigSnapshot();
  });

  it("creates the first session with its Goal and input atomically", async () => {
    expect(loadSessionEntry(scope())).toBeUndefined();
    const onMessageCommitted = vi.fn(({ messageId }: { messageId: string }) => {
      expect(loadTranscriptEventsSync(scope())).toContainEqual(
        expect.objectContaining({
          id: messageId,
          message: expect.objectContaining({ role: "user" }),
        }),
      );
    });
    const turn = await admit({ onMessageCommitted });
    expect(turn.sessionEntry?.status).toBeUndefined();
    expect(turn).toMatchObject({
      messages: [{ appended: true }],
      sessionEntry: {
        ...initialSessionEntry,
        updatedAt: expect.any(Number),
        lifecycleRunId: operation.operationId,
        goal: { objective: operation.objective, status: "active" },
      },
    });
    expect(turn.sessionEntry!.updatedAt).toBeGreaterThanOrEqual(now);
    expect(turn.sessionEntry!.updatedAt).toBeLessThanOrEqual(Date.now());
    expect(turn.messages[0]?.message).toMatchObject({ content: operation.objective });
    expect(onMessageCommitted).toHaveBeenCalledTimes(1);
    expect(counts()).toEqual({ nodes: 1, windows: 1, events: 2 });
  });

  it.for(["success", "callback failure", "completion failure"] as const)(
    "joins accepted committed work before publication or %s settlement",
    async (mode, test) => {
      const accepted = createDeferred();
      const release = createDeferred();
      const order: string[] = [];
      const failure = new Error(mode);
      const unsubscribe = onSessionTranscriptUpdate((update) => {
        if (update.target.sessionId === sessionId) {
          order.push("published");
        }
      });
      let callbacks = 0;
      const append = admit({
        updateMode: "inline",
        messages: [
          { message: userMessage() },
          { message: { role: "assistant", content: "Committed reply" } },
        ],
        onMessageCommitted: (_receipt, acceptCompletion) => {
          const index = ++callbacks;
          order.push(`accepted:${index}`);
          acceptCompletion(async () => {
            await release.promise;
            order.push(`completed:${index}`);
            if (mode === "completion failure" && index === 1) {
              throw failure;
            }
          });
          if (index === 2) {
            accepted.resolve();
            if (mode === "callback failure") {
              throw failure;
            }
          }
        },
      });
      const outcome = append.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await racePromiseWithAbortSignal(
          awaitGateBeforeSettlement(
            accepted.promise,
            outcome,
            "Commit settled before both callbacks accepted work",
          ),
          test.signal,
        );
        const acceptedOrder = ["accepted:1", "accepted:2"];
        const completedOrder = [...acceptedOrder, "completed:1", "completed:2"];
        expect(order).toEqual(acceptedOrder);
        release.resolve();
        const result = await outcome;
        if (mode === "success") {
          expect(result).toMatchObject({
            value: { messages: [{ appended: true }, { appended: true }] },
          });
          expect(order).toEqual([...completedOrder, "published", "published"]);
        } else {
          expect(result).toEqual({ error: failure });
          expect(order).toEqual(completedOrder);
        }
        expect(counts()).toEqual({ nodes: 1, windows: 1, events: 3 });
      } finally {
        release.resolve();
        await outcome;
        unsubscribe();
      }
    },
  );

  it.each(["competing-session", sessionId])(
    "does not replace %s created during preparation",
    async (competingSessionId) => {
      const competing = { sessionId: competingSessionId, updatedAt: now };
      const turn = await admit({
        messages: preparingMessage(() => {
          // Direct/cross-process writers bypass the process-local queue.
          replaceSessionEntrySync(scope(), competing);
          return true;
        }),
      });
      expect(turn).toMatchObject({ rejectedReason: "session-rebound", messages: [] });
      expect(loadSessionEntry(scope())).toMatchObject(competing);
      expect(loadSessionEntry(scope())?.goal).toBeUndefined();
      expect(await loadTranscriptEvents(scope())).toEqual([]);
      expect(counts()).toEqual({ nodes: 1, windows: 1, events: 0 });
    },
  );

  it("keeps first-session creation absent when admission authority closes during preparation", async () => {
    let current = true;
    await expect(
      admit({
        assertCurrent: () => {
          if (!current) {
            throw new Error("admission closed");
          }
        },
        messages: preparingMessage(async () => {
          current = false;
          return true;
        }),
      }),
    ).rejects.toThrow("admission closed");
    expect(counts()).toEqual({ nodes: 0, windows: 0, events: 0 });
  });
});
