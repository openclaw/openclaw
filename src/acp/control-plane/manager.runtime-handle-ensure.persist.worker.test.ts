import { createIdentityFromStatus } from "@openclaw/acp-core/runtime/session-identity";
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
import {
  replaceRuntime,
  runtimeHandle,
  startTurn,
} from "./manager.cancellation-locator.test-support.js";

it.each(["trigger", "deleted"] as const)(
  "fails closed and closes uncached handle when SQLite identity persistence hits %s",
  (mode) =>
    withAcpCancellationFixture(
      async (f) => {
        const identity = createIdentityFromStatus({
          status: { backendSessionId: "sid-stale" },
          now: 1,
        });
        await replaceRuntime(f, { identity });
        const close = vi.spyOn(f.runtime, "close");
        if (mode === "trigger") {
          openOpenClawStateDatabase({ env: f.state.env }).db.exec(
            "CREATE TRIGGER block_acp_identity_update BEFORE UPDATE ON acp_sessions BEGIN SELECT RAISE(ABORT, 'acp identity persist unavailable'); END;",
          );
        }
        f.ensureSession
          .mockRejectedValueOnce(new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "stale resume"))
          .mockImplementationOnce(async () => {
            if (mode === "deleted") {
              const key = f.target.sessionKey;
              await upsertAcpSessionMeta({
                ...f.target,
                skipMaintenance: true,
                mutate: () => null,
              });
              await deleteSessionEntryLifecycle({
                agentId: f.target.agentId,
                archiveTranscript: false,
                env: f.state.env,
                storePath: resolveSessionStorePathForAcp(f.target).storePath,
                target: { canonicalKey: key, storeKeys: [key] },
              });
            }
            return { ...runtimeHandle(f, "fresh-runtime"), backendSessionId: "acpx-sid-fresh" };
          });
        await expect(startTurn(f, mode)).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
        expect(f.runTurn).not.toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
        expect(close.mock.calls[0]?.[0]).toEqual({
          handle: expect.objectContaining({ backendSessionId: "acpx-sid-fresh" }),
          reason: "ensure-meta-failed",
        });
        expect(f.manager.getObservabilitySnapshot().runtimeCache.activeSessions).toBe(0);
        const stored = (await readAcpSessionEntryAsync(f.target))?.acp;
        expect(stored?.identity?.acpxSessionId).toBe(mode === "trigger" ? "sid-stale" : undefined);
        expect(stored === undefined).toBe(mode === "deleted");
      },
      { sessionKey: `agent:main:acp:ensure-persist-${mode}` },
    ),
);
