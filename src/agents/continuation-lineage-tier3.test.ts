import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContinuationEffectBlockedError } from "../state/continuation-effect-blocked-error.js";
import {
  buildContinuationActionContributors,
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
  recordContinuationEffectOutcome,
  recordContinuationEffectTimeoutBarrier,
} from "../state/continuation-effect-ledger.js";
import { runWithContinuationTurnContext } from "../state/continuation-turn-context-store.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db-cache.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import type { AnyAgentTool } from "./tools/common.js";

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
    ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, ?, ?, ?)`,
  ).run(entryId, rootEntryId, `src-${entryId}`, turnRunId, turnRunId, dispatchState, now, now);
}

function makeWrappedTool(name: string, spy: ReturnType<typeof vi.fn>, runId: string): AnyAgentTool {
  return wrapToolWithBeforeToolCallHook(
    {
      name,
      label: name,
      description: name,
      parameters: {},
      execute: spy as never,
    },
    { agentId: "main", sessionKey: "agent:main:main", runId },
  );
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

describe("Class A Tier 3: contributor construction and interruption", () => {
  it("W10b_mixed_context_cannot_omit_at_construction", () => {
    expect(() =>
      buildContinuationActionContributors({
        contextKind: "shared_turn",
        adoptedTurnEntryIds: ["entry-A", "entry-B"],
        requestedEntryIds: ["entry-B"],
      }),
    ).toThrow(/cannot omit/i);

    expect(
      buildContinuationActionContributors({
        contextKind: "shared_turn",
        adoptedTurnEntryIds: ["entry-A", "entry-B"],
      }),
    ).toEqual(["entry-A", "entry-B"]);

    expect(
      buildContinuationActionContributors({
        contextKind: "isolated_subturn",
        adoptedTurnEntryIds: ["entry-A", "entry-B"],
        isolatedEntryIds: ["entry-B"],
      }),
    ).toEqual(["entry-B"]);
  });

  it("W10_claim_matches_frozen_context", async () => {
    const stateDir = makeTempDir("oc-tier3-w10-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-A", "root-A", "T10", now);
    seedAdoption(db, "entry-B", "root-B", "T10", now);

    const execSpy = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
    const tool = makeWrappedTool("write_note", execSpy, "T10");

    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T10",
          entryIds: ["entry-B"],
          rootEntryIds: ["root-B"],
          frozenContextEntryIds: ["entry-A", "entry-B"],
        },
        () => tool.execute("call-10", { text: "stripped A" }),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(execSpy).toHaveBeenCalledTimes(0);
  });

  it("W7_cancel_shared_preserve_isolated_sibling", async () => {
    const stateDir = makeTempDir("oc-tier3-w7-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-A", "root-A", "T7", now, "cancelled_by_owner");
    seedAdoption(db, "entry-B", "root-B", "T7", now, "uncertain");

    const sharedSpy = vi.fn(async () => ({ content: [{ type: "text", text: "shared" }] }));
    const sharedTool = makeWrappedTool("shared_write", sharedSpy, "T7");

    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T7",
          entryIds: ["entry-A", "entry-B"],
          rootEntryIds: ["root-A", "root-B"],
          frozenContextEntryIds: ["entry-A", "entry-B"],
        },
        () => sharedTool.execute("call-shared", { text: "shared payload" }),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(sharedSpy).toHaveBeenCalledTimes(0);

    const isolatedSpy = vi.fn(async () => ({ content: [{ type: "text", text: "b-only" }] }));
    const isolatedTool = makeWrappedTool("isolated_write", isolatedSpy, "T7");
    const bContributors = buildContinuationActionContributors({
      contextKind: "isolated_subturn",
      adoptedTurnEntryIds: ["entry-A", "entry-B"],
      isolatedEntryIds: ["entry-B"],
    });
    await runWithContinuationTurnContext(
      {
        db,
        turnRunId: "T7",
        entryIds: bContributors,
        rootEntryIds: ["root-B"],
        frozenContextEntryIds: bContributors,
      },
      () => isolatedTool.execute("call-b-only", { text: "isolated B" }),
    );
    expect(isolatedSpy).toHaveBeenCalledTimes(1);
  });

  it("W8_timeout_stops_reemission", async () => {
    const stateDir = makeTempDir("oc-tier3-w8-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-w8", "root-w8", "T8", now);

    // Call 1 through REAL wrapToolWithBeforeToolCallHook times out (throws)!
    const timeoutSpy = vi.fn(async () => {
      throw new Error("local tool timeout");
    });
    const tool1 = makeWrappedTool("deploy", timeoutSpy, "T8");
    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T8", entryIds: ["entry-w8"], rootEntryIds: ["root-w8"] },
        () => tool1.execute("call-timeout", { step: 1 }),
      ),
    ).rejects.toThrow(/local tool timeout/);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);

    // Call 2: model re-emits the call through REAL wrapToolWithBeforeToolCallHook -> MUST REFUSE (0 calls)!
    const retrySpy = vi.fn(async () => ({ content: [{ type: "text", text: "re-emitted" }] }));
    const tool2 = makeWrappedTool("deploy", retrySpy, "T8");
    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T8", entryIds: ["entry-w8"], rootEntryIds: ["root-w8"] },
        () => tool2.execute("call-retry", { step: 1 }),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(retrySpy).toHaveBeenCalledTimes(0);
  });

  it("W8_race_no_claim_between_writes", () => {
    const stateDir = makeTempDir("oc-tier3-w8race-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-r", "root-r", "T8R", now);

    claimContinuationEffectOperation(db, {
      opId: "op-r1",
      turnRunId: "T8R",
      entryIds: ["entry-r"],
      rootEntryIds: ["root-r"],
      effectKind: "tool",
      conflictScopeKey: "tool:mut",
      payloadDigestSha256: computeEffectPayloadDigest({}),
      payloadJson: "{}",
      now,
    });

    const res = recordContinuationEffectTimeoutBarrier(db, {
      opId: "op-r1",
      turnRunId: "T8R",
      now: now + 1,
    });
    expect(res.barrierSet).toBe(true);

    const op = db
      .prepare(
        `SELECT in_flight_active, effect_outcome FROM agent_effect_operations WHERE op_id = 'op-r1'`,
      )
      .get() as { in_flight_active: number; effect_outcome: string };
    const inv = db
      .prepare(
        `SELECT has_ended_unknown, sealed FROM agent_turn_effect_inventory WHERE turn_run_id = 'T8R'`,
      )
      .get() as { has_ended_unknown: number; sealed: number };
    expect(op.in_flight_active).toBe(0);
    expect(op.effect_outcome).toBe("registered_unknown");
    expect(inv.has_ended_unknown).toBe(1);
    expect(inv.sealed).toBe(0);
  });

  it("W8c_claimed_sibling_survives", async () => {
    const stateDir = makeTempDir("oc-tier3-w8c-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-c", "root-c", "T8C", now);

    // Parallel sibling op2 already claimed in flight BEFORE op1 times out via real tool wrapper!
    claimContinuationEffectOperation(db, {
      opId: "op-c2",
      turnRunId: "T8C",
      entryIds: ["entry-c"],
      rootEntryIds: ["root-c"],
      effectKind: "tool",
      conflictScopeKey: "tool:b",
      payloadDigestSha256: computeEffectPayloadDigest({ b: 2 }),
      payloadJson: '{"b":2}',
      now,
    });

    const op1Spy = vi.fn(async () => {
      throw new Error("op1 timed out");
    });
    const op1Tool = makeWrappedTool("op1_tool", op1Spy, "T8C");
    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T8C", entryIds: ["entry-c"], rootEntryIds: ["root-c"] },
        () => op1Tool.execute("call-1", {}),
      ),
    ).rejects.toThrow(/op1 timed out/);

    // Parallel sibling op2 stays claimed & visible (in_flight_active=1, registered_unknown), sealed=0!
    const sib = db
      .prepare(
        `SELECT in_flight_active, effect_outcome FROM agent_effect_operations WHERE op_id = 'op-c2'`,
      )
      .get() as { in_flight_active: number; effect_outcome: string };
    expect(sib.in_flight_active).toBe(1);
    expect(sib.effect_outcome).toBe("registered_unknown");
    const inv = db
      .prepare(
        `SELECT sealed, has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T8C'`,
      )
      .get() as { sealed: number; has_ended_unknown: number };
    expect(inv.sealed).toBe(0);
    expect(inv.has_ended_unknown).toBe(1);

    // op3 attempted AFTER barrier -> refused BEFORE real execute spy runs (0 real calls!)
    const op3Spy = vi.fn(async () => ({ content: [{ type: "text", text: "op3" }] }));
    const op3Tool = makeWrappedTool("op3_tool", op3Spy, "T8C");
    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T8C", entryIds: ["entry-c"], rootEntryIds: ["root-c"] },
        () => op3Tool.execute("call-3", {}),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(op3Spy).toHaveBeenCalledTimes(0);
  });

  it("W8d_receipt_vs_timeout_both_orders", async () => {
    const stateDir = makeTempDir("oc-tier3-w8d-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();

    // Order 1: late success lands BEFORE timeout write -> timeout CAS changes=0, no barrier, turn keeps running!
    seedAdoption(db, "entry-d1", "root-d1", "T8D1", now);
    claimContinuationEffectOperation(db, {
      opId: "op-d1",
      turnRunId: "T8D1",
      entryIds: ["entry-d1"],
      rootEntryIds: ["root-d1"],
      effectKind: "tool",
      conflictScopeKey: "tool:d1",
      payloadDigestSha256: computeEffectPayloadDigest({ d: 1 }),
      payloadJson: '{"d":1}',
      now,
    });
    recordContinuationEffectOutcome(db, {
      opId: "op-d1",
      outcome: "confirmed_succeeded",
      now: now + 1,
    });
    const lateTimeout = recordContinuationEffectTimeoutBarrier(db, {
      opId: "op-d1",
      turnRunId: "T8D1",
      now: now + 2,
    });
    expect(lateTimeout.barrierSet).toBe(false);
    expect(
      (
        db
          .prepare(
            `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T8D1'`,
          )
          .get() as { has_ended_unknown: number }
      ).has_ended_unknown,
    ).toBe(0);
    const nextSpy = vi.fn(async () => ({ content: [{ type: "text", text: "kept running" }] }));
    const nextTool = makeWrappedTool("next_step", nextSpy, "T8D1");
    await runWithContinuationTurnContext(
      { db, turnRunId: "T8D1", entryIds: ["entry-d1"], rootEntryIds: ["root-d1"] },
      () => nextTool.execute("call-next", {}),
    );
    expect(nextSpy).toHaveBeenCalledTimes(1);

    // Order 2: timeout lands FIRST -> barrier set -> late success updates outcome while barrier stays set;
    // AND a successful sibling's zero-row timeout with barrier already set must NOT clear barrier or seal early!
    seedAdoption(db, "entry-d2", "root-d2", "T8D2", now);
    claimContinuationEffectOperation(db, {
      opId: "op-d2-unk",
      turnRunId: "T8D2",
      entryIds: ["entry-d2"],
      rootEntryIds: ["root-d2"],
      effectKind: "tool",
      conflictScopeKey: "tool:d2a",
      payloadDigestSha256: computeEffectPayloadDigest({ d: 2 }),
      payloadJson: '{"d":2}',
      now,
    });
    claimContinuationEffectOperation(db, {
      opId: "op-d2-sib",
      turnRunId: "T8D2",
      entryIds: ["entry-d2"],
      rootEntryIds: ["root-d2"],
      effectKind: "tool",
      conflictScopeKey: "tool:d2b",
      payloadDigestSha256: computeEffectPayloadDigest({ d: 3 }),
      payloadJson: '{"d":3}',
      now,
    });
    expect(
      recordContinuationEffectTimeoutBarrier(db, {
        opId: "op-d2-unk",
        turnRunId: "T8D2",
        now: now + 3,
      }).barrierSet,
    ).toBe(true);
    recordContinuationEffectOutcome(db, {
      opId: "op-d2-unk",
      outcome: "confirmed_succeeded",
      now: now + 4,
    });
    recordContinuationEffectOutcome(db, {
      opId: "op-d2-sib",
      outcome: "confirmed_succeeded",
      now: now + 4,
    });
    // Zero-row timeout on already-succeeded sibling with barrier already set -> MUST NOT clear barrier or seal early!
    expect(
      recordContinuationEffectTimeoutBarrier(db, {
        opId: "op-d2-sib",
        turnRunId: "T8D2",
        now: now + 5,
      }).barrierSet,
    ).toBe(false);
    const inv2 = db
      .prepare(
        `SELECT has_ended_unknown, sealed FROM agent_turn_effect_inventory WHERE turn_run_id = 'T8D2'`,
      )
      .get() as { has_ended_unknown: number; sealed: number };
    expect(inv2.has_ended_unknown).toBe(1);
    expect(inv2.sealed).toBe(0);
  });
});
