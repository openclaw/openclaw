import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getInternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "../state/continuation-effect-ledger.js";
import {
  ContinuationEffectBlockedError,
  runWithAdoptedContinuationTurnContext,
  runWithContinuationTurnContext,
} from "../state/continuation-turn-context.js";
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
        if (prep.kind === "deferred") {
          try {
            return await prep.execute();
          } finally {
            prep.dispose();
          }
        }
        if (prep.kind === "immediate" && prep.outcome.kind === "error") {
          throw prep.outcome.error;
        }
        return prep;
      },
    ).catch((err) => err);
    expect(prepared).toBeInstanceOf(ContinuationEffectBlockedError);
    expect(realExecuteSpy).toHaveBeenCalledTimes(0);

    // 3. Proven read-only tool (`read_file`) bypasses the ledger and executes normally (call count === 1)
    const readSpy = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "contents" }],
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
});
