import "./session-entry-patch-delivery.test-support.js";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db.js";
import { SQLITE_SESSION_WRITER_QUEUES } from "../../state/openclaw-agent-write-admission-state.js";
import {
  runOpenClawAgentGroupedWrite,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  applySessionEntryOperation,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.sqlite-entry.js";

const { getSessionEntryPatchDelivery } =
  await import("./session-entry-patch-delivery.test-support.js");

async function seedWarmSessions(storePath: string, env: NodeJS.ProcessEnv, keys: string[]) {
  for (const [index, sessionKey] of keys.entries()) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey, storePath, env },
      { sessionId: `sid-${index}`, updatedAt: 1, totalTokens: 10 },
    );
  }
  await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
  await applySessionEntryOperation(
    { agentId: "main", sessionKey: keys[0]!, storePath, env },
    { kind: "fields", patch: { totalTokens: 11, totalTokensFresh: true } },
    { preserveActivity: true, skipMaintenance: true, result: "none" },
  );
  getSessionEntryPatchDelivery().commands = [];
}

const waitForQueued = (count: number) =>
  vi.waitFor(() =>
    expect(
      [...SQLITE_SESSION_WRITER_QUEUES.values()].reduce((sum, q) => sum + q.pending.length, 0),
    ).toBeGreaterThanOrEqual(count),
  );

it("groups independent queued entry patches into one SQLite transaction and splits same-session writes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keys = ["agent:main:group-a", "agent:main:group-b", "agent:main:group-c"];
    await seedWarmSessions(storePath, state.env, keys);
    const delivery = getSessionEntryPatchDelivery();

    const entered = createDeferred();
    const gate = createDeferred();
    const hold = runOpenClawAgentWriteAdmission({ agentId: "main", path: storePath }, async () => {
      entered.resolve();
      await gate.promise;
    });
    await entered.promise;

    const committedTokens: number[] = [];
    try {
      const patches = [
        applySessionEntryOperation(
          { agentId: "main", sessionKey: keys[0]!, storePath, env: state.env },
          { kind: "fields", patch: { totalTokens: 101 } },
          {
            preserveActivity: true,
            skipMaintenance: true,
            onCommitted: (entry) => committedTokens.push(entry.totalTokens ?? 0),
          },
        ),
        applySessionEntryOperation(
          { agentId: "main", sessionKey: keys[1]!, storePath, env: state.env },
          { kind: "fields", patch: { totalTokens: 202 } },
          {
            preserveActivity: true,
            skipMaintenance: true,
            onCommitted: (entry) => committedTokens.push(entry.totalTokens ?? 0),
          },
        ),
        applySessionEntryOperation(
          { agentId: "main", sessionKey: keys[2]!, storePath, env: state.env },
          { kind: "fields", patch: { totalTokens: 303 } },
          {
            preserveActivity: true,
            skipMaintenance: true,
            onCommitted: (entry) => committedTokens.push(entry.totalTokens ?? 0),
          },
        ),
        applySessionEntryOperation(
          { agentId: "main", sessionKey: keys[0]!, storePath, env: state.env },
          { kind: "fields", patch: { totalTokens: 404 } },
          { preserveActivity: true, skipMaintenance: true },
        ),
      ];
      await waitForQueued(4);
      gate.resolve();
      await hold;
      const results = await Promise.all(patches);
      expect(results.map((entry) => entry?.totalTokens)).toEqual([101, 202, 303, 404]);
      expect(committedTokens).toEqual([101, 202, 303]);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[0]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(404);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[1]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(202);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[2]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(303);
      expect(delivery.commands).toEqual([
        "session.entry.patch.commitGroup",
        "session.entry.patch.commit",
      ]);
    } finally {
      gate.resolve();
    }
  });
});

