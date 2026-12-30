import { describe, expect, it, vi } from "vitest";
import { createEnteredGate, createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import * as withdrawal from "../../config/sessions/session-pending-input-withdrawal.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { isRpcSourceQueued } from "../../sessions/session-controller.rpc-sources.js";
import { registerChatAbortController } from "../chat-abort.js";
import { createRpcSourceForTest, claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import {
  createActiveRun as createUnscopedRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

vi.mock("../session-utils.js", async (original) => ({
  ...(await original<typeof import("../session-utils.js")>()),
  loadGatewaySessionEntryReadOnlyInWorker: async () => ({
    cfg: {},
    agentId: "main",
    canonicalKey: "main",
    entry: { sessionId: "main-session" },
    storePath: "/synthetic/withdrawal/sessions.json",
  }),
}));

function queuedRun(runId: string) {
  const source = createUnscopedRun("main", {
    storeScope: "/synthetic/withdrawal/sessions.json",
    sessionId: "main-session",
    agentId: "main",
    queued: true,
    runId,
  });
  const context = createChatAbortContext({
    sources: [[runId, source]],
    getSessionEventSubscriberConnIds: () => new Set(),
  });
  return { source, context };
}

function withdraw(
  context: Parameters<typeof invokeChatAbortHandler>[0]["context"],
  runId: string,
  handler = handleChatAbortRequestWithLifecycle,
) {
  return invokeChatAbortHandler({
    handler,
    context,
    request: { sessionKey: "main", runId, discardPendingInput: true },
    client: { connect: { scopes: ["operator.admin"] } },
  });
}

describe("chat.abort exact controller input withdrawal", () => {
  it("signals an exact cancellation at queue commit, before terminal persistence", async () => {
    const runId = "queued";
    const { source, context } = queuedRun(runId);
    const persistence = Promise.withResolvers<void>();
    const terminal = createTestCheckpoint();
    source.adapter.projectSessionTerminalPersistence = persistence.promise;
    const applied = vi.fn(() => expect(source.input.abortSignal.aborted).toBe(true));
    const respond = vi.fn();
    const stopping = invokeChatAbortHandler({
      handler: (options) =>
        handleChatAbortRequestWithLifecycle(
          { ...options, onSessionQueueClearApplied: applied },
          {
            markPhase: (phase) => {
              if (phase === "terminalPersistence") {
                terminal.resolve();
              }
            },
          },
        ),
      context,
      request: { sessionKey: "main", runId },
      client: { connect: { scopes: ["operator.admin"] } },
      respond,
    });
    try {
      await terminal.waitBefore(stopping, "exact cancellation did not reach persistence");
      expect(applied).toHaveBeenCalledOnce();
      expect(respond).not.toHaveBeenCalled();
    } finally {
      persistence.resolve();
      await stopping;
    }
    expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: true, runIds: [runId] });
  });

  it("withdraws its own input when a duplicate admission is refused during withdrawal", async () => {
    const runId = "withdrawal-collision";
    const { source, context } = queuedRun(runId);
    let foreign: ReturnType<typeof registerChatAbortController> | undefined;
    const discard = vi
      .spyOn(withdrawal, "discardSessionPendingInput")
      .mockImplementation(async (_scope, _runId, assertCurrent) => {
        assertCurrent();
        foreign = registerChatAbortController({
          target: captureSessionTarget({
            storeScope: "/synthetic/foreign-withdrawal/sessions.json",
            sessionKey: "main",
            incarnation: "main-session",
            agentId: "main",
          }),
          sessionKey: "main",
          sessionId: "main-session",
          agentId: "main",
          timeoutMs: 60_000,
          runId,
        });
        expect(foreign.registered).toBe(false);
        assertCurrent();
        return true;
      });
    try {
      const respond = await withdraw(context, runId);
      expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: true, runIds: [runId] });
      expect(discard).toHaveBeenCalledOnce();
      expect(source.input).toMatchObject({ abortSignal: { aborted: true }, withdrawalHolds: 0 });
      expect(foreign).toMatchObject({ controller: { signal: { aborted: false } } });
    } finally {
      discard.mockRestore();
    }
  });

  it.each(["rejected", "committed and revoked"] as const)(
    "retains atomic input custody when the write is %s",
    async (outcome) => {
      const gate = createEnteredGate();
      const { source: input, context } = queuedRun(" source ");
      const persistence = Promise.withResolvers<void>();
      input.adapter.projectSessionTerminalPersistence = persistence.promise;
      let current = true;
      const discard = vi
        .spyOn(withdrawal, "discardSessionPendingInput")
        .mockImplementation(async (_scope, runId, assertCurrent) => {
          expect(runId).toBe(" source ");
          assertCurrent();
          await gate.hold();
          assertCurrent();
          if (outcome === "rejected") {
            throw new Error("write refused");
          }
          current = false;
          return true;
        });
      const applied = vi.fn(() => {
        expect(input.input.abortSignal.aborted).toBe(true);
        expect(input.input.withdrawalHolds).toBe(0);
      });
      const stopping = withdraw(context, " source ", (options) =>
        handleChatAbortRequestWithLifecycle({
          ...options,
          hasCurrentClientAuthority: () => current,
          onSessionQueueClearApplied: applied,
        }),
      );
      try {
        await gate.entered;
        expect(applied).not.toHaveBeenCalled();
        expect(input.input).toMatchObject({ withdrawalHolds: 1, abortSignal: { aborted: false } });
        gate.release();
        if (outcome === "rejected") {
          await expect(stopping).rejects.toThrow("write refused");
          expect(isRpcSourceQueued(input)).toBe(true);
          expect(input.input.abortSignal.aborted).toBe(false);
        } else {
          const respond = await stopping;
          expect(input.input.abortSignal.aborted).toBe(true);
          expect(respond).toHaveBeenCalledWith(true, {
            ok: true,
            aborted: true,
            runIds: [" source "],
          });
        }
        expect(applied).toHaveBeenCalledTimes(outcome === "rejected" ? 0 : 1);
        expect(input.input.withdrawalHolds).toBe(0);
      } finally {
        persistence.resolve();
        gate.release();
        await stopping.catch(() => {});
        discard.mockRestore();
      }
    },
  );

  it("never withdraws an execution claim or a byte-distinct protocol run", async () => {
    const source = createRpcSourceForTest(
      {},
      {
        runId: " source ",
        sessionKey: "main",
        sessionId: "main-session",
        agentId: "main",
      },
    );
    const release = await claimRpcSourceForTest(source);
    const context = createChatAbortContext({ sources: new Map([[" source ", source]]) });
    const discard = vi.spyOn(withdrawal, "discardSessionPendingInput");
    try {
      for (const runId of ["source", " source "]) {
        const respond = await withdraw(context, runId);
        expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: false, runIds: [] });
      }
      expect(discard).not.toHaveBeenCalled();
      expect(source.input.abortSignal.aborted).toBe(false);
    } finally {
      release();
      discard.mockRestore();
    }
  });
});

describe("chat.abort session Stop of controller input", () => {
  it("names queued input without a Gateway source by its protocol run id", async () => {
    const { input } = createUnscopedRun("main", {
      storeScope: "/synthetic/withdrawal/sessions.json",
      sessionId: "main-session",
      agentId: "main",
      queued: true,
      runId: "channel-input-run",
    });
    const respond = await invokeChatAbortHandler({
      handler: handleChatAbortRequestWithLifecycle,
      context: createChatAbortContext({ getSessionEventSubscriberConnIds: () => new Set() }),
      request: { sessionKey: "main" },
      client: { connect: { scopes: ["operator.admin"] } },
    });
    expect(input.abortSignal.aborted).toBe(true);
    expect(respond).toHaveBeenCalledWith(true, {
      ok: true,
      aborted: true,
      runIds: ["channel-input-run"],
    });
  });
});
