import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it } from "vitest";
import { emitSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { expectCollected } from "../test-utils/retention.js";
import { create, identity } from "./session-row-projection-record.js";
import { createSessionRowProjectionTranscriptUpdates } from "./session-row-projection-transcript.js";

it("releases the turn context while a transcript refresh is still pending", async () => {
  const sessionKey = "agent:main:stream";
  const target = { agentId: "main", sessionId: "stream", sessionKey };
  const row = create({
    agentId: target.agentId,
    key: sessionKey,
    storeTarget: { agentId: target.agentId, storePath: "/synthetic/sessions.json" },
  });
  const id = identity(row);
  const refreshed: string[] = [];
  const updates = createSessionRowProjectionTranscriptUpdates({
    matching: ({ key }) => (key === sessionKey ? [row] : []),
    read: (key) => (key === id ? row : undefined),
    refresh: (key) => refreshed.push(key),
    mark() {},
    store: () => undefined,
    fence() {},
  });
  const scope = new AsyncLocalStorage<object>();
  const emitInTurn = () => {
    const turn = {};
    scope.run(turn, () => emitSessionTranscriptUpdate({ target }));
    return new WeakRef(turn);
  };
  try {
    const turn = emitInTurn();
    emitSessionTranscriptUpdate({ target });
    expect(refreshed).toEqual([id]);
    await expectCollected(turn);
  } finally {
    updates.dispose();
  }
});
