import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { appendSessionTranscriptMessage } from "../../agents/sessions/session-manager-message-runtime.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { captureSessionStoreReadCandidate } from "../../config/sessions/session-store-read-candidates.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { ContinuationEffectBlockedError } from "../../state/continuation-effect-blocked-error.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "../../state/continuation-effect-ledger.js";
import { runWithContinuationTurnContext } from "../../state/continuation-turn-context-store.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db-cache.js";
import { createChannelHandler } from "./deliver-channel.js";
import { recoverPendingDeliveries } from "./delivery-queue-recovery.js";
import {
  claimDeliveryPlatformSendAttempt,
  enqueueDelivery,
  loadPendingDelivery,
  markDeliveryPlatformSendAttemptStarted,
  reserveDeliveryAttempt,
} from "./delivery-queue-storage.js";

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
              storePath: agentHandle.path,
              env,
            },
            cwd: stateDir,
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
              withTranscriptWrite: async (fn) => await fn(),
              sessionActor: {
                actor: { assertCurrent: () => {} } as never,
                database: { path: agentHandle.path, agentId: "main", env } as never,
              } as never,
            },
            () =>
              appendSessionTranscriptMessage({
                target: actorTarget,
                cwd: stateDir,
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

  it("C13_item5_queue_recovery_completes_on_success_and_multipart_throw_confirms_part1_barriers_part2", async () => {
    const stateDir = makeTempDir("oc-c13-item5-qrec-multi-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    // 1. Successful single-part recovery -> op ends confirmed_succeeded and turn settles sent_completed!
    seedAdoption(db, "entry-qok", "root-qok", "T_QOK", now);
    await enqueueDelivery(
      {
        channel: "testchan",
        to: "chat-qok",
        payloads: [{ text: "hello ok" }],
      },
      stateDir,
    );
    await runWithContinuationTurnContext(
      { db, turnRunId: "T_QOK", entryIds: ["entry-qok"], rootEntryIds: ["root-qok"] },
      () =>
        recoverPendingDeliveries({
          cfg: {} as never,
          stateDir,
          deliver: (async (deliverParams: {
            onPlatformSendDispatch?: () => Promise<void>;
            onDeliveryResult?: (res: unknown) => Promise<void>;
          }) => {
            await deliverParams.onPlatformSendDispatch?.();
            const res = { channel: "telegram", messageId: "msg-ok-1" };
            await deliverParams.onDeliveryResult?.(res);
            return [res];
          }) as never,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
    );
    const okOps = db
      .prepare(
        `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_QOK'`,
      )
      .all() as Array<{ effect_outcome: string; in_flight_active: number }>;
    expect(okOps).toEqual([{ effect_outcome: "confirmed_succeeded", in_flight_active: 0 }]);

    // 2. Two-part recovery throwing on part 2 -> part 1 confirmed_succeeded (NOT barriered!), part 2 registered_unknown + has_ended_unknown = 1!
    const stateDir2 = makeTempDir("oc-c13-item5-qrec-throw2-");
    const env2 = { ...process.env, OPENCLAW_STATE_DIR: stateDir2 };
    const db2 = openOpenClawAgentDatabase({ env: env2, agentId: "main" }).db as DatabaseSync;
    seedAdoption(db2, "entry-q2", "root-q2", "T_Q2", now);
    await enqueueDelivery(
      {
        channel: "testchan",
        to: "chat-q2",
        payloads: [{ text: "part 1" }, { text: "part 2" }],
      },
      stateDir2,
    );
    await runWithContinuationTurnContext(
      { db: db2, turnRunId: "T_Q2", entryIds: ["entry-q2"], rootEntryIds: ["root-q2"] },
      () =>
        recoverPendingDeliveries({
          cfg: {} as never,
          stateDir: stateDir2,
          deliver: (async (deliverParams: {
            onPlatformSendDispatch?: () => Promise<void>;
            onDeliveryResult?: (res: unknown) => Promise<void>;
          }) => {
            // Part 1 succeeds
            await deliverParams.onPlatformSendDispatch?.();
            await deliverParams.onDeliveryResult?.({ channel: "telegram", messageId: "msg-p1" });
            // Part 2 dispatches and throws mid-flight
            await deliverParams.onPlatformSendDispatch?.();
            throw new Error("part 2 transport timeout");
          }) as never,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
    );
    const ops2 = db2
      .prepare(
        `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_Q2' ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{ effect_outcome: string; in_flight_active: number }>;
    expect(ops2).toEqual([
      { effect_outcome: "confirmed_succeeded", in_flight_active: 0 },
      { effect_outcome: "registered_unknown", in_flight_active: 0 },
    ]);
    const inv2 = db2
      .prepare(
        `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T_Q2'`,
      )
      .get() as { has_ended_unknown: number };
    expect(inv2.has_ended_unknown).toBe(1);

    // 3. Leaf's 2-part normal-return witness: part 1 succeeds, part 2 dispatches then reports a failed outcome
    //    and deliver() returns [part1] normally -> part 1 confirmed_succeeded, part 2 registered_unknown + barrier!
    const stateDir3 = makeTempDir("oc-c13-leaf-qrec-besteffort-");
    const env3 = { ...process.env, OPENCLAW_STATE_DIR: stateDir3 };
    const db3 = openOpenClawAgentDatabase({ env: env3, agentId: "main" }).db as DatabaseSync;
    seedAdoption(db3, "entry-q3", "root-q3", "T_Q3", now);
    await enqueueDelivery(
      {
        channel: "testchan",
        to: "chat-q3",
        payloads: [{ text: "part 1" }, { text: "part 2" }],
      },
      stateDir3,
    );
    await runWithContinuationTurnContext(
      { db: db3, turnRunId: "T_Q3", entryIds: ["entry-q3"], rootEntryIds: ["root-q3"] },
      () =>
        recoverPendingDeliveries({
          cfg: {} as never,
          stateDir: stateDir3,
          deliver: (async (deliverParams: {
            onPlatformSendDispatch?: () => Promise<void>;
            onDeliveryResult?: (res: unknown) => Promise<void>;
            onPayloadDeliveryOutcome?: (outcome: unknown) => void;
          }) => {
            const p1 = { channel: "telegram", messageId: "msg-be-1" };
            await deliverParams.onPlatformSendDispatch?.();
            await deliverParams.onDeliveryResult?.(p1);
            deliverParams.onPayloadDeliveryOutcome?.({
              index: 0,
              status: "sent",
              results: [p1],
            });
            // Part 2 dispatches, fails after dispatch, and deliver() returns [p1] normally (best-effort)!
            await deliverParams.onPlatformSendDispatch?.();
            deliverParams.onPayloadDeliveryOutcome?.({
              index: 1,
              status: "failed",
              stage: "platform_send",
              error: new Error("part 2 best-effort failure"),
            });
            return [p1];
          }) as never,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
    );
    const ops3 = db3
      .prepare(
        `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_Q3' ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{ effect_outcome: string; in_flight_active: number }>;
    expect(ops3).toEqual([
      { effect_outcome: "confirmed_succeeded", in_flight_active: 0 },
      { effect_outcome: "registered_unknown", in_flight_active: 0 },
    ]);
    const inv3 = db3
      .prepare(
        `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T_Q3'`,
      )
      .get() as { has_ended_unknown: number };
    expect(inv3.has_ended_unknown).toBe(1);

    // 4. Dispatched with NO delivery result (deliver() returns []) -> unproven -> registered_unknown + barrier!
    const stateDir4 = makeTempDir("oc-c13-leaf-qrec-noresult-");
    const env4 = { ...process.env, OPENCLAW_STATE_DIR: stateDir4 };
    const db4 = openOpenClawAgentDatabase({ env: env4, agentId: "main" }).db as DatabaseSync;
    seedAdoption(db4, "entry-q4", "root-q4", "T_Q4", now);
    await enqueueDelivery(
      {
        channel: "testchan",
        to: "chat-q4",
        payloads: [{ text: "unproven no-result part" }],
      },
      stateDir4,
    );
    await runWithContinuationTurnContext(
      { db: db4, turnRunId: "T_Q4", entryIds: ["entry-q4"], rootEntryIds: ["root-q4"] },
      () =>
        recoverPendingDeliveries({
          cfg: {} as never,
          stateDir: stateDir4,
          deliver: (async (deliverParams: {
            onPlatformSendStart?: () => Promise<void>;
            onPlatformSendDispatch?: () => Promise<void>;
          }) => {
            await deliverParams.onPlatformSendStart?.();
            await deliverParams.onPlatformSendDispatch?.();
            return [];
          }) as never,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
    );
    const ops4 = db4
      .prepare(
        `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_Q4'`,
      )
      .all() as Array<{ effect_outcome: string; in_flight_active: number }>;
    expect(ops4).toEqual([{ effect_outcome: "registered_unknown", in_flight_active: 0 }]);

    // 5. Definite pre-send failure (PlatformMessageNotDispatchedError) -> confirmed_failed (never confirmed_succeeded)!
    const { PlatformMessageNotDispatchedError } = await import("./deliver-types.js");
    const stateDir5 = makeTempDir("oc-c13-leaf-qrec-presend-");
    const env5 = { ...process.env, OPENCLAW_STATE_DIR: stateDir5 };
    const db5 = openOpenClawAgentDatabase({ env: env5, agentId: "main" }).db as DatabaseSync;
    seedAdoption(db5, "entry-q5", "root-q5", "T_Q5", now);
    await enqueueDelivery(
      {
        channel: "testchan",
        to: "chat-q5",
        payloads: [{ text: "definite pre-send failure" }],
      },
      stateDir5,
    );
    await runWithContinuationTurnContext(
      { db: db5, turnRunId: "T_Q5", entryIds: ["entry-q5"], rootEntryIds: ["root-q5"] },
      () =>
        recoverPendingDeliveries({
          cfg: {} as never,
          stateDir: stateDir5,
          deliver: (async (deliverParams: {
            onPlatformSendDispatch?: () => Promise<void>;
            onPayloadDeliveryOutcome?: (outcome: unknown) => void;
          }) => {
            await deliverParams.onPlatformSendDispatch?.();
            deliverParams.onPayloadDeliveryOutcome?.({
              index: 0,
              status: "failed",
              stage: "platform_send",
              error: new PlatformMessageNotDispatchedError("rejected before send", {
                cause: new Error("invalid target"),
                retryable: false,
              }),
            });
            return [];
          }) as never,
          log: { info: () => {}, warn: () => {}, error: () => {} },
        }),
    );
    const ops5 = db5
      .prepare(
        `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_Q5'`,
      )
      .all() as Array<{ effect_outcome: string; in_flight_active: number }>;
    expect(ops5).toEqual([{ effect_outcome: "confirmed_failed", in_flight_active: 0 }]);
  });

  it("records an open effect as unknown when a retried final reply comes back empty", async () => {
    const stateDir = makeTempDir("oc-qrec-empty-final-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    seedAdoption(db, "entry-final", "root-final", "T_FINAL", Date.now());
    const id = await enqueueDelivery(
      {
        channel: "testchan",
        to: "chat-final",
        payloads: [{ text: "final reply" }],
        retryAmbiguousFinalText: true,
        requiresProducerClaim: true,
      },
      stateDir,
    );
    const claimId = await claimDeliveryPlatformSendAttempt(id, stateDir);
    assert(claimId);
    await reserveDeliveryAttempt(id, 2, stateDir, claimId);
    await markDeliveryPlatformSendAttemptStarted(id, stateDir, undefined, claimId);
    const deliver = vi.fn(
      async (params: { onPlatformSendDispatch?: () => Promise<void> }): Promise<unknown[]> => {
        await params.onPlatformSendDispatch?.();
        return [];
      },
    );
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const recover = () =>
      runWithContinuationTurnContext(
        { db, turnRunId: "T_FINAL", entryIds: ["entry-final"], rootEntryIds: ["root-final"] },
        () =>
          recoverPendingDeliveries({ cfg: {} as never, stateDir, deliver: deliver as never, log }),
      );
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      await expect(recover()).resolves.toMatchObject({ recovered: 0, failed: 1 });
      expect(log.info).toHaveBeenCalledWith(
        `Delivery entry ${id} retrying an unconfirmed final text reply`,
      );
      expect(deliver).toHaveBeenCalledOnce();
      expect(
        db
          .prepare(
            `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_FINAL'`,
          )
          .all(),
      ).toEqual([{ effect_outcome: "registered_unknown", in_flight_active: 0 }]);
      expect(
        db
          .prepare(
            `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T_FINAL'`,
          )
          .get(),
      ).toEqual({ has_ended_unknown: 1 });
      expect(await loadPendingDelivery(id, stateDir)).toBeNull();
      await recover();
      expect(deliver).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { proof: "only the second part", indices: [1], outcome: "registered_unknown" },
    { proof: "both parts", indices: [0, 1], outcome: "confirmed_succeeded" },
  ])(
    "queue recovery settles two dispatched parts as $outcome when the returned results prove $proof",
    async ({ indices, outcome }) => {
      const stateDir = makeTempDir("oc-qrec-returned-");
      const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
      const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
      seedAdoption(db, "entry-ret", "root-ret", "T_RET", Date.now());
      await enqueueDelivery(
        {
          channel: "testchan",
          to: "chat-ret",
          payloads: [{ text: "part 1" }, { text: "part 2" }],
        },
        stateDir,
      );
      await runWithContinuationTurnContext(
        { db, turnRunId: "T_RET", entryIds: ["entry-ret"], rootEntryIds: ["root-ret"] },
        () =>
          recoverPendingDeliveries({
            cfg: {} as never,
            stateDir,
            deliver: (async (deliverParams: {
              onPlatformSendDispatch?: () => Promise<void>;
              onPayloadDeliveryOutcome?: (outcome: unknown) => void;
            }) => {
              await deliverParams.onPlatformSendDispatch?.();
              await deliverParams.onPlatformSendDispatch?.();
              return indices.map((index) => {
                const result = { channel: "testchan", messageId: `msg-ret-${index}` };
                deliverParams.onPayloadDeliveryOutcome?.({
                  index,
                  status: "sent",
                  results: [result],
                });
                return result;
              });
            }) as never,
            log: { info: () => {}, warn: () => {}, error: () => {} },
          }),
      );
      const ops = db
        .prepare(
          `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE turn_run_id = 'T_RET' ORDER BY created_at ASC, rowid ASC`,
        )
        .all();
      expect(ops).toEqual([
        { effect_outcome: outcome, in_flight_active: 0 },
        { effect_outcome: outcome, in_flight_active: 0 },
      ]);
    },
  );

  it("C13_item6_part3_real_drainer_delivers_carried_not_sent_and_reelected_replacement_once", async () => {
    const { runGatewayAgentContinuationCustodyBoot } =
      await import("../../auto-reply/continuation/custody-boot.js");
    const { reelectInterruptedObligation } =
      await import("../../state/continuation-owner-decisions.js");
    const { openOpenClawStateDatabase } = await import("../../state/openclaw-state-db.js");
    const { loadPendingSessionDeliveries } = await import("../session-delivery-queue-storage.js");
    const { recoverPendingSessionDeliveries } =
      await import("../session-delivery-queue-recovery.js");
    const { captureSessionDeliveryQueueContext } =
      await import("../session-delivery-queue.storage.test-support.js");

    const stateDir = makeTempDir("oc-c13-real-drainer-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    openOpenClawStateDatabase({ env });
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    // 1. Seed a positively not_sent staged entry (for carry) AND an uncertain entry (for re-elect)
    agentDb
      .prepare(
        `INSERT INTO agent_delivery_adoptions(
          entry_id, root_entry_id, source_record_id, origin_summary_json,
          adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
          execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
          agent_id, session_key, owner_lineage_id, recovery_principal_id,
          authority_epoch, adopted_session_id, adopted_lifecycle_revision,
          adopted_recipient_epoch, dispatch_target_session_id,
          dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
          transcript_event_seq, dispatch_state, adopted_at, updated_at
        ) VALUES ('e_dr_carry', 'r_dr_c', 'src-c', '{}', 'T_DR_C', 'T_DR_C', 1, 0, 1, 1, 'main', 'agent:main:main', 'lin-1', 'owner-A', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'not_sent', ?, ?)`,
      )
      .run(now, now);
    agentDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(
          entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
        ) VALUES ('e_dr_carry', 'T_DR_C', 'main', 'agent:main:main', 'lin-1', '{"text":"carry payload"}', ?)`,
      )
      .run(now);
    agentDb
      .prepare(
        `INSERT INTO agent_delivery_adoptions(
          entry_id, root_entry_id, source_record_id, origin_summary_json,
          adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
          execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
          agent_id, session_key, owner_lineage_id, recovery_principal_id,
          authority_epoch, adopted_session_id, adopted_lifecycle_revision,
          adopted_recipient_epoch, dispatch_target_session_id,
          dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
          transcript_event_seq, dispatch_state, adopted_at, updated_at
        ) VALUES ('e_dr_reelect', 'r_dr_r', 'src-r', '{}', 'T_DR_R', 'T_DR_R', 1, 0, 1, 1, 'main', 'agent:main:main', 'lin-1', 'owner-A', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
      )
      .run(now, now);
    agentDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(
          entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
        ) VALUES ('e_dr_reelect', 'T_DR_R', 'main', 'agent:main:main', 'lin-1', '{"text":"reelect payload"}', ?)`,
      )
      .run(now);

    // Boot 1: transfers e_dr_carry (enqueues via canonical writer) and marks e_dr_reelect interrupted_open
    runGatewayAgentContinuationCustodyBoot(env);
    // Owner commits re-election CAS, then simulates crash before enqueue -> Boot 2 enqueues replacement idempotently
    const cas = reelectInterruptedObligation(agentDb, {
      entryId: "e_dr_reelect",
      auth: { callerPrincipalId: "owner-A", isOperatorAdmin: false },
      now: now + 10,
    });
    expect(cas.status).toBe("re_elected");
    runGatewayAgentContinuationCustodyBoot(env);

    // REAL loadPendingSessionDeliveries decodes BOTH entries cleanly through the production codec!
    const workerCtx = captureSessionDeliveryQueueContext(stateDir);
    const pending = await loadPendingSessionDeliveries(workerCtx);
    const texts = pending
      .filter((e) => e.kind === "systemEvent")
      .map((e) => (e.kind === "systemEvent" ? e.text : ""));
    expect(texts).toContain("carry payload");
    expect(texts).toContain("reelect payload");

    // REAL recoverPendingSessionDeliveries drainer delivers EACH exactly once!
    const deliveredTexts: string[] = [];
    await recoverPendingSessionDeliveries({
      queueContext: workerCtx,
      deliver: async (entry) => {
        if (entry.kind === "systemEvent") {
          deliveredTexts.push(entry.text);
        }
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    expect(deliveredTexts.filter((t) => t === "carry payload")).toHaveLength(1);
    expect(deliveredTexts.filter((t) => t === "reelect payload")).toHaveLength(1);
  });
});
