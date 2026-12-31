import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sqliteWorkerIdentity from "../infra/sqlite-worker-identity.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import type { ControlUiSessionPrTarget } from "./control-ui-session-pr-read.js";
import {
  withControlUiSessionPrSource,
  withControlUiSessionPrSourceBatch,
} from "./control-ui-session-pr-source.js";
import { createTestControlUiSessionPrSubscriptions } from "./control-ui-session-pr-subscriptions.test-support.js";

const tempDirs: string[] = [];

function createTempStoreFile(): { dir: string; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-pr-source-"));
  tempDirs.push(dir);
  const file = path.join(dir, "openclaw-agent.sqlite");
  fs.writeFileSync(file, "");
  return { dir, file };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("control-ui-session-pr-source", () => {
  it("shares one physical identity check within a subscription batch and rechecks on the next batch", async () => {
    const { file } = createTempStoreFile();
    const readSource = { agentId: "main", path: fs.realpathSync(file) };
    const identitySpy = vi.spyOn(sqliteWorkerIdentity, "readDatabasePathIdentitySync");
    const scheduler = createTestGatewayScheduler();
    const keys = Array.from({ length: 20 }, (_, index) => `agent:main:sub-${index}`);
    const subscriptions = createTestControlUiSessionPrSubscriptions({
      scheduler,
      broadcastToConnIds: vi.fn(),
      prepareRead: async (_connId, session) => {
        const target: ControlUiSessionPrTarget = {
          params: { sessionKey: session.sessionKey, agentId: "main" },
          identity: session.sessionKey,
          readSource,
          source: null,
        };
        return async () => target;
      },
      load: async () => ({ pullRequests: [], rateLimited: false }),
    });
    try {
      await subscriptions.replace("conn-1", keys);
      expect(identitySpy).toHaveBeenCalledTimes(1);
      await subscriptions.pollNow();
      expect(identitySpy).toHaveBeenCalledTimes(2);
    } finally {
      await subscriptions.stop();
      await scheduler.stop();
    }
  });

  it("retires each overlapping caller guard on exit and detects out-of-band file replacement on independent reads", async () => {
    const { dir, file } = createTempStoreFile();
    const alias = path.join(dir, "alias.sqlite");
    fs.symlinkSync(file, alias);
    const canonical = fs.realpathSync(file);

    await withControlUiSessionPrSourceBatch(async () => {
      await withControlUiSessionPrSource(
        { agentId: "main", path: alias },
        async (outerAssert, id1) => {
          const innerAssert = await withControlUiSessionPrSource(
            { agentId: "main", path: alias },
            async (guard, id2) => {
              expect(id2).toBe(id1);
              guard();
              return guard;
            },
          );
          expect(innerAssert).toThrow("Session PR source changed or closed");
          outerAssert();

          const replacement = path.join(dir, "replacement.sqlite");
          fs.writeFileSync(replacement, "new");
          fs.renameSync(replacement, canonical);
          const independentId = await withControlUiSessionPrSourceBatch(() =>
            withControlUiSessionPrSource(
              { agentId: "main", path: alias },
              async (_guard, id) => id,
            ),
          );
          expect(independentId).not.toBe(id1);

          await closeOpenClawAgentDatabaseByPathAsync(canonical);
          expect(outerAssert).toThrow("Session PR source changed or closed");
        },
      );
    });
  });
});
