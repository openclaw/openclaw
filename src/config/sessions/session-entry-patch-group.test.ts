import "./session-entry-patch-delivery.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { readDatabasePathIdentitySync } from "../../infra/sqlite-worker-identity.js";
import {
  enableTurnObjectCensus,
  readTurnObjectCensus,
  runWithTurnObjectCensus,
} from "../../infra/turn-object-census.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db.js";
import { SQLITE_SESSION_WRITER_QUEUES } from "../../state/openclaw-agent-write-admission-state.js";
import {
  runOpenClawAgentGroupedWrite,
  runOpenClawAgentWriteAdmission,
} from "../../state/openclaw-agent-write-admission.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  applySessionEntryOperation,
  applySessionEntryTargetOperation,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "./session-accessor.sqlite-entry.js";
import { commitSessionEntryPatchInGroup } from "./session-entry-patch-group.js";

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

async function holdWriter(storePath: string) {
  const entered = createDeferred();
  const gate = createDeferred();
  const hold = runOpenClawAgentWriteAdmission({ agentId: "main", path: storePath }, async () => {
    entered.resolve();
    await gate.promise;
  });
  await entered.promise;
  return { gate, hold };
}

it("groups independent queued entry patches into one SQLite transaction and splits same-session writes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keys = ["agent:main:group-a", "agent:main:group-b", "agent:main:group-c"];
    await seedWarmSessions(storePath, state.env, keys);
    const delivery = getSessionEntryPatchDelivery();

    const { gate, hold } = await holdWriter(storePath);
    try {
      const patches = [
        applySessionEntryOperation(
          { agentId: "main", sessionKey: keys[0]!, storePath, env: state.env },
          { kind: "fields", patch: { totalTokens: 101 } },
          { preserveActivity: true, skipMaintenance: true },
        ),
        applySessionEntryOperation(
          { agentId: "main", sessionKey: keys[1]!, storePath, env: state.env },
          { kind: "fields", patch: { totalTokens: 202 } },
          { preserveActivity: true, skipMaintenance: true },
        ),
        applySessionEntryOperation(
          { agentId: "main", sessionKey: keys[2]!, storePath, env: state.env },
          { kind: "fields", patch: { totalTokens: 303 } },
          { preserveActivity: true, skipMaintenance: true },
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

it("falls back individually when one grouped patch refuses in the worker and keeps distinct group kinds isolated", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keys = ["agent:main:fb-a", "agent:main:fb-b", "agent:main:fb-c"];
    await seedWarmSessions(storePath, state.env, keys);
    const delivery = getSessionEntryPatchDelivery();

    const { gate, hold } = await holdWriter(storePath);
    let turnFollowingCount = -1;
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
          workerGuard: {
            conversation: {
              conversationRef: "missing-conversation",
              expectedRouteFingerprint: "stale-route",
            },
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
      expect(resB.status === "rejected" ? String(resB.reason) : "").toContain(
        "missing-conversation",
      );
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

it("keeps host commit guards, observers, and abortable patches on the individual path in FIFO order", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keys = [
      "agent:main:iso-a",
      "agent:main:iso-b",
      "agent:main:iso-guard",
      "agent:main:iso-before-live",
      "agent:main:iso-live",
      "agent:main:iso-after-live",
      "agent:main:iso-abort",
    ];
    await seedWarmSessions(storePath, state.env, keys);
    const delivery = getSessionEntryPatchDelivery();

    const { gate, hold } = await holdWriter(storePath);
    const controller = new AbortController();
    const liveController = new AbortController();
    const events: string[] = [];
    let guardCalls = 0;
    try {
      const a = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[0]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 601 } },
        {
          preserveActivity: true,
          skipMaintenance: true,
          onCommitted: () => {
            events.push("a:onCommitted");
          },
        },
      );
      const b = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[1]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 602 } },
        {
          preserveActivity: true,
          skipMaintenance: true,
          onCommittedSource: () => {
            events.push("b:onCommittedSource");
          },
        },
      );
      const oneShotGuard = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[2]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 603 } },
        {
          preserveActivity: true,
          skipMaintenance: true,
          assertCommitAllowed() {
            guardCalls++;
            if (guardCalls > 1) {
              throw new Error("guard-called-twice");
            }
          },
        },
      );
      const beforeLive = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[3]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 604 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const liveSignal = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[4]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 605 } },
        { preserveActivity: true, skipMaintenance: true, signal: liveController.signal },
      );
      const afterLive = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[5]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 606 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const abortable = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[6]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 607 } },
        { preserveActivity: true, skipMaintenance: true, signal: controller.signal },
      );
      await waitForQueued(7);
      controller.abort(new Error("caller-aborted"));
      gate.resolve();
      await hold;
      const [resA, resB, resGuard, resBeforeLive, resLive, resAfterLive, resAbort] =
        await Promise.allSettled([
          a,
          b,
          oneShotGuard,
          beforeLive,
          liveSignal,
          afterLive,
          abortable,
        ]);
      expect(resA.status).toBe("fulfilled");
      expect(resB.status).toBe("fulfilled");
      expect(resGuard.status).toBe("fulfilled");
      expect(guardCalls).toBe(1);
      expect(resBeforeLive.status).toBe("fulfilled");
      expect(resLive.status).toBe("fulfilled");
      expect(resAfterLive.status).toBe("fulfilled");
      expect(resAbort.status).toBe("rejected");
      expect(events).toEqual(["a:onCommitted", "b:onCommittedSource"]);
      expect(delivery.commands).toEqual([
        "session.entry.patch.commit",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
      ]);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[2]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(603);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[4]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(605);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[6]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(10);
    } finally {
      gate.resolve();
    }
  });
});

