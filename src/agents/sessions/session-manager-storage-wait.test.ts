import { setImmediate as nextTurn } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { loadTranscriptEvents } from "../../config/sessions/session-accessor.js";
import { getOwnedSessionTranscriptActor } from "../../config/sessions/transcript-write-context.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-error.js";
import { forceFullGc } from "../../test-utils/retention.js";
import { prepareEmbeddedAttemptTranscriptLifecycle } from "../embedded-agent-runner/run/attempt-transcript-lifecycle-prepare.js";
import { withSessionState } from "./session-manager-fixtures.test-support.js";
import { withSelectedTranscriptReader } from "./session-manager-reader.test-support.js";
import { SessionManager } from "./session-manager.js";

const diskFull = () =>
  Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });

async function withTurn(
  run: (fixture: {
    manager: SessionManager;
    turn: AbortController;
    onWait: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof spyOnWrite>;
    saved: () => Promise<unknown[]>;
  }) => Promise<void>,
) {
  await withSessionState("storage-wait", async ({ state, scope }) => {
    await withSelectedTranscriptReader(
      scope,
      async () => {
        const binding = expectDefined(getOwnedSessionTranscriptActor(scope), "session actor");
        const turn = new AbortController();
        const onWait = vi.fn();
        binding.storageWait = { signal: turn.signal, onWait };
        const manager = await SessionManager.openAsync(scope, state.root);
        await run({
          manager,
          turn,
          onWait,
          write: spyOnWrite(binding.actor),
          saved: () => loadTranscriptEvents(scope),
        });
      },
      true,
    );
  });
}

function spyOnWrite(
  actor: NonNullable<ReturnType<typeof getOwnedSessionTranscriptActor>>["actor"],
) {
  return vi.spyOn(actor, "appendTranscriptEvent");
}

it("saves a new chat's first entries once after the disk was full", async () => {
  await withTurn(async ({ manager, onWait, write, saved }) => {
    write.mockRejectedValueOnce(diskFull());
    await manager.appendModelChange("mock", "m1");
    write.mockResolvedValueOnce({
      kind: "rolled-back",
      error: { name: "Error", message: "database or disk is full" },
    });
    await manager.appendMessageAsync(makeUserMessage("hi", 2));
    write.mockRejectedValueOnce(diskFull());
    await manager.appendCustomMessageEntryAsync("note", "context", false, undefined, 3);

    expect(write).toHaveBeenCalledTimes(6);
    expect(onWait).toHaveBeenCalledTimes(3);
    expect(await saved()).toEqual(
      ["session", "model_change", "message", "custom_message"].map((type) =>
        expect.objectContaining({ type }),
      ),
    );
  });
});

it("does not repeat a write that may have been saved", async () => {
  await withTurn(async ({ manager, write }) => {
    write.mockRejectedValueOnce(
      Object.assign(new SqliteWorkerError("database or disk is full", "outcome-unknown"), {
        cause: diskFull(),
      }),
    );
    await expect(manager.appendMessageAsync(makeUserMessage("hi", 2))).rejects.toThrow("full");
    expect(write).toHaveBeenCalledOnce();
  });
});

it("stops waiting for space once the turn is stopped", async () => {
  await withTurn(async ({ manager, turn, write, saved }) => {
    write.mockImplementation(async () => {
      setImmediate(() => turn.abort());
      throw diskFull();
    });
    await expect(manager.appendMessageAsync(makeUserMessage("hi", 2))).rejects.toThrow("full");
    expect(write).toHaveBeenCalledOnce();
    expect(await saved()).not.toContainEqual(expect.objectContaining({ type: "message" }));
  });
});

it("lets go of a finished turn's conversation while its writer and signals live on", async () => {
  await withSessionState("storage-wait-release", async ({ scope }) => {
    const turn = new AbortController();
    const run = new AbortController();
    async function finishTurn() {
      const conversation = { messages: ["First user turn"] };
      const prepared = await prepareEmbeddedAttemptTranscriptLifecycle({
        attempt: {
          config: {},
          runId: "storage-wait-release",
          sessionId: scope.sessionId,
          sessionFile: scope.sessionKey,
          sessionKey: scope.sessionKey,
          sessionTarget: scope,
          abortSignal: turn.signal,
          onAgentEvent: () => void conversation.messages.length,
        },
        runAbortController: run,
        externalAbortController: { arm() {}, async throwIfFiredAfterPrepCleanup() {} },
      });
      const binding = expectDefined(
        prepared.ownedTranscriptWriteContext.sessionActor,
        "session actor",
      );
      expectDefined(binding.storageWait?.onWait, "storage wait notice")(diskFull());
      await prepared.transcriptLifecycle.dispose();
      return { prepared, binding, conversation: new WeakRef(conversation) };
    }
    const finished = await finishTurn();
    await nextTurn();
    forceFullGc();
    expect(finished.conversation.deref()).toBeUndefined();
    expect(finished.binding.storageWait).toBeUndefined();
    await expect(finished.prepared.withOwnedTranscriptWrite(async () => {})).rejects.toThrow(
      "attempt disposed",
    );
    expect([turn.signal.aborted, run.signal.aborted]).toEqual([false, false]);
  });
});