it("falls back individually when one grouped patch refuses commit and keeps distinct group kinds isolated", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keys = ["agent:main:fb-a", "agent:main:fb-b", "agent:main:fb-c"];
    await seedWarmSessions(storePath, state.env, keys);
    const delivery = getSessionEntryPatchDelivery();

    const entered = createDeferred();
    const gate = createDeferred();
    const hold = runOpenClawAgentWriteAdmission({ agentId: "main", path: storePath }, async () => {
      entered.resolve();
      await gate.promise;
    });
    await entered.promise;

    let turnFollowingCount = -1;
    let refusals = 0;
    try {
      const a = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[0]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 501 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const b = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[1]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 502 } },
        {
          preserveActivity: true,
          skipMaintenance: true,
          assertCommitAllowed() {
            refusals++;
            if (refusals >= 2) {
              throw new Error("refused-b");
            }
          },
        },
      );
      const turnBarrier = runOpenClawAgentGroupedWrite(
        { agentId: "main", path: storePath },
        { kind: "turn" },
        async (following) => {
          turnFollowingCount = [...following].length;
        },
      );
      const c = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[2]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 503 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      await waitForQueued(4);
      gate.resolve();
      await hold;
      const [resA, resB, resTurn, resC] = await Promise.allSettled([a, b, turnBarrier, c]);
      expect(resA.status).toBe("fulfilled");
      expect(resB.status).toBe("rejected");
      expect(resB.status === "rejected" ? String(resB.reason) : "").toContain("refused-b");
      expect(resTurn.status).toBe("fulfilled");
      expect(turnFollowingCount).toBe(0);
      expect(resC.status).toBe("fulfilled");
      expect(delivery.commands).toEqual([
        "session.entry.patch.commitGroup",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
      ]);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[0]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(501);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[1]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(10);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[2]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(503);
    } finally {
      gate.resolve();
    }
  });
});

it("keeps abortable patches out of groups, skips source receipts for unchanged rows, and isolates source observer errors", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keys = [
      "agent:main:iso-a",
      "agent:main:iso-b",
      "agent:main:iso-c",
      "agent:main:iso-abort",
    ];
    await seedWarmSessions(storePath, state.env, keys);
    const delivery = getSessionEntryPatchDelivery();

    const entered = createDeferred();
    const gate = createDeferred();
    const hold = runOpenClawAgentWriteAdmission({ agentId: "main", path: storePath }, async () => {
      entered.resolve();
      await gate.promise;
    });
    await entered.promise;

    const controller = new AbortController();
    const liveController = new AbortController();
    const sourceCalls: string[] = [];
    const commitCalls: string[] = [];
    try {
      const a = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[0]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 601 } },
        {
          preserveActivity: true,
          skipMaintenance: true,
          onCommittedSource: () => {
            sourceCalls.push("a");
            throw new Error("source-observer-a");
          },
          onCommitted: () => {
            commitCalls.push("a");
          },
        },
      );
      const b = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[1]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 10 } },
        {
          preserveActivity: true,
          skipMaintenance: true,
          onCommittedSource: () => {
            sourceCalls.push("b");
          },
        },
      );
      const c = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[2]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 603 } },
        {
          preserveActivity: true,
          skipMaintenance: true,
          onCommittedSource: () => {
            sourceCalls.push("c");
          },
        },
      );
      const liveSignal = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[3]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 605 } },
        { preserveActivity: true, skipMaintenance: true, signal: liveController.signal },
      );
      const abortable = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[2]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 604 } },
        { preserveActivity: true, skipMaintenance: true, signal: controller.signal },
      );
      await waitForQueued(5);
      controller.abort(new Error("caller-aborted"));
      gate.resolve();
      await hold;
      const [resA, resB, resC, resLive, resAbort] = await Promise.allSettled([
        a,
        b,
        c,
        liveSignal,
        abortable,
      ]);
      expect(resA.status).toBe("rejected");
      expect(resA.status === "rejected" ? String(resA.reason) : "").toContain("source-observer-a");
      expect(commitCalls).toEqual(["a"]);
      expect(resB.status).toBe("fulfilled");
      expect(resC.status).toBe("fulfilled");
      expect(resLive.status).toBe("fulfilled");
      expect(resAbort.status).toBe("rejected");
      expect(sourceCalls).toEqual(["a", "c"]);
      expect(delivery.commands).toEqual([
        "session.entry.patch.commitGroup",
        "session.entry.patch.commit",
      ]);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[3]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(605);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[2]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(603);
    } finally {
      gate.resolve();
    }
  });
});
