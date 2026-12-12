import { expect, it, vi } from "vitest";
import { deleteSessionEntryLifecycle } from "../../config/sessions/session-accessor.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import {
  readAcpSessionEntryAsync,
  resolveSessionStorePathForAcp,
  upsertAcpSessionMeta,
} from "../runtime/session-meta.js";
import { withAcpCancellationFixture } from "./manager.cancel-session.worker.test-support.js";
import { replaceRuntime, startTurn } from "./manager.cancellation-locator.test-support.js";

it.each(["trigger", "deleted"] as const)(
  "fails closed and closes uncached handle when SQLite identity persistence hits %s",
  async (mode) => {
    await withAcpCancellationFixture(
      async (f) => {
        await replaceRuntime(f, {
          identity: {
            state: "resolved",
            acpxSessionId: "acpx-sid-stale",
            source: "ensure",
            lastUpdatedAt: 100,
          },
        });
        const close = vi.spyOn(f.runtime, "close");
        if (mode === "trigger") {
          openOpenClawStateDatabase({ env: f.state.env }).db.exec(
            "CREATE TRIGGER block_acp_identity_update BEFORE UPDATE ON acp_sessions BEGIN SELECT RAISE(ABORT, 'acp identity persist blocked'); END;",
          );
        }
        f.ensureSession.mockImplementation(async (input) => {
          if (input.resumeSessionId) {
            throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "stale resume");
          }
          if (mode === "deleted") {
            await upsertAcpSessionMeta({ ...f.target, skipMaintenance: true, mutate: () => null });
            await deleteSessionEntryLifecycle({
              agentId: f.target.agentId,
              archiveTranscript: false,
              env: f.state.env,
              storePath: resolveSessionStorePathForAcp(f.target).storePath,
              target: { canonicalKey: f.target.sessionKey, storeKeys: [f.target.sessionKey] },
            });
          }
          return {
            sessionKey: f.target.sessionKey,
            backend: "cancellation-proof",
            runtimeSessionName: "fresh-runtime",
            backendSessionId: "acpx-sid-fresh",
          };
        });
        try {
          await expect(startTurn(f, `persist-${mode}`)).rejects.toMatchObject({
            code: "ACP_SESSION_INIT_FAILED",
          });
          expect(f.runTurn).not.toHaveBeenCalled();
          expect(close).toHaveBeenCalledOnce();
          expect(close).toHaveBeenCalledWith({
            handle: expect.objectContaining({ backendSessionId: "acpx-sid-fresh" }),
            reason: "ensure-meta-failed",
          });
          expect(close.mock.calls[0]?.[0]).not.toHaveProperty("discardPersistentState");
          expect(f.manager.getObservabilitySnapshot().runtimeCache.activeSessions).toBe(0);
          const stored = await readAcpSessionEntryAsync(f.target);
          if (mode === "trigger") {
            expect(stored?.acp?.identity?.acpxSessionId).toBe("acpx-sid-stale");
          } else {
            expect(stored?.acp).toBeUndefined();
          }
        } finally {
          close.mockRestore();
        }
      },
      { sessionKey: `agent:main:acp:ensure-persist-${mode}` },
    );
  },
);
