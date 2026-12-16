import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendSessionTranscriptMessage } from "../../agents/sessions/session-manager-message-runtime.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { captureSessionStoreReadCandidate } from "../../config/sessions/session-store-read-candidates.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "../../state/continuation-effect-ledger.js";
import {
  ContinuationEffectBlockedError,
  runWithContinuationTurnContext,
} from "../../state/continuation-turn-context.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db-cache.js";
import { createChannelHandler } from "./deliver-channel.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import { enqueueDelivery } from "./delivery-queue-storage.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedAdoption(
  db: DatabaseSync,
  entryId: string,
  rootEntryId: string,
  turnRunId: string,
  now: number,
): void {
  db.prepare(
    `INSERT INTO agent_delivery_adoptions(
      entry_id, root_entry_id, source_record_id, origin_summary_json,
      adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
      execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
      agent_id, session_key, owner_lineage_id, recovery_principal_id,
      authority_epoch, adopted_session_id, adopted_lifecycle_revision,
      adopted_recipient_epoch, dispatch_target_session_id,
      dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
      transcript_event_seq, dispatch_state, adopted_at, updated_at
    ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
  ).run(entryId, rootEntryId, `src-${entryId}`, turnRunId, turnRunId, now, now);
}

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Tier 2 real routes: deliver-channel.ts & session-manager-append.ts", () => {
  it("W1_deliver_channel_blocks_before_adapter_sendText", async () => {
    const stateDir = makeTempDir("oc-route-deliver-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();

    seedAdoption(db, "entry-old", "root-deliv", "T0", now);
    claimContinuationEffectOperation(db, {
      opId: "op-old-egress",
      turnRunId: "T0",
      entryIds: ["entry-old"],
      rootEntryIds: ["root-deliv"],
      effectKind: "channel_egress",
      conflictScopeKey: "channel:testchan:dest-1",
      payloadDigestSha256: computeEffectPayloadDigest({ text: "old post" }),
      payloadJson: '{"text":"old post"}',
      now,
    });
    seedAdoption(db, "entry-new", "root-deliv", "T1", now + 10);

    const sendTextSpy = vi.fn(async () => ({ channel: "testchan", messageId: "msg-1" }));
    const fakeRegistry = {
      channels: [
        {
          pluginId: "testchan",
          plugin: {
            id: "testchan",
            outbound: {
              deliveryMode: "direct",
              sendText: sendTextSpy,
            },
          },
        },
      ],
    } as unknown as PluginRegistry;

    const handler = await withPluginRuntimeRegistryScope(fakeRegistry, () =>
      createChannelHandler({
        cfg: {} as never,
        channel: "testchan",
        to: "dest-1",
        deps: {} as never,
      }),
    );

    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T1",
          entryIds: ["entry-new"],
          rootEntryIds: ["root-deliv"],
        },
        () => handler.sendText("reworded replacement post"),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);

    expect(sendTextSpy).toHaveBeenCalledTimes(0);
  });

  it("W9_session_manager_append_blocks_fenced_turn", async () => {
    const stateDir = makeTempDir("oc-route-transcript-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();

    seedAdoption(db, "entry-fenced", "root-fenced", "T_FENCED", now);
    db.prepare(
      `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
       VALUES ('T_FENCED', 'main', 'agent:main:main', 'restart_no_resume', ?)`,
    ).run(now);

    const sm = SessionManager.inMemory();
    const beforeCount = sm.getEntries().length;

    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T_FENCED",
          entryIds: ["entry-fenced"],
          rootEntryIds: ["root-fenced"],
        },
        () =>
          sm.appendMessageWithTranscriptAnchorAsync({
            role: "assistant",
            content: [{ type: "text", text: "late fenced append" }],
            timestamp: now,
          } as never),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);

    expect(sm.getEntries().length).toBe(beforeCount);

    // Sync path (`appendMessage` -> `appendMessageWithTranscriptAnchorSync` -> `appendEntry` -> `assertTranscriptWriteActive`)
    // MUST ALSO refuse with 0 entries appended!
    expect(() =>
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T_FENCED",
          entryIds: ["entry-fenced"],
          rootEntryIds: ["root-fenced"],
        },
        () =>
          sm.appendMessage({
            role: "assistant",
            content: [{ type: "text", text: "late fenced sync append" }],
            timestamp: now + 1,
          } as never),
      ),
    ).toThrow(ContinuationEffectBlockedError);

    expect(sm.getEntries().length).toBe(beforeCount);
  });

  it("T2c_delivery_queue_recovery_refuses_per_mutation_in_fanout", async () => {
    const stateDir = makeTempDir("oc-route-qrec-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-qrec", "root-qrec", "T_QREC", now);

    await enqueueDelivery(
      {
        channel: "testchan",
        to: "dest-qrec",
        payloads: [{ text: "part 1" }, { text: "part 2" }],
      },
      stateDir,
    );

    const platformSendSpy = vi.fn(async () => undefined);
    let secondPartError: unknown;

    await runWithContinuationTurnContext(
      {
        db,
        turnRunId: "T_QREC",
        entryIds: ["entry-qrec"],
        rootEntryIds: ["root-qrec"],
      },
      () =>
        recoverPendingDeliveries({
          cfg: {} as never,
          stateDir,
          deliver: (async (deliverParams: { onPlatformSendDispatch?: () => Promise<void> }) => {
            // Mutation 1: admitted -> platformSendSpy called once
            await deliverParams.onPlatformSendDispatch?.();
            await platformSendSpy();
            // Fence the turn BEFORE mutation 2 of the SAME fanout!
            db.prepare(
              `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
                 VALUES ('T_QREC', 'main', 'agent:main:main', 'mid_fanout_fence', ?)`,
            ).run(now + 5);
            // Mutation 2: MUST refuse per mutation (never admitted by part 1's fanout flag)!
            try {
              await deliverParams.onPlatformSendDispatch?.();
              await platformSendSpy();
            } catch (err) {
              secondPartError = err;
              throw err;
            }
            return [];
          }) as never,
          log: {
            info: () => {},
            warn: () => {},
            error: () => {},
          },
        }),
    );

    expect(secondPartError).toBeInstanceOf(ContinuationEffectBlockedError);
    // First mutation ran (1), second mutation refused before platformSendSpy (total = 1, never 2!)
    expect(platformSendSpy).toHaveBeenCalledTimes(1);
  });

  it("T2f_T2g_actor_and_unbound_sdk_transcript_writers_refuse_on_fenced_turn", async () => {
    const stateDir = makeTempDir("oc-route-actor-sdk-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const agentHandle = openOpenClawAgentDatabase({ env, agentId: "main" });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();

    db.prepare(
      `INSERT OR REPLACE INTO session_nodes(
        session_key, current_session_id, entry_json, updated_at, owner_lineage_id
      ) VALUES ('agent:main:actor-test', 'sess-actor-1', '{"lifecycleRevision":"rev-1"}', ?, 'lin-actor')`,
    ).run(now);
    db.prepare(
      `INSERT OR IGNORE INTO session_windows(session_id, session_key, started_at, updated_at)
       VALUES ('sess-actor-1', 'agent:main:actor-test', ?, ?)`,
    ).run(now, now);

    seedAdoption(db, "entry-actor", "root-actor", "T_ACTOR_FENCED", now);
    db.prepare(
      `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
       VALUES ('T_ACTOR_FENCED', 'main', 'agent:main:actor-test', 'restart_no_resume', ?)`,
    ).run(now);

    const beforeRows = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM transcript_events WHERE session_id = 'sess-actor-1'`)
        .get() as { c: number }
    ).c;

    // T2-g: unbound-SDK worker writer refuses on fenced turn (0 rows written!)
    const candidate = captureSessionStoreReadCandidate(agentHandle.path);
    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T_ACTOR_FENCED",
          entryIds: ["entry-actor"],
          rootEntryIds: ["root-actor"],
        },
        () =>
          appendSessionTranscriptMessage({
            target: {
              agentId: "main",
              sessionKey: "agent:main:actor-test",
              sessionId: "sess-actor-1",
              env,
            },
            message: {
              role: "assistant",
              content: [{ type: "text", text: "fenced unbound sdk write" }],
              timestamp: now,
            } as never,
            candidate,
            assertCurrent: () => {},
          }),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);

    const afterUnboundRows = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM transcript_events WHERE session_id = 'sess-actor-1'`)
        .get() as { c: number }
    ).c;
    expect(afterUnboundRows).toBe(beforeRows);

    // T2-f: owned actor writer (`appendSessionManagerActor`) refuses on fenced turn (0 rows written!)
    const actorTarget = {
      agentId: "main",
      sessionKey: "agent:main:actor-test",
      sessionId: "sess-actor-1",
      storePath: agentHandle.path,
      env,
    };
    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T_ACTOR_FENCED",
          entryIds: ["entry-actor"],
          rootEntryIds: ["root-actor"],
        },
        () =>
          withOwnedSessionTranscriptWrites(
            {
              sessionTarget: actorTarget,
              sessionActor: {
                actor: { assertCurrent: () => {} } as never,
                database: { path: agentHandle.path, agentId: "main", env } as never,
              } as never,
            },
            () =>
              appendSessionTranscriptMessage({
                target: actorTarget,
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "fenced actor write" }],
                  timestamp: now + 1,
                } as never,
                assertCurrent: () => {},
              }),
          ),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);

    const afterActorRows = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM transcript_events WHERE session_id = 'sess-actor-1'`)
        .get() as { c: number }
    ).c;
    expect(afterActorRows).toBe(beforeRows);
  });

  it("W8_deliver_channel_egress_failure_sets_barrier_and_blocks_reemission", async () => {
    const stateDir = makeTempDir("oc-route-egress-w8-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-ew8", "root-ew8", "T_EW8", now);

    const sendTextSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("socket timeout after write"))
      .mockResolvedValueOnce({ channel: "testchan", messageId: "msg-dup" });

    const fakeRegistry = {
      channels: [
        {
          pluginId: "testchan",
          plugin: {
            id: "testchan",
            outbound: {
              deliveryMode: "direct",
              sendText: sendTextSpy,
            },
          },
        },
      ],
    } as unknown as PluginRegistry;

    const handler = await withPluginRuntimeRegistryScope(fakeRegistry, () =>
      createChannelHandler({
        cfg: {} as never,
        channel: "testchan",
        to: "dest-ew8",
        deps: {} as never,
      }),
    );

    // First egress fails/times out -> sets mid-turn barrier (has_ended_unknown = 1)!
    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T_EW8", entryIds: ["entry-ew8"], rootEntryIds: ["root-ew8"] },
        () => handler.sendText("first post"),
      ),
    ).rejects.toThrow(/socket timeout/);
    expect(sendTextSpy).toHaveBeenCalledTimes(1);

    // Re-emitted second egress in the same turn -> REFUSED BEFORE sendTextSpy (call count stays 1)!
    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T_EW8", entryIds: ["entry-ew8"], rootEntryIds: ["root-ew8"] },
        () => handler.sendText("re-emitted post"),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(sendTextSpy).toHaveBeenCalledTimes(1);
  });
});