it("rejects mismatched birthtime or shared-state followers, groups writes after a resident no-op, and records turn-object census entries", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keys = [
      "agent:main:sec-a",
      "agent:main:sec-b",
      "agent:main:shared-a",
      "agent:main:shared-b",
      "agent:main:noop-a",
      "agent:main:noop-b",
      "agent:main:noop-c",
      "agent:main:noop-d",
      "agent:main:census-a",
      "agent:main:census-b",
    ];
    await seedWarmSessions(storePath, state.env, keys);
    const delivery = getSessionEntryPatchDelivery();
    const realIdentity = readDatabasePathIdentitySync(storePath);
    const physicalIdentity = realIdentity.key.slice("file:".length);

    const staleHold = await holdWriter(storePath);
    try {
      const leader = applySessionEntryTargetOperation(
        {
          agentId: "main",
          env: state.env,
          storePath,
          readSource: {
            agentId: "main",
            path: storePath,
            databaseIdentity: physicalIdentity,
            databaseBirthtime: realIdentity.birthtime,
          },
          target: { canonicalKey: keys[0]!, storeKeys: [keys[0]!] },
        },
        { kind: "fields", patch: { totalTokens: 701 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const staleFollower = applySessionEntryTargetOperation(
        {
          agentId: "main",
          env: state.env,
          storePath,
          readSource: {
            agentId: "main",
            path: storePath,
            databaseIdentity: physicalIdentity,
            databaseBirthtime: "999999999",
          },
          target: { canonicalKey: keys[1]!, storeKeys: [keys[1]!] },
        },
        { kind: "fields", patch: { totalTokens: 702 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      await waitForQueued(2);
      staleHold.gate.resolve();
      await staleHold.hold;
      const [leaderRes, staleRes] = await Promise.allSettled([leader, staleFollower]);
      expect(leaderRes.status).toBe("fulfilled");
      expect(staleRes.status).toBe("rejected");
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[0]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(701);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[1]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(10);
      expect(delivery.commands).toEqual(["session.entry.patch.commit"]);
    } finally {
      staleHold.gate.resolve();
    }

    const otherStateDir = path.join(state.stateDir, "other-shared-state");
    fs.mkdirSync(otherStateDir, { recursive: true });
    const otherEnv = { ...state.env, OPENCLAW_STATE_DIR: otherStateDir };
    delivery.commands = [];
    const sharedHold = await holdWriter(storePath);
    try {
      const leader = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[2]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 705 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const foreignFollower = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[3]!, storePath, env: otherEnv },
        { kind: "fields", patch: { totalTokens: 706 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      await waitForQueued(2);
      sharedHold.gate.resolve();
      await sharedHold.hold;
      const [leaderRes, foreignRes] = await Promise.allSettled([leader, foreignFollower]);
      expect(leaderRes.status).toBe("fulfilled");
      expect(foreignRes.status).toBe("rejected");
      expect(foreignRes.status === "rejected" ? String(foreignRes.reason) : "").toContain(
        "shared-state database",
      );
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[2]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(705);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keys[3]!, storePath, env: state.env })
          ?.totalTokens,
      ).toBe(10);
      expect(delivery.commands).toEqual(["session.entry.patch.commit"]);
    } finally {
      sharedHold.gate.resolve();
    }

    await applySessionEntryOperation(
      { agentId: "main", sessionKey: keys[5]!, storePath, env: state.env },
      { kind: "fields", patch: { totalTokens: 710 } },
      { preserveActivity: true, skipMaintenance: true },
    );
    delivery.commands = [];
    const noopHold = await holdWriter(storePath);
    try {
      const leaderWrite = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[4]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 720 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const residentNoop = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[5]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 710 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const suffixA = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[6]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 730 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const suffixB = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[7]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 740 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      await waitForQueued(4);
      noopHold.gate.resolve();
      await noopHold.hold;
      const [leaderEntry, noopEntry, suffixAEntry, suffixBEntry] = await Promise.all([
        leaderWrite,
        residentNoop,
        suffixA,
        suffixB,
      ]);
      expect(leaderEntry?.totalTokens).toBe(720);
      expect(noopEntry?.totalTokens).toBe(710);
      expect(suffixAEntry?.totalTokens).toBe(730);
      expect(suffixBEntry?.totalTokens).toBe(740);
      expect(delivery.commands).toEqual([
        "session.entry.patch.commit",
        "session.entry.patch.commitGroup",
      ]);
    } finally {
      noopHold.gate.resolve();
    }

    delivery.commands = [];
    const runAlone = vi.fn(async () => ({ entry: null }));
    const leaderNoopHold = await holdWriter(storePath);
    try {
      const leaderNoop = commitSessionEntryPatchInGroup({
        scope: { agentId: "main", env: state.env, path: storePath },
        database: { agentId: "main", env: state.env, path: storePath },
        expectedCreationIdentity: readDatabasePathIdentitySync(storePath),
        agentId: "main",
        operationLabel: "session-entry.patch",
        reentrant: true,
        reduction: {
          operation: { kind: "fields", patch: { totalTokens: 710 } },
          selection: { kind: "entry", sessionKey: keys[5]!, exact: true },
          sessionKey: keys[5]!,
          operationLabel: "session-entry.patch",
          preserveActivity: true,
        },
        assertCurrent: () => {},
        runAlone,
      });
      const nextA = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[6]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 731 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const nextB = applySessionEntryOperation(
        { agentId: "main", sessionKey: keys[7]!, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 741 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      await waitForQueued(3);
      leaderNoopHold.gate.resolve();
      await leaderNoopHold.hold;
      const [leaderNoopOutcome, nextAEntry, nextBEntry] = await Promise.all([
        leaderNoop,
        nextA,
        nextB,
      ]);
      expect(leaderNoopOutcome.entry?.totalTokens).toBe(710);
      expect(nextAEntry?.totalTokens).toBe(731);
      expect(nextBEntry?.totalTokens).toBe(741);
      expect(runAlone).not.toHaveBeenCalled();
      expect(delivery.commands).toEqual(["session.entry.patch.commitGroup"]);
    } finally {
      leaderNoopHold.gate.resolve();
    }

    enableTurnObjectCensus();
    const countPatchEntries = () =>
      readTurnObjectCensus()
        .filter((row) => row.kind === "session_patch_entry")
        .reduce((sum, row) => sum + row.created, 0);
    const beforeCreated = countPatchEntries();
    delivery.commands = [];
    const censusHold = await holdWriter(storePath);
    try {
      const censusA = runWithTurnObjectCensus(
        "embedded",
        "chat",
        {},
        () =>
          applySessionEntryOperation(
            { agentId: "main", sessionKey: keys[8]!, storePath, env: state.env },
            { kind: "fields", patch: { totalTokens: 801 } },
            { preserveActivity: true, skipMaintenance: true },
          ),
        () => "ok",
      );
      const censusB = runWithTurnObjectCensus(
        "embedded",
        "chat",
        {},
        () =>
          applySessionEntryOperation(
            { agentId: "main", sessionKey: keys[9]!, storePath, env: state.env },
            { kind: "fields", patch: { totalTokens: 802 } },
            { preserveActivity: true, skipMaintenance: true },
          ),
        () => "ok",
      );
      await waitForQueued(2);
      censusHold.gate.resolve();
      await censusHold.hold;
      await Promise.all([censusA, censusB]);
      expect(delivery.commands).toEqual(["session.entry.patch.commitGroup"]);
      expect(countPatchEntries() - beforeCreated).toBe(2);
    } finally {
      censusHold.gate.resolve();
    }
  });
});

it("falls back individually when queued patches for different keys share a session window", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    const keyA = "agent:main:shared-win-a";
    const keyB = "agent:main:shared-win-b";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: keyA, storePath, env: state.env },
      { sessionId: "shared-window-sid", updatedAt: 1, model: "model-0", totalTokens: 10 },
    );
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: keyB, storePath, env: state.env },
      { sessionId: "shared-window-sid", updatedAt: 1, model: "model-0", totalTokens: 10 },
    );
    await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
    await applySessionEntryOperation(
      { agentId: "main", sessionKey: keyA, storePath, env: state.env },
      { kind: "fields", patch: { totalTokens: 11 } },
      { preserveActivity: true, skipMaintenance: true, result: "none" },
    );
    const delivery = getSessionEntryPatchDelivery();
    delivery.commands = [];

    const readWindowModel = () => {
      using reader = new DatabaseSync(storePath, { readOnly: true });
      const row = reader
        .prepare("SELECT model FROM session_windows WHERE session_id = ?")
        .get("shared-window-sid");
      return typeof row === "object" && row && "model" in row ? row.model : undefined;
    };
    const { gate, hold } = await holdWriter(storePath);
    try {
      const patchA = applySessionEntryOperation(
        { agentId: "main", sessionKey: keyA, storePath, env: state.env },
        { kind: "fields", patch: { model: "model-a" } },
        { preserveActivity: true, skipMaintenance: true },
      );
      const patchB = applySessionEntryOperation(
        { agentId: "main", sessionKey: keyB, storePath, env: state.env },
        { kind: "fields", patch: { model: "model-b" } },
        { preserveActivity: true, skipMaintenance: true },
      );
      await waitForQueued(2);
      gate.resolve();
      await hold;
      await Promise.all([patchA, patchB]);
      expect(readWindowModel()).toBe("model-b");
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keyA, storePath, env: state.env })?.model,
      ).toBe("model-a");
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keyB, storePath, env: state.env })?.model,
      ).toBe("model-b");

      await applySessionEntryOperation(
        { agentId: "main", sessionKey: keyA, storePath, env: state.env },
        { kind: "fields", patch: { totalTokens: 99 } },
        { preserveActivity: true, skipMaintenance: true },
      );
      expect(readWindowModel()).toBe("model-a");
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: keyA, storePath, env: state.env }),
      ).toMatchObject({ model: "model-a", totalTokens: 99 });
      expect(delivery.commands).toEqual([
        "session.entry.patch.commitGroup",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
        "session.entry.patch.commit",
      ]);
    } finally {
      gate.resolve();
    }
  });
});
