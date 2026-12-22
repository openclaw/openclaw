import fs from "node:fs/promises";
import path from "node:path";
import * as fc from "fast-check";
import { afterAll, expect, it } from "vitest";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  appendTranscriptMessage,
  forkSessionFromParentTranscript,
  loadTranscriptEvents,
} from "./session-accessor.js";

const stores = useSessionStoreTempDirs(afterAll, "openclaw-fork-model-");
type Operation = { branch: number; kind: "append" | "turn" | "fork" | "last-completed" };
const operation: fc.Arbitrary<Operation> = fc.record({
  branch: fc.nat({ max: 31 }),
  kind: fc.constantFrom("append", "turn", "fork", "last-completed"),
});
type Entry = {
  type: "message";
  id: string;
  parentId: string | null;
  message: { role: "user" | "assistant"; content: string };
};
type Branch = { sessionId: string; sessionKey: string; events: Entry[] };

async function replay(operations: Operation[]) {
  const dir = path.join(stores.make(), "sessions");
  await fs.mkdir(dir);
  const storePath = path.join(dir, "sessions.json");
  const root: Branch = { sessionId: "root", sessionKey: "agent:main:root", events: [] };
  const branches = [root];
  const scope = ({ sessionId, sessionKey }: Branch) => ({
    sessionId,
    sessionKey,
    storePath,
    agentId: "main",
  });
  let nextId = 0;
  async function append(branch: Branch, role: "user" | "assistant") {
    const id = `event-${++nextId}`;
    const parentId = branch.events.at(-1)?.id ?? null;
    const message = { role, content: `text-${id}` };
    const result = await appendTranscriptMessage(scope(branch), { eventId: id, message, parentId });
    expect(result).toMatchObject({ appended: true, messageId: id });
    branch.events.push({ type: "message", id, parentId, message });
  }
  await append(root, "user");
  await append(root, "assistant");
  for (const { branch, kind } of operations) {
    const source = branches[branch % branches.length];
    expect.assert(source);
    if (kind === "append" || kind === "turn") {
      await append(source, "user");
      if (kind === "turn") {
        await append(source, "assistant");
      }
    } else {
      const sessionKey = `agent:main:copy-${branches.length}`;
      const fork = await forkSessionFromParentTranscript({
        agentId: "main",
        parentEntry: { sessionId: source.sessionId, updatedAt: Date.now() },
        parentSessionKey: source.sessionKey,
        sessionKey,
        storePath,
        ...(kind === "last-completed" ? { forkFrom: kind } : {}),
      });
      expect.assert(fork.status === "created");
      const end =
        kind === "last-completed"
          ? source.events.findLastIndex((e) => e.message.role === "assistant") + 1
          : source.events.length;
      branches.push({
        sessionKey,
        sessionId: fork.transcript.sessionId,
        events: source.events.slice(0, end),
      });
    }
    for (const current of branches) {
      const actual = await loadTranscriptEvents(scope(current));
      expect(actual, current.sessionKey).toMatchObject([
        { type: "session", id: current.sessionId },
        ...current.events,
      ]);
    }
  }
}

it("keeps every fork equivalent to an independent copy after divergent appends and cuts", async () => {
  await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 4, maxLength: 10 }), replay), {
    seed: 9122026,
    numRuns: 10,
  });
});
