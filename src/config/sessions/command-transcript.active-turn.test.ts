import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { readVisibleSessionTranscriptMessageEntries } from "../../plugin-sdk/session-transcript-runtime.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { markReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import { testing as controllerTesting } from "../../sessions/session-controller.test-support.js";
import {
  recordDeliveredCommandExchange,
  recordGatewayDeliveredCommandExchange,
} from "./command-transcript.js";
import { loadSessionEntryReadOnly } from "./session-accessor.js";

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
  // The running turn's model-context fence stays untouched while it works.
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

  // The other store's turn is admitted but not executing, so this write goes through now.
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
  // The other store's turn is still running; it must not hold this exchange back.
  await vi.waitFor(
    async () => expect(await readVisibleSessionTranscriptMessageEntries(own)).toHaveLength(2),
    { timeout: 15_000 },
  );
});

async function deferredCommandFixture(label: string, sessionId: string) {
  const state = await createOpenClawTestState({ label, applyEnv: false });
  onTestFinished(() => state.cleanup());
  const storePath = state.path("sessions.json");
  const target = { agentId: "main", storePath, sessionKey: `agent:main:telegram:group:${label}` };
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
  return { target, storePath, sessionId, read, finish, turn };
}

it("skips the acknowledgement when the deferred input does not persist", async () => {
  const fixture = await deferredCommandFixture("command-input-blocked", "busy-input");
  const settled = createDeferred();
  const persistDeferredInput = vi.fn(async () => undefined);
  await expect(
    recordGatewayDeliveredCommandExchange({
      ...fixture.target,
      config: { session: { store: fixture.storePath } },
      commandText: "/think",
      commandId: "telegram:default:blocked:1",
      replyId: "menu",
      replyText: "Choose level for /think.",
      persistDeferredInput,
      onDeferredSettled: () => settled.resolve(),
    }),
  ).resolves.toMatchObject({ ok: false, reason: "deferred until the active turn settles" });
  fixture.finish.resolve();
  await fixture.turn;
  await settled.promise;
  expect(persistDeferredInput).toHaveBeenCalledTimes(1);
  expect(await fixture.read()).toEqual([]);
});

it("skips the acknowledgement when the session rebinds while its turn is still running", async () => {
  const fixture = await deferredCommandFixture("command-destination-rebound", "busy-rebind");
  const settled = createDeferred();
  const assertCurrent = () => {
    const current = loadSessionEntryReadOnly({
      agentId: fixture.target.agentId,
      storePath: fixture.storePath,
      sessionKey: fixture.target.sessionKey,
    });
    if (current?.sessionId !== fixture.sessionId) {
      throw new Error("Committed chat input session changed");
    }
  };
  await expect(
    recordGatewayDeliveredCommandExchange({
      ...fixture.target,
      config: { session: { store: fixture.storePath } },
      assertCurrent,
      commandText: "/think",
      commandId: "telegram:default:rebound:1",
      replyId: "menu",
      replyText: "Choose level for /think.",
      persistDeferredInput: async () => ({ message: {} }),
      onDeferredSettled: () => settled.resolve(),
    }),
  ).resolves.toMatchObject({ ok: false, reason: "deferred until the active turn settles" });
  await upsertSessionEntry({
    ...fixture.target,
    entry: { sessionId: "rebound", updatedAt: 2 },
  });
  fixture.finish.resolve();
  await fixture.turn;
  await settled.promise;
  expect(await fixture.read()).toEqual([]);
  expect(await fixture.read("rebound")).toEqual([]);
});

it("keeps the acknowledgement after a compaction that preserves the session destination", async () => {
  const fixture = await deferredCommandFixture("command-compacted", "compacting");
  const assertCurrent = () => {
    const current = loadSessionEntryReadOnly({
      agentId: fixture.target.agentId,
      storePath: fixture.storePath,
      sessionKey: fixture.target.sessionKey,
    });
    if (current?.sessionId !== fixture.sessionId) {
      throw new Error("Committed chat input session changed");
    }
  };
  await expect(
    recordGatewayDeliveredCommandExchange({
      ...fixture.target,
      config: { session: { store: fixture.storePath } },
      assertCurrent,
      commandText: "/think",
      commandId: "telegram:default:compacted:1",
      replyId: "menu",
      replyText: "Choose level for /think.",
      persistDeferredInput: async () => ({ message: {} }),
    }),
  ).resolves.toMatchObject({ ok: false, reason: "deferred until the active turn settles" });
  await upsertSessionEntry({
    ...fixture.target,
    entry: { sessionId: fixture.sessionId, lifecycleRevision: "compacted-revision", updatedAt: 2 },
  });
  fixture.finish.resolve();
  await fixture.turn;
  await vi.waitFor(async () => expect(await fixture.read()).toHaveLength(2), { timeout: 15_000 });
});
