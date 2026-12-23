import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { markReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import { CommandTranscriptDestinationChangedError } from "./command-transcript-destination-error.js";
import {
  deferGatewayTranscriptAppendAfterActiveTurn,
  recordDeliveredCommandExchange,
} from "./command-transcript.js";

afterEach(() => controllerTesting.resetSessionControllerForTest());

it("records a mid-turn exchange as context after the active turn settles", async () => {
  const state = await createOpenClawTestState({ label: "command-active-turn", applyEnv: false });
  onTestFinished(() => state.cleanup());
  const storePath = state.path("sessions.json");
  const target = { agentId: "main", storePath, sessionKey: "agent:main:telegram:group:g1" };
  const sessionId = "busy-session";
  await upsertSessionEntry({ ...target, entry: { sessionId, updatedAt: 1 } });
  const read = async (targetSessionId = sessionId) =>
    (
      await readVisibleSessionTranscriptMessageEntries({ ...target, sessionId: targetSessionId })
    ).map((entry) => entry.message);
  const [started, finish] = [createDeferred(), createDeferred()];
  const turn = withSessionTurn(
    { sessionKey: target.sessionKey, sessionId, storePath, agentId: "main" },
    async (operation) => {
      markReplyOperationExecutionStarted(operation!);
      started.resolve();
      await finish.promise;
    },
  );
  await started.promise;

  await expect(
    recordDeliveredCommandExchange({
      ...target,
      config: { session: { store: storePath } },
      expectedSessionId: sessionId,
      commandText: "/think",
      commandId: "telegram:default:g1:1",
      replyId: "menu",
      replyText: "Choose level for /think.",
    }),
  ).resolves.toMatchObject({ ok: false, reason: "deferred until the active turn settles" });
  expect(await read()).toEqual([]);

  finish.resolve();
  await turn;
  await vi.waitFor(async () => expect(await read()).toHaveLength(2), { timeout: 15_000 });
  const messages = await read();
  expect(messages).toEqual([
    expect.objectContaining({ role: "user", content: [{ type: "text", text: "/think" }] }),
    expect.objectContaining({
      role: "assistant",
      content: [{ type: "text", text: "Choose level for /think." }],
    }),
  ]);
  for (const message of messages) {
    expect(message).not.toHaveProperty("excludeFromContext");
  }
});

it("scopes the active-turn check to the store being written", async () => {
  const state = await createOpenClawTestState({ label: "command-shared-key", applyEnv: false });
  onTestFinished(() => state.cleanup());
  const sessionKey = "agent:main:telegram:group:g2";
  const [busyStore, idleStore] = [state.path("busy.json"), state.path("idle.json")];
  await upsertSessionEntry({
    agentId: "main",
    storePath: idleStore,
    sessionKey,
    entry: { sessionId: "idle", updatedAt: 1 },
  });
  const [started, finish] = [createDeferred(), createDeferred()];
  const turns = [busyStore, idleStore].map((storePath, index) =>
    withSessionTurn(
      { sessionKey, sessionId: `s${index}`, storePath, agentId: "main" },
      async (operation) => {
        if (index === 0) {
          markReplyOperationExecutionStarted(operation!);
          started.resolve();
        }
        await finish.promise;
      },
    ),
  );
  await started.promise;
  onTestFinished(async () => {
    finish.resolve();
    await Promise.all(turns);
  });

  await expect(
    recordDeliveredCommandExchange({
      agentId: "main",
      storePath: idleStore,
      sessionKey,
      config: { session: { store: idleStore } },
      commandText: "/think",
      commandId: "telegram:default:g2:1",
      replyId: "menu",
      replyText: "Choose level for /think.",
    }),
  ).resolves.toMatchObject({ ok: true });
});

it("records once its own store's turn settles while another store stays busy", async () => {
  const state = await createOpenClawTestState({ label: "command-own-store", applyEnv: false });
  onTestFinished(() => state.cleanup());
  const sessionKey = "agent:main:telegram:group:g3";
  const [ownStore, otherStore] = [state.path("own.json"), state.path("other.json")];
  const own = { agentId: "main", storePath: ownStore, sessionKey, sessionId: "own" };
  await upsertSessionEntry({ ...own, entry: { sessionId: "own", updatedAt: 1 } });
  const runTurn = (storePath: string, sessionId: string) => {
    const [started, finish] = [createDeferred(), createDeferred()];
    const turn = withSessionTurn(
      { sessionKey, sessionId, storePath, agentId: "main" },
      async (operation) => {
        markReplyOperationExecutionStarted(operation!);
        started.resolve();
        await finish.promise;
      },
    );
    return { started, finish, turn };
  };
  const [ownTurn, otherTurn] = [runTurn(ownStore, "t0"), runTurn(otherStore, "t1")] as const;
  await Promise.all([ownTurn.started.promise, otherTurn.started.promise]);
  onTestFinished(async () => {
    otherTurn.finish.resolve();
    await Promise.all([ownTurn.turn, otherTurn.turn]);
  });

  await expect(
    recordDeliveredCommandExchange({
      ...own,
      config: { session: { store: ownStore } },
      commandText: "/think",
      commandId: "telegram:default:g3:1",
      replyId: "menu",
      replyText: "Choose level for /think.",
    }),
  ).resolves.toMatchObject({ ok: false, reason: "deferred until the active turn settles" });
  ownTurn.finish.resolve();
  await ownTurn.turn;
  await vi.waitFor(
    async () => expect(await readVisibleSessionTranscriptMessageEntries(own)).toHaveLength(2),
    { timeout: 15_000 },
  );
});

it("bounds deferred exchanges per physical session and reports overflow", async () => {
  const state = await createOpenClawTestState({ label: "command-deferred-bound", applyEnv: false });
  onTestFinished(() => state.cleanup());
  const storePath = state.path("sessions.json");
  const target = { agentId: "main", storePath, sessionKey: "agent:main:telegram:group:g4" };
  const sessionId = "bounded-session";
  await upsertSessionEntry({ ...target, entry: { sessionId, updatedAt: 1 } });
  const [started, finish] = [createDeferred(), createDeferred()];
  const turn = withSessionTurn(
    { sessionKey: target.sessionKey, sessionId, storePath, agentId: "main" },
    async (operation) => {
      markReplyOperationExecutionStarted(operation!);
      started.resolve();
      await finish.promise;
    },
  );
  await started.promise;
  const settled = vi.fn();
  const pending = Array.from({ length: 33 }, () =>
    deferGatewayTranscriptAppendAfterActiveTurn(
      {
        ...target,
        config: { session: { store: storePath } },
        persistDeferredInput: async () => ({ id: "receipt" }),
        onDeferredSettled: settled,
      },
      async () => undefined,
    ),
  );
  await expect(pending[32]).resolves.toEqual({ ok: false, reason: "deferred queue full" });
  expect(settled).toHaveBeenCalledTimes(1);
  finish.resolve();
  await turn;
  await expect(Promise.all(pending.slice(0, 32))).resolves.toEqual(
    Array.from({ length: 32 }, () => ({ ok: true })),
  );
  expect(settled).toHaveBeenCalledTimes(33);
});

it("reports the deferred recording outcome apart from the command acknowledgement", async () => {
  const state = await createOpenClawTestState({
    label: "command-deferred-outcome",
    applyEnv: false,
  });
  onTestFinished(() => state.cleanup());
  const storePath = state.path("sessions.json");
  const target = { agentId: "main", storePath, sessionKey: "agent:main:telegram:group:g5" };
  await upsertSessionEntry({ ...target, entry: { sessionId: "outcome-session", updatedAt: 1 } });
  const settled = vi.fn();
  const attempt = (persistDeferredInput: () => Promise<unknown>, append: () => Promise<unknown>) =>
    deferGatewayTranscriptAppendAfterActiveTurn(
      {
        ...target,
        config: { session: { store: storePath } },
        persistDeferredInput,
        onDeferredSettled: settled,
      },
      append,
    );

  await expect(
    attempt(
      async () => undefined,
      async () => undefined,
    ),
  ).resolves.toEqual({ ok: false, reason: "acknowledged input did not persist" });
  await expect(
    attempt(
      async () => ({ id: "receipt" }),
      async () => {
        throw new CommandTranscriptDestinationChangedError();
      },
    ),
  ).resolves.toEqual({ ok: false, reason: "destination changed" });
  await expect(
    attempt(
      async () => ({ id: "receipt" }),
      async () => {
        throw new Error("storage unavailable");
      },
    ),
  ).resolves.toEqual({ ok: false, reason: "transcript recording failed" });
  await expect(
    attempt(
      async () => ({ id: "receipt" }),
      async () => undefined,
    ),
  ).resolves.toEqual({
    ok: true,
  });
  expect(settled).toHaveBeenCalledTimes(4);
});
