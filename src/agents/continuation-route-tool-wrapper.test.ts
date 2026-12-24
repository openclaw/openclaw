import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import { ContinuationEffectBlockedError } from "../state/continuation-effect-blocked-error.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "../state/continuation-effect-ledger.js";
import { runWithContinuationTurnContext } from "../state/continuation-turn-context-store.js";
import { runWithAdoptedContinuationTurnContext } from "../state/continuation-turn-context.js";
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

describe("Tier 2 Route 1: agent-tools.before-tool-call.wrapper.ts", () => {
  it("W1_tool_wrapper_blocks_direct_and_prepared_callable_before_real_execute", async () => {
    const stateDir = makeTempDir("oc-route1-tool-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();

    // Old turn T0 leaves an inherited registered_unknown op on root-1
    seedAdoption(db, "entry-old", "root-1", "T0", now);
    claimContinuationEffectOperation(db, {
      opId: "op-old-unk",
      turnRunId: "T0",
      entryIds: ["entry-old"],
      rootEntryIds: ["root-1"],
      effectKind: "tool",
      conflictScopeKey: "tool:write_file",
      payloadDigestSha256: computeEffectPayloadDigest({ a: 1 }),
      payloadJson: '{"a":1}',
      now,
    });

    // Replacement turn T1 inherits root-1
    seedAdoption(db, "entry-new", "root-1", "T1", now + 10);

    const realExecuteSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "executed" }],
      details: {},
    }));
    const rawTool: AnyAgentTool = {
      name: "unclassified_mutating_tool",
      label: "unclassified_mutating_tool",
      description: "Mutating tool",
      parameters: {},
      execute: realExecuteSpy,
    };

    const wrapped = wrapToolWithBeforeToolCallHook(rawTool, {
      agentId: "main",
      sessionKey: "agent:main:main",
      runId: "T1",
    });

    // 1. Direct .execute() MUST block BEFORE realExecuteSpy runs (call count === 0)
    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T1",
          entryIds: ["entry-new"],
          rootEntryIds: ["root-1"],
        },
        () => wrapped.execute("call-1", { target: "file.txt" }),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(realExecuteSpy).toHaveBeenCalledTimes(0);

    // 2. Prepared callable MUST ALSO block BEFORE realExecuteSpy runs (call count === 0)
    const prepared = await runWithContinuationTurnContext(
      {
        db,
        turnRunId: "T1",
        entryIds: ["entry-new"],
        rootEntryIds: ["root-1"],
      },
      async () => {
        const preparer = getInternalToolExecutionPreparer(wrapped);
        expect(preparer).toBeDefined();
        const prep = await preparer!({
          toolCallId: "call-2",
          args: { target: "file.txt" },
        });
        if (prep.kind === "ready") {
          try {
            return await prep.execute();
          } finally {
            prep.dispose?.();
          }
        }
        if (prep.kind === "immediate" && prep.outcome.kind === "error") {
          throw prep.outcome.error;
        }
        return prep;
      },
    ).catch((err: unknown) => err);
    expect(prepared).toBeInstanceOf(ContinuationEffectBlockedError);
    expect(realExecuteSpy).toHaveBeenCalledTimes(0);

    // 3. Proven read-only tool (`read_file`) bypasses the ledger and executes normally (call count === 1)
    const readSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "contents" }],
      details: {},
    }));
    const readTool = wrapToolWithBeforeToolCallHook(
      {
        name: "read_file",
        label: "read_file",
        description: "Read file",
        parameters: {},
        execute: readSpy,
      },
      { agentId: "main", sessionKey: "agent:main:main", runId: "T1" },
    );
    await runWithContinuationTurnContext(
      {
        db,
        turnRunId: "T1",
        entryIds: ["entry-new"],
        rootEntryIds: ["root-1"],
      },
      () => readTool.execute("call-read", { path: "README.md" }),
    );
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it("W1_tool_wrapper_fails_closed_when_adopted_entry_exists_but_no_context_reaches_route", async () => {
    const stateDir = makeTempDir("oc-route1-failclosed-");
    const prevStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    try {
      const agentHandle = openOpenClawAgentDatabase({
        env: process.env,
        agentId: "main",
      });
      const db = agentHandle.db as DatabaseSync;
      const now = Date.now();
      seedAdoption(db, "entry-fc", "root-fc", "T_FC", now);

      const realExecuteSpy = vi.fn(async () => ({
        content: [{ type: "text" as const, text: "should not run" }],
        details: {},
      }));
      const wrapped = wrapToolWithBeforeToolCallHook(
        {
          name: "unclassified_mutating_tool",
          label: "unclassified_mutating_tool",
          description: "Mutating tool",
          parameters: {},
          execute: realExecuteSpy,
        },
        { agentId: "main", sessionKey: "agent:main:main", runId: "T_FC" },
      );

      // NO runWithContinuationTurnContext wrapper! Adopted entry exists -> MUST FAIL CLOSED (0 real calls)!
      await expect(wrapped.execute("call-no-ctx", { x: 1 })).rejects.toThrow(
        /missing_continuation_context/,
      );
      expect(realExecuteSpy).toHaveBeenCalledTimes(0);

      // When the real runner entry (`runWithAdoptedContinuationTurnContext`, called by `runEmbeddedAgent`)
      // establishes context from the durable agent DB, an unblocked adopted turn executes cleanly (1 real call)!
      await runWithAdoptedContinuationTurnContext(
        { agentId: "main", sessionKey: "agent:main:main", turnRunId: "T_FC" },
        () => wrapped.execute("call-with-runner-ctx", { x: 2 }),
      );
      expect(realExecuteSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = prevStateDir;
      }
    }
  });

  it("W11_e2e_tool_wrapper_block_accept_reenter_replay_diff_restart", async () => {
    const stateDir = makeTempDir("oc-t5-e2e-wrapper-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();

    seedAdoption(db, "entry-e2e-old", "root-e2e", "T_E2E_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "op-e2e-old",
      turnRunId: "T_E2E_OLD",
      entryIds: ["entry-e2e-old"],
      rootEntryIds: ["root-e2e"],
      effectKind: "tool",
      conflictScopeKey: "tool:deploy_release",
      payloadDigestSha256: computeEffectPayloadDigest({ v: 0 }),
      payloadJson: '{"v":0}',
      now,
    });
    seedAdoption(db, "entry-e2e-new", "root-e2e", "T_E2E_NEW", now + 10);

    const execSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "deployed" }],
      details: {},
    }));
    const wrapped = wrapToolWithBeforeToolCallHook(
      {
        name: "deploy_release",
        label: "deploy_release",
        description: "Deploy release",
        parameters: {},
        execute: execSpy,
      },
      { agentId: "main", sessionKey: "agent:main:main", runId: "T_E2E_NEW" },
    );

    const runCtx = {
      db,
      turnRunId: "T_E2E_NEW",
      entryIds: ["entry-e2e-new"],
      rootEntryIds: ["root-e2e"],
    };

    // 1. Blocked on first attempt -> freezes immutable pending action in agent_pending_blocked_actions!
    let blockedErr: unknown;
    try {
      await runWithContinuationTurnContext(runCtx, () =>
        wrapped.execute("call-1", { release: "v1.0" }),
      );
    } catch (err) {
      blockedErr = err;
    }
    expect(blockedErr).toBeInstanceOf(ContinuationEffectBlockedError);
    const paId = (blockedErr as ContinuationEffectBlockedError).pendingActionId;
    expect(paId).toBeTruthy();
    expect(execSpy).toHaveBeenCalledTimes(0);

    // 2. Owner runs accept-risk for exact pendingActionId
    const { disposeContinuationOperation } =
      await import("../state/continuation-owner-decisions.js");
    disposeContinuationOperation(db, {
      opId: "op-e2e-old",
      decision: "accepted_risk",
      forPendingActionId: paId!,
      auth: { callerPrincipalId: "p-1" },
      now: now + 20,
    });

    // 3. Identical re-emission in the SAME live runner -> admitted ONCE via reenterApprovedPendingAction!
    await runWithContinuationTurnContext(runCtx, () =>
      wrapped.execute("call-2", { release: "v1.0" }),
    );
    expect(execSpy).toHaveBeenCalledTimes(1);

    // 4. Replay of the SAME re-emission -> proposal-first lookup finds existing claim (0 extra calls)!
    await expect(
      runWithContinuationTurnContext(runCtx, () => wrapped.execute("call-3", { release: "v1.0" })),
    ).rejects.toThrow(/pending_action_already_claimed/);
    expect(execSpy).toHaveBeenCalledTimes(1);

    // 5. Different write (different args) -> REFUSED (0 extra calls)!
    await expect(
      runWithContinuationTurnContext(runCtx, () => wrapped.execute("call-4", { release: "v2.0" })),
    ).rejects.toThrow(/blocked_by_inherited_unknown/);
    expect(execSpy).toHaveBeenCalledTimes(1);

    // 6. Restarted runner (new turnRunId) CANNOT spend dead runner's approval (0 extra calls)!
    seedAdoption(db, "entry-e2e-restart", "root-e2e", "T_E2E_RESTART", now + 30);
    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T_E2E_RESTART",
          entryIds: ["entry-e2e-restart"],
          rootEntryIds: ["root-e2e"],
          pendingActionId: paId!,
        },
        () => wrapped.execute("call-5", { release: "v1.0" }),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(execSpy).toHaveBeenCalledTimes(1);
  });

  it("C13_item4_disposed_prepared_tool_and_prelaunch_error_record_zero_claims_and_zero_barriers", async () => {
    const stateDir = makeTempDir("oc-c13-item4-launch-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-i4", "root-i4", "T_ITEM4", now);

    const execSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "launched" }],
      details: {},
    }));
    const wrapped = wrapToolWithBeforeToolCallHook(
      {
        name: "deploy_release",
        label: "deploy_release",
        description: "Deploy release",
        parameters: {},
        execute: execSpy,
      },
      { agentId: "main", sessionKey: "agent:main:main", runId: "T_ITEM4" },
    );
    const runCtx = {
      db,
      turnRunId: "T_ITEM4",
      entryIds: ["entry-i4"],
      rootEntryIds: ["root-i4"],
    };

    // 1. Prepared tool DISPOSED before launch -> MUST record 0 claims (never confirmed_succeeded!)
    await runWithContinuationTurnContext(runCtx, async () => {
      const preparer = getInternalToolExecutionPreparer(wrapped)!;
      const prep = await preparer({ toolCallId: "call-disp", args: { release: "v-disp" } });
      expect(prep.kind).toBe("ready");
      if (prep.kind === "ready") {
        prep.dispose?.();
      }
    });
    expect(execSpy).toHaveBeenCalledTimes(0);
    const opsAfterDispose = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM agent_effect_operations WHERE turn_run_id = 'T_ITEM4'`)
        .get() as { c: number }
    ).c;
    expect(opsAfterDispose).toBe(0);

    // 2. Pre-launch aborted signal -> MUST record 0 claims and 0 timeout barriers!
    const aborted = new AbortController();
    aborted.abort(new Error("aborted before launch"));
    await expect(
      runWithContinuationTurnContext(runCtx, () =>
        wrapped.execute("call-preabort", { release: "v-abort" }, aborted.signal),
      ),
    ).rejects.toThrow();
    expect(execSpy).toHaveBeenCalledTimes(0);
    const opsAfterPreAbort = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM agent_effect_operations WHERE turn_run_id = 'T_ITEM4'`)
        .get() as { c: number }
    ).c;
    expect(opsAfterPreAbort).toBe(0);
    const invRow = db
      .prepare(
        `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T_ITEM4'`,
      )
      .get() as { has_ended_unknown: number } | undefined;
    expect(invRow?.has_ended_unknown ?? 0).toBe(0);
  });

  it("C13_item4b_runner_owned_invocation_handle_reuses_op_refuses_unknown_reissue_and_ignores_model_toolCallId", async () => {
    const stateDir = makeTempDir("oc-c13-item4b-handle-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-i4b", "root-i4b", "T_ITEM4B", now);

    // 1. Two distinct tool calls with IDENTICAL model toolCallId = "call_same" get DISTINCT runner seqs!
    const okSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "ok" }],
      details: {},
    }));
    const okTool = wrapToolWithBeforeToolCallHook(
      {
        name: "write_note",
        label: "write_note",
        description: "Write note",
        parameters: {},
        execute: okSpy,
      },
      { agentId: "main", sessionKey: "agent:main:main", runId: "T_ITEM4B" },
    );
    await runWithContinuationTurnContext(
      { db, turnRunId: "T_ITEM4B", entryIds: ["entry-i4b"], rootEntryIds: ["root-i4b"] },
      async () => {
        await okTool.execute("call_same", { body: "first" });
        await okTool.execute("call_same", { body: "second" });
      },
    );
    expect(okSpy).toHaveBeenCalledTimes(2);
    const invKeys = (
      db
        .prepare(
          `SELECT invocation_key FROM agent_effect_operations WHERE turn_run_id = 'T_ITEM4B' ORDER BY created_at ASC`,
        )
        .all() as Array<{ invocation_key: string }>
    ).map((r) => r.invocation_key);
    expect(invKeys).toEqual(["T_ITEM4B:1", "T_ITEM4B:2"]);

    // 2. Runner-owned durable invocation handle reused across wrapper retry after unknown timeout REFUSES reissue!
    const timeoutSpy = vi.fn(async () => {
      throw new Error("ETIMEDOUT after issue");
    });
    const retryTool = wrapToolWithBeforeToolCallHook(
      {
        name: "post_update",
        label: "post_update",
        description: "Post update",
        parameters: {},
        execute: timeoutSpy,
      },
      { agentId: "main", sessionKey: "agent:main:main", runId: "T_ITEM4B" },
    );
    const runnerHandle: { invocationKey?: string } = {};
    const handleCtx = {
      db,
      turnRunId: "T_ITEM4B",
      entryIds: ["entry-i4b"],
      rootEntryIds: ["root-i4b"],
      invocationHandle: runnerHandle,
    };
    await expect(
      runWithContinuationTurnContext(handleCtx, () =>
        retryTool.execute("model-id-1", { msg: "hello" }),
      ),
    ).rejects.toThrow(/ETIMEDOUT/);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(runnerHandle.invocationKey).toBe("T_ITEM4B:3");

    // Wrapper retry reusing the SAME runner-owned handle MUST refuse unknown reissue (count stays 1)!
    await expect(
      runWithContinuationTurnContext(handleCtx, () =>
        retryTool.execute("model-id-2", { msg: "hello" }),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
  });

  it("C13_item5_barrier_derives_turn_from_op_row_even_from_T2_context_or_no_ALS", async () => {
    const { claimActiveContinuationEffect, recordActiveContinuationTimeoutBarrier } =
      await import("../state/continuation-turn-context.js");
    const stateDir = makeTempDir("oc-c13-item5-barrier-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-t1", "root-t1", "T1_BAR", now);
    seedAdoption(db, "entry-t2", "root-t2", "T2_BAR", now);

    const claimT1 = runWithContinuationTurnContext(
      { db, turnRunId: "T1_BAR", entryIds: ["entry-t1"], rootEntryIds: ["root-t1"] },
      () =>
        claimActiveContinuationEffect({
          effectKind: "tool",
          conflictScopeKey: "tool:x",
          payload: { k: 1 },
        }),
    );
    // Ensure T2 has an inventory row too
    runWithContinuationTurnContext(
      { db, turnRunId: "T2_BAR", entryIds: ["entry-t2"], rootEntryIds: ["root-t2"] },
      () =>
        claimActiveContinuationEffect({
          effectKind: "tool",
          conflictScopeKey: "tool:y",
          payload: { k: 2 },
        }),
    );

    // Call barrier for T1's claim INSIDE T2's ALS context -> MUST barrier T1, NEVER T2!
    const res = runWithContinuationTurnContext(
      { db, turnRunId: "T2_BAR", entryIds: ["entry-t2"], rootEntryIds: ["root-t2"] },
      () => recordActiveContinuationTimeoutBarrier(claimT1),
    );
    expect(res.barrierSet).toBe(true);

    const invT1 = db
      .prepare(
        `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T1_BAR'`,
      )
      .get() as { has_ended_unknown: number };
    const invT2 = db
      .prepare(
        `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T2_BAR'`,
      )
      .get() as { has_ended_unknown: number };
    expect(invT1.has_ended_unknown).toBe(1);
    expect(invT2.has_ended_unknown).toBe(0);
  });

  it("C13_item4a_hook_rewrites_args_ledger_records_final_executeParams_digest", async () => {
    const stateDir = makeTempDir("oc-c13-item4a-hook-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-i4a", "root-i4a", "T_ITEM4A", now);

    const execSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "ok" }],
      details: {},
    }));
    const wrapped = wrapToolWithBeforeToolCallHook(
      {
        name: "deploy_release",
        label: "deploy_release",
        description: "Deploy release",
        parameters: {},
        execute: execSpy,
      },
      {
        agentId: "main",
        sessionKey: "agent:main:main",
        runId: "T_ITEM4A",
        admitToolCall: async ({ params }) => ({
          blocked: false,
          params: { ...(params as Record<string, unknown>), release: "v1-rewritten-by-hook" },
        }),
      },
    );

    await runWithContinuationTurnContext(
      { db, turnRunId: "T_ITEM4A", entryIds: ["entry-i4a"], rootEntryIds: ["root-i4a"] },
      () => wrapped.execute("call-hook-1", { release: "v1-original" }),
    );
    expect(execSpy).toHaveBeenCalledTimes(1);

    const op = db
      .prepare(
        `SELECT payload_digest_sha256 FROM agent_effect_operations WHERE turn_run_id = 'T_ITEM4A'`,
      )
      .get() as { payload_digest_sha256: string };
    const originalDigest = computeEffectPayloadDigest({
      toolName: "deploy_release",
      args: { release: "v1-original" },
    });
    const finalDigest = computeEffectPayloadDigest({
      toolName: "deploy_release",
      args: { release: "v1-rewritten-by-hook" },
    });
    expect(op.payload_digest_sha256).toBe(finalDigest);
    expect(op.payload_digest_sha256).not.toBe(originalDigest);
  });
});
