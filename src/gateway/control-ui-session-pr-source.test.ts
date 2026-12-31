import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sqliteWorkerIdentity from "../infra/sqlite-worker-identity.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import type { ControlUiSessionPrTarget } from "./control-ui-session-pr-read.js";
import { withControlUiSessionPrSource } from "./control-ui-session-pr-source.js";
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
  it("shares one physical identity check across concurrent subscribed sessions and rechecks after release", async () => {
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

  it("revokes every concurrent caller sharing a symlink alias when the canonical path closes", async () => {
    const { dir, file } = createTempStoreFile();
    const alias = path.join(dir, "alias.sqlite");
    fs.symlinkSync(file, alias);
    const canonical = fs.realpathSync(file);

    await withControlUiSessionPrSource({ agentId: "main", path: alias }, async (outerAssert) => {
      await withControlUiSessionPrSource({ agentId: "main", path: alias }, async (innerAssert) => {
        outerAssert();
        innerAssert();
        await closeOpenClawAgentDatabaseByPathAsync(canonical);
        expect(outerAssert).toThrow("Session PR source changed or closed");
        expect(innerAssert).toThrow("Session PR source changed or closed");
      });
    });
  });
});
