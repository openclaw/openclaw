import { createIdentityFromStatus } from "@openclaw/acp-core/runtime/session-identity";
import { expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { withOpenClawStateDatabaseReadSnapshot } from "../../state/openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import {
  readAcpSessionEntry,
  readAcpSessionEntryAsync,
  upsertAcpSessionMeta,
} from "../runtime/session-meta.js";
import {
  readDurableAcpSignals,
  withAcpCancellationFixture,
} from "./manager.cancel-session.worker.test-support.js";
import {
  cancelSession,
  createGate,
  replaceRuntime,
  runtimeHandle,
  startTurn,
  untilAborted,
} from "./manager.cancellation-locator.test-support.js";
import { stopAcpControllerTurns } from "./manager.controller-test-support.js";
import { DEFAULT_DEPS } from "./manager.types.js";

it.each(["owner", "lifecycle"] as const)(
  "preserves successor metadata after %s replacement during cancelled-turn identity reconciliation",
  (replacement) =>
    withAcpCancellationFixture(async (f) => {
      const entered = createDeferred();
      const status = createGate("Cancellation ended before final identity observation.");
      let signal: AbortSignal | undefined;
      f.runTurn.mockImplementationOnce(async function* (input) {
        signal = input.signal;
        entered.resolve();
        await untilAborted(input.signal);
        yield { type: "done", stopReason: "cancel" };
      });
      f.getStatus.mockImplementation(async () => {
        if (signal?.aborted) {
          await status.wait();
          return { agentSessionId: "old-runtime-observation" };
        }
        return { summary: "ready" };
      });
      const turnResult = Promise.allSettled([startTurn(f, "identity-worker", { text: "first" })]);
      await awaitGateBeforeSettlement(entered.promise, turnResult, "Turn ended before entry.");
      let sql = observeHostDataSql();
      const result = Promise.allSettled([stopAcpControllerTurns(f.target), turnResult]);
      try {
        await status.reached(result);
        sql.restore();
        expect(sql.queries).toEqual([]);
        await replaceSessionEntry(f.target, {
          sessionId: "cancellation-session",
          lifecycleRevision:
            replacement === "lifecycle" ? "successor-lifecycle" : "cancellation-lifecycle",
          updatedAt: 200,
          spawnedBy: replacement === "owner" ? "agent:other:parent" : "agent:main:main",
        });
        await upsertAcpSessionMeta({
          ...f.target,
          skipMaintenance: true,
          mutate: () => ({
            backend: "cancellation-proof",
            agent: "main",
            runtimeSessionName: "successor-runtime",
            mode: "persistent",
            state: "running",
            lastActivityAt: 200,
            identity: createIdentityFromStatus({
              status: { agentSessionId: "successor-agent" },
              now: 200,
            }),
          }),
        });
        sql = observeHostDataSql();
        status.open();
        await result;
        sql.restore();
        expect(readAcpSessionEntry(f.target)?.acp).toMatchObject({
          runtimeSessionName: "successor-runtime",
          state: "running",
          identity: { agentSessionId: "successor-agent" },
        });
        expect(readDurableAcpSignals(f, "identity-worker")).toMatchObject([{ kind: "run_failed" }]);
        expect(f.cancel).toHaveBeenCalledOnce();
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
        status.open();
        await result;
      }
    }),
);

it.each(["trigger", "idle-cancel", "incognito-cancel", "idle-cancel-locator"] as const)(
  "fails closed and closes only authorized unpublished handles when SQLite persistence hits %s",
  (mode) =>
    withAcpCancellationFixture(
      async (f) => {
        const replaced = mode === "idle-cancel-locator";
        const opt = { env: f.state.env };
        const sid = { backendSessionId: "sid-stale" };
        const stale = createIdentityFromStatus({ status: sid, now: 1 });
        await replaceRuntime(f, { identity: stale });
        const close = vi.spyOn(f.runtime, "close");
        const load = vi.spyOn(DEFAULT_DEPS, "loadSessionEntryAsync");
        onTestFinished(() => load.mockRestore());
        if (!replaced) {
          openOpenClawStateDatabase(opt).db.exec(
            "CREATE TRIGGER block_acp_identity_update BEFORE UPDATE ON acp_sessions BEGIN SELECT RAISE(ABORT, 'acp identity persist unavailable'); END;",
          );
        }
        f.ensureSession
          .mockRejectedValueOnce(new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "stale resume"))
          .mockImplementationOnce(async () => {
            if (replaced) {
              await replaceRuntime(f, { runtimeSessionName: "other-runtime", identity: stale });
            } else {
              load.mockRejectedValue(new Error("redundant binding read"));
            }
            return { ...runtimeHandle(f, "fresh-runtime"), backendSessionId: "acpx-sid-fresh" };
          });
        const run = () => (mode === "trigger" ? startTurn(f, mode) : cancelSession(f, mode));
        const op = replaced ? withOpenClawStateDatabaseReadSnapshot(run, opt) : run();
        const msg = "OpenClaw couldn't save the conversation change";
        if (replaced) {
          await expect(op).rejects.not.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
        } else {
          const message = mode === "trigger" ? `${msg} and did not send the message.` : `${msg}.`;
          await expect(op).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED", message });
        }
        const handle = expect.objectContaining({ backendSessionId: "acpx-sid-fresh" });
        const closed = replaced ? [] : [[{ handle, reason: "ensure-meta-failed" }]];
        expect(close.mock.calls).toEqual(closed);
        expect([f.runTurn.mock.calls, f.cancel.mock.calls]).toEqual([[], []]);
        expect(f.manager.getObservabilitySnapshot().runtimeCache.activeSessions).toBe(0);
        const acp = (await readAcpSessionEntryAsync(f.target))?.acp;
        expect(acp?.identity?.acpxSessionId).toBe("sid-stale");
      },
      mode === "incognito-cancel" ? { sessionKey: "agent:main:dashboard:incognito-persist" } : {},
    ),
);
