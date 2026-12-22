import fs from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import {
  replaceSessionEntry,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { withExecRequestTurn } from "../infra/exec-request-context.js";
import { peekSystemEventEntries } from "../infra/system-events.js";
import { captureExecRequestCancellation } from "./bash-process-control.js";
import { getFinishedSession, waitForExecScope } from "./bash-process-registry.js";
import { listYieldAwaitableExecs } from "./bash-tools.exec-notify.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { runningSession } from "./bash-tools.lifecycle.test-support.js";
import { createRequesterYieldCallback } from "./openclaw-tools.requester-yield.js";
export async function seedOrigin(sessionKey: string, spawnedBy?: string) {
  await replaceSessionEntry(
    { agentId: "main", sessionKey },
    {
      sessionId: sessionKey.replaceAll(":", "-"),
      lifecycleRevision: "original",
      updatedAt: Date.now(),
      sessionStartedAt: Date.now(),
      permissionMode: "full",
      ...(spawnedBy ? { spawnedBy, spawnDepth: 1 } : {}),
    },
  );
}

export function registerServiceWakeTests(
  workspaceDir: () => string,
  receipts: unknown[],
  backgroundExec: (
    key: string,
    overrides: ExecToolDefaults,
  ) => (id: string, script: string) => Promise<{ details: Parameters<typeof runningSession>[0] }>,
  waitForRelease: (release: string) => string,
) {
  test.for(["launch", "later wait"])(
    "Stop leaves a background service running without waking its %s request",
    async (phase, { signal }) => {
      const sessionKey = "agent:main:dashboard:stopped-waiter";
      await seedOrigin(sessionKey);
      const origin = {
        agentId: "main",
        sessionKey,
        sessionId: sessionKey.replaceAll(":", "-"),
        runId: "launch",
      };
      const release = path.join(workspaceDir(), `release-stopped-${phase}`);
      const notifyOnExitEmptySuccess = phase === "later wait";
      const started = await withExecRequestTurn({ identity: origin }, async () => {
        const exec = backgroundExec(sessionKey, { ...origin, notifyOnExitEmptySuccess });
        return runningSession((await exec("service", waitForRelease(release))).details);
      });
      const identity = { ...origin, runId: phase };
      if (phase === "later wait") {
        identity.sessionId = "rotated-waiter";
        await upsertSessionEntryCore(origin, { sessionId: identity.sessionId });
        const claim = await withExecRequestTurn({ identity }, async () =>
          createRequesterYieldCallback({
            requesterSessionKey: sessionKey,
            requesterAgentId: identity.agentId,
            requesterTurnRunId: identity.runId,
            sessionId: identity.sessionId,
          }),
        );
        expect(await claim?.()).toBe(true);
        expect(captureExecRequestCancellation(origin).cancel()).toBe(false);
      }
      const stop = captureExecRequestCancellation(identity);
      stop.cancel();
      await stop.settle();
      const awaitable = listYieldAwaitableExecs(origin).map((session) => session.id);
      await fs.writeFile(release, "release");
      await withinTest(waitForExecScope(sessionKey), signal);
      expect(getFinishedSession(started.sessionId)).toMatchObject({
        exitCode: 0,
        tail: "WAITER_DONE",
      });
      expect(peekSystemEventEntries(sessionKey)).toEqual([]);
      expect(receipts).toHaveLength(0);
      expect(awaitable).toEqual([]);
    },
  );
}
