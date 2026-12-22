import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  recordSessionParticipant,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as sessionReads from "../../config/sessions/session-entry-read-runtime.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  identifiedClient,
  initializeSessionReadContext,
  requestContext,
  sessionReadHandlers,
} from "./sessions-read-cache.test-support.js";
import type { RespondFn } from "./types.js";

it("describes recorded messages for human senders including the owner, not agents or viewers", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureProfileForEmail("owner@example.test").id;
    const other = ensureProfileForEmail("other@example.test").id;
    const viewer = ensureProfileForEmail("reader@example.test").id;
    const key = "agent:main:dashboard:participants";
    const scope = { agentId: "main", sessionKey: key };
    await upsertSessionEntryCore(scope, {
      sessionId: "shared",
      updatedAt: Date.now(),
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: owner },
    });
    const send = (id: string) =>
      recordSessionParticipant(scope, { identity: { type: "profile", id } });
    await send(owner);
    await recordSessionParticipant(scope, { identity: { type: "agent", id: "research" } });
    const context = requestContext(cfg);
    const client = identifiedClient(viewer);
    await initializeSessionReadContext(context);
    const describe = async (webchat = true) => {
      const replies: Parameters<RespondFn>[] = [];
      await sessionReadHandlers["sessions.describe"]!({
        req: { type: "req", id: "details", method: "sessions.describe" },
        params: { key },
        client,
        context,
        isWebchatConnect: () => webchat,
        respond: (...response) => replies.push(response),
      });
      expect(replies[0]?.[1]).toMatchObject({ session: { sessionId: "shared" } });
      return replies[0]![1];
    };
    expect(await describe()).not.toHaveProperty("participantMessageCounts");
    await send(other);
    await send(other);
    expect(await describe()).toHaveProperty("participantMessageCounts", { [owner]: 1, [other]: 2 });
    expect(await describe(false)).not.toHaveProperty("participantMessageCounts");
    const read = sessionReads.readSessionEntriesFromStoreInWorker;
    using worker = vi.spyOn(sessionReads, "readSessionEntriesFromStoreInWorker");
    for (const stale of [{ sessionId: "other" }, { lifecycleRevision: "old" }]) {
      worker.mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        const row = result.entries[0]!;
        return { ...result, entries: [{ ...row, entry: { ...row.entry, ...stale } }] };
      });
      expect(await describe()).not.toHaveProperty("participantMessageCounts");
    }
    await send(owner);
    expect(await describe()).toHaveProperty("participantMessageCounts", { [owner]: 2, [other]: 2 });
  });
});
