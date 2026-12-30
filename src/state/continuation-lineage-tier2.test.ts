import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
  executeGuardedContinuationEffect,
  isProvenReadOnlyTool,
  recordContinuationEffectOutcome,
} from "./continuation-effect-ledger.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedAdoptionRow(
  db: DatabaseSync,
  entryId: string,
  rootEntryId: string,
  turnRunId: string,
  now: number,
  dispatchState = "uncertain",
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
    ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'principal-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, ?, ?, ?)`,
  ).run(entryId, rootEntryId, `src-${entryId}`, turnRunId, turnRunId, dispatchState, now, now);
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

describe("Class A Tier 2: first claim and actual issue", () => {
  it("W5_runner_retry_reuses_claim", async () => {
    const stateDir = makeTempDir("oc-tier2-w5-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();
    seedAdoptionRow(db, "entry-w5", "root-w5", "turn-w5", now);

    // First real effect spy — refuses must keep call count at 1!
    const realToolExecutor = vi.fn(async () => ({ ok: true }));

    // Logical invocation 1 (provider emitted call_1)
    const first = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "turn-w5",
        entryIds: ["entry-w5"],
        rootEntryIds: ["root-w5"],
        effectKind: "tool",
        conflictScopeKey: "tool:write_file:/tmp/a",
        payload: { providerCallId: "call_1", path: "/tmp/a", content: "v1" },
        now,
      },
      async () => {
        // Simulate lost ack / unknown outcome: executor runs once, but outcome stays registered_unknown
        await realToolExecutor();
        return { outcome: "registered_unknown" as const };
      },
    );
    expect(first.admitted).toBe(true);
    if (!first.admitted) {
      throw new Error("expected first admitted");
    }
    expect(first.invocationKey).toBe("turn-w5:1");
    expect(realToolExecutor).toHaveBeenCalledTimes(1);

    // In-process retry reusing the SAME runner-assigned invocationKey -> MUST REFUSE (0 additional real calls!)
    const retry = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "turn-w5",
        entryIds: ["entry-w5"],
        rootEntryIds: ["root-w5"],
        effectKind: "tool",
        conflictScopeKey: "tool:write_file:/tmp/a",
        payload: { providerCallId: "call_1", path: "/tmp/a", content: "v1" },
        existingInvocationKey: first.invocationKey,
        now: now + 10,
      },
      async () => {
        await realToolExecutor();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(retry.admitted).toBe(false);
    if (!retry.admitted) {
      expect(retry.reason).toBe("invocation_already_claimed_unknown");
      expect(retry.existingOpId).toBe(first.opId);
    }
    expect(realToolExecutor).toHaveBeenCalledTimes(1);

    // Second distinct model response that ALSO emits provider call_1 gets a DISTINCT runner seq (turn-w5:2)!
    const secondResponse = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "turn-w5",
        entryIds: ["entry-w5"],
        rootEntryIds: ["root-w5"],
        effectKind: "tool",
        conflictScopeKey: "tool:write_file:/tmp/b",
        payload: { providerCallId: "call_1", path: "/tmp/b", content: "v2" },
        now: now + 20,
      },
      async () => {
        await realToolExecutor();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(secondResponse.admitted).toBe(true);
    if (secondResponse.admitted) {
      expect(secondResponse.invocationKey).toBe("turn-w5:2");
    }
    expect(realToolExecutor).toHaveBeenCalledTimes(2);
  });

  it("W2_active_outer_allows_distinct_child", async () => {
    const stateDir = makeTempDir("oc-tier2-w2-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();
    seedAdoptionRow(db, "entry-w2", "root-w2", "turn-w2", now);

    // Proven read-only allowlist vs unclassified tools (unclassified MUST fail closed -> false)
    expect(isProvenReadOnlyTool("read_file")).toBe(true);
    expect(isProvenReadOnlyTool("unknown_custom_mcp_tool")).toBe(false);

    // Outer tool is actively executing (in_flight_active = 1, has_ended_unknown = 0)
    const outerClaim = claimContinuationEffectOperation(db, {
      turnRunId: "turn-w2",
      entryIds: ["entry-w2"],
      rootEntryIds: ["root-w2"],
      effectKind: "tool",
      conflictScopeKey: "tool:orchestrate",
      payloadDigestSha256: computeEffectPayloadDigest({ tool: "orchestrate" }),
      payloadJson: JSON.stringify({ tool: "orchestrate" }),
      now,
    });
    expect(outerClaim.admitted).toBe(true);

    // Distinct nested child launch under the active outer tool MUST be admitted!
    const childLauncher = vi.fn(async () => ({ childRunId: "child-1" }));
    const childResult = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "turn-w2",
        entryIds: ["entry-w2"],
        rootEntryIds: ["root-w2"],
        effectKind: "child_spawn",
        conflictScopeKey: "child:slot-1",
        payload: { childTask: "sub-work" },
        now: now + 5,
      },
      async () => {
        await childLauncher();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(childResult.admitted).toBe(true);
    expect(childLauncher).toHaveBeenCalledTimes(1);
  });

  it("W1_shared_unknown_survives_two_elections_and_rebatch", async () => {
    const stateDir = makeTempDir("oc-tier2-w1-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const agentDbPath = agentHandle.path;
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();

    // Batched turn T0 with {A, B}; two posts to one target: post 1 confirmed, post 2 unknown (shared {A, B})
    seedAdoptionRow(db, "entry-A", "root-A", "T0", now);
    seedAdoptionRow(db, "entry-B", "root-B", "T0", now);

    const transportSpy = vi.fn(async () => undefined);

    const post1 = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "T0",
        entryIds: ["entry-A", "entry-B"],
        rootEntryIds: ["root-A", "root-B"],
        effectKind: "channel_egress",
        conflictScopeKey: "channel:discord:chan-1",
        payload: { text: "post 1" },
        now,
      },
      async () => {
        await transportSpy();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(post1.admitted).toBe(true);
    expect(transportSpy).toHaveBeenCalledTimes(1);

    // Independent child process commits post 2 write-ahead claim BEFORE simulated issue and exits!
    const crashScript = `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 5000;");
      const now = Number(process.argv[2]);
      db.exec("BEGIN IMMEDIATE");
      const seq = db.prepare("SELECT next_invocation_seq FROM agent_turn_effect_inventory WHERE turn_run_id = 'T0'").get().next_invocation_seq;
      db.prepare("UPDATE agent_turn_effect_inventory SET next_invocation_seq = next_invocation_seq + 1 WHERE turn_run_id = 'T0'").run();
      db.prepare(\`
        INSERT INTO agent_effect_operations(
          op_id, invocation_key, pending_action_id, turn_run_id, effect_kind,
          conflict_scope_key, payload_digest_sha256, egress_idempotency_key,
          in_flight_active, effect_outcome, created_at, updated_at
        ) VALUES ('op-post-2', ?, NULL, 'T0', 'channel_egress', 'channel:discord:chan-1', 'digest-p2', NULL, 1, 'registered_unknown', ?, ?)
      \`).run('T0:' + seq, now, now);
      db.prepare("INSERT INTO agent_effect_operation_entries(op_id, root_entry_id, entry_id) VALUES ('op-post-2', 'root-A', 'entry-A'), ('op-post-2', 'root-B', 'entry-B')").run();
      db.exec("COMMIT");
      db.close();
      process.exit(0);
    `;
    await execFileAsync(process.execPath, ["-e", crashScript, agentDbPath, String(now + 10)]);

    // Both ledger rows retained; post 2 stays registered_unknown (possibly issued!)
    const rows = db
      .prepare(
        `SELECT op_id, effect_outcome FROM agent_effect_operations WHERE turn_run_id = 'T0' ORDER BY op_id`,
      )
      .all() as Array<{ op_id: string; effect_outcome: string }>;
    expect(rows.length).toBe(2);
    expect(rows.find((r) => r.op_id === "op-post-2")?.effect_outcome).toBe("registered_unknown");

    // Fence old T0, re-elect B -> repl1 -> repl2, and rebatch repl2 with unrelated C!
    db.prepare(
      `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
       VALUES ('T0', 'main', 'agent:main:main', 'reelected', ?)`,
    ).run(now + 20);
    seedAdoptionRow(db, "entry-B-repl1", "root-B", "T1", now + 20);
    seedAdoptionRow(db, "entry-B-repl2", "root-B", "T2", now + 30);
    seedAdoptionRow(db, "entry-C", "root-C", "T2", now + 30);

    // 1. Reworded post on same target -> REFUSED (0 real transport calls!)
    const reworded = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "T2",
        entryIds: ["entry-B-repl2", "entry-C"],
        rootEntryIds: ["root-B", "root-C"],
        effectKind: "channel_egress",
        conflictScopeKey: "channel:discord:chan-1",
        payload: { text: "completely reworded replacement post" },
        now: now + 40,
      },
      async () => {
        await transportSpy();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(reworded.admitted).toBe(false);
    if (!reworded.admitted) {
      expect(reworded.reason).toBe("blocked_by_inherited_unknown");
      expect(reworded.pendingActionId).toBeTruthy();
    }
    expect(transportSpy).toHaveBeenCalledTimes(1);

    // 2. Differently named write tool on a DIFFERENT target -> ALSO REFUSED (0 real calls!)
    const diffTarget = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "T2",
        entryIds: ["entry-B-repl2", "entry-C"],
        rootEntryIds: ["root-B", "root-C"],
        effectKind: "tool",
        conflictScopeKey: "tool:create_issue:other-repo",
        payload: { title: "different tool and target" },
        now: now + 50,
      },
      async () => {
        await transportSpy();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(diffTarget.admitted).toBe(false);
    if (!diffTarget.admitted) {
      expect(diffTarget.reason).toBe("blocked_by_inherited_unknown");
    }
    expect(transportSpy).toHaveBeenCalledTimes(1);

    // 3. Old fenced T0 cannot admit any new op (0 calls!), but already-admitted op-post-2 CAN attach its late receipt!
    const oldNewAttempt = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "T0",
        entryIds: ["entry-A", "entry-B"],
        rootEntryIds: ["root-A", "root-B"],
        effectKind: "channel_egress",
        conflictScopeKey: "channel:discord:chan-1",
        payload: { text: "fenced old T0 new post" },
        now: now + 60,
      },
      async () => {
        await transportSpy();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(oldNewAttempt.admitted).toBe(false);
    if (!oldNewAttempt.admitted) {
      expect(oldNewAttempt.reason).toBe("turn_fenced");
    }
    expect(transportSpy).toHaveBeenCalledTimes(1);

    recordContinuationEffectOutcome(db, {
      opId: "op-post-2",
      outcome: "confirmed_succeeded",
      now: now + 70,
    });
    const lateRow = db
      .prepare(
        `SELECT effect_outcome, in_flight_active FROM agent_effect_operations WHERE op_id = 'op-post-2'`,
      )
      .get() as { effect_outcome: string; in_flight_active: number };
    expect(lateRow.effect_outcome).toBe("confirmed_succeeded");
    expect(lateRow.in_flight_active).toBe(0);
  });
});
