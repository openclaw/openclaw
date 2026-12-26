import path from "node:path";
import { expect, it } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  resolveWorkerSessionToolTarget,
  type WorkerSessionToolSource,
} from "./worker-session-tool-topology.js";

it("lets a worker reach the session that created its own, but not a replacement", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    const storePath = path.join(state.stateDir, "agents", "main", "sessions", "sessions.json");
    const write = async (name: string, sessionId: string, extra: Partial<SessionEntry> = {}) => {
      const sessionKey = `agent:main:dashboard:${name}`;
      const entry = { sessionId, updatedAt: 1, ...extra };
      await upsertSessionEntryCore({ agentId: "main", sessionKey, storePath }, entry);
      return { agentId: "main", sessionKey, sessionId, entry } as WorkerSessionToolSource;
    };
    const creator = await write("creator", "creator-1");
    const creatorSession = {
      sessionKey: creator.sessionKey,
      sessionId: creator.sessionId,
      requesterSenderIsOwner: true,
      spawnDepth: 1,
    };
    const created = await write("created", "created-1", { $creatorSession: creatorSession });
    const stale = await write("stale", "stale-1", {
      $creatorSession: { ...creatorSession, sessionId: "creator-0" },
    });
    const reach = (source: WorkerSessionToolSource, target: WorkerSessionToolSource) =>
      resolveWorkerSessionToolTarget({ source, requestedSessionKey: target.sessionKey });
    await expect(reach(created, creator)).resolves.toMatchObject({ sessionId: "creator-1" });
    await expect(reach(creator, created)).resolves.toMatchObject({ sessionId: "created-1" });
    await expect(reach(stale, creator)).rejects.toThrow("outside the authorized session tree");
  });
});
