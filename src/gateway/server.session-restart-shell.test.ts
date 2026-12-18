import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, test, vi } from "vitest";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  ackDelivery,
  claimDeliveryPlatformSendAttempt,
  enqueueDeliveryOnce,
  findDeliveryIntentOwner,
} from "../infra/outbound/delivery-queue-storage.js";
import { getGatewayLifecycleRuntime } from "./server-lifecycle-runtime-context.js";
import { pauseInterruptedShellTurn } from "./session-restart-shell.js";
import { rpcReq, testState } from "./test-helpers.js";
import { setupGatewaySessionsTestHarness } from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir, openClient } = setupGatewaySessionsTestHarness();

test("a disabled channel preserves a pending restart notice and settles a completed one without resending", async () => {
  testState.channelsConfig = { telegram: { enabled: false } };
  const { storePath } = await createSessionStoreDir();
  const { ws } = await openClient();
  const key = "agent:main:dashboard:interrupted-notice";
  const target = { agentId: "main", sessionKey: key, storePath };
  const runtime = expectDefined(getGatewayLifecycleRuntime(), "Gateway lifecycle runtime");
  const send = vi.spyOn(runtime, "sendNotice");
  try {
    const created = await rpcReq(ws, "sessions.create", { agentId: "main", key });
    expect(created).toMatchObject({ ok: true, payload: { key } });
    expect(await rpcReq(ws, "sessions.describe", { key })).toMatchObject({
      ok: true,
      payload: { session: { key } },
    });

    const runId = "interrupted";
    const marker = { sourceRunId: runId };
    const route = { channel: "telegram", to: "original-chat", accountId: "fixture", threadId: 7 };
    await applySessionEntryOperation(target, {
      kind: "fields",
      patch: { activeWriterRunId: runId, resumeAfterRestart: marker },
    });
    const entry = expectDefined(
      await applySessionEntryOperation(target, {
        kind: "shell-call",
        runId,
        call: { callId: "interrupted-call", key: "synthetic-receipt" },
        notice: route,
      }),
      "interrupted session",
    );
    const recover = () => pauseInterruptedShellTurn({ target, entry, marker, assertCurrent() {} });
    await expect(recover()).rejects.toThrow("Channel telegram is disabled");
    const notice = expectDefined(send.mock.calls[0]?.[0], "original notice");
    expect(notice).toMatchObject(route);
    const id = notice.idempotencyKey;
    expect(
      await enqueueDeliveryOnce(
        {
          ...route,
          payloads: [{ text: notice.text }],
          completionRetention: "permanent",
        },
        id,
      ),
    ).toMatchObject({ created: true });

    await expect(recover()).rejects.toThrow("Channel telegram is disabled");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0].idempotencyKey).toBe(id);
    const pending = await readSessionEntryReadOnlyInWorker(target);
    expect(pending?.resumeAfterRestart).toEqual(marker);
    expect(pending?.pendingShellCalls).toEqual(entry.pendingShellCalls);
    expect(await findDeliveryIntentOwner(id)).toMatchObject({
      namespace: "prepared",
      status: "pending",
    });
    const claim = expectDefined(await claimDeliveryPlatformSendAttempt(id), "delivery attempt");
    await ackDelivery(id, undefined, { expectedPlatformSendAttemptId: claim });
    expect(await findDeliveryIntentOwner(id)).toMatchObject({
      namespace: "prepared",
      status: "completed",
    });
    await expect(recover()).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    const settled = expectDefined(
      await readSessionEntryReadOnlyInWorker(target),
      "recovered session",
    );
    expect(settled.resumeAfterRestart).toBeUndefined();
    expect(settled.pendingShellCalls).toBeUndefined();
  } finally {
    send.mockRestore();
    ws.close();
  }
});
