import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContinuationEffectBlockedError } from "../../../state/continuation-effect-blocked-error.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "../../../state/continuation-effect-ledger.js";
import { runWithContinuationTurnContext } from "../../../state/continuation-turn-context-store.js";
import { closeOpenClawAgentDatabasesForTest } from "../../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../../state/openclaw-state-db-cache.js";
import { callNativeSubagentGateway } from "./subagent-spawn-gateway.js";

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

describe("Tier 2 real route: native subagent spawn (subagent-spawn-gateway.ts)", () => {
  it("W1_native_subagent_spawn_refuses_before_gateway_dispatch", async () => {
    const stateDir = makeTempDir("oc-route-native-spawn-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();

    seedAdoption(db, "entry-old", "root-sp", "T0", now);
    claimContinuationEffectOperation(db, {
      opId: "op-old-spawn",
      turnRunId: "T0",
      entryIds: ["entry-old"],
      rootEntryIds: ["root-sp"],
      effectKind: "child_spawn",
      conflictScopeKey: "subagent:agent:main:subagent:child-0",
      payloadDigestSha256: computeEffectPayloadDigest({ child: 0 }),
      payloadJson: '{"child":0}',
      now,
    });
    seedAdoption(db, "entry-new", "root-sp", "T1", now + 10);

    const gatewayResolverSpy = vi.fn(() => {
      throw new Error("should never reach gatewayContextResolver");
    });

    await expect(
      runWithContinuationTurnContext(
        {
          db,
          turnRunId: "T1",
          entryIds: ["entry-new"],
          rootEntryIds: ["root-sp"],
        },
        () =>
          callNativeSubagentGateway(
            {
              method: "agent",
              params: {
                sessionKey: "agent:main:subagent:child-1",
                idempotencyKey: "idem-child-1",
              },
            },
            { gatewayContextResolver: gatewayResolverSpy as never } as never,
          ),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);

    expect(gatewayResolverSpy).toHaveBeenCalledTimes(0);
  });

  it("W8_native_spawn_failure_sets_barrier_and_blocks_reemission", async () => {
    const stateDir = makeTempDir("oc-route-spawn-w8-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "entry-sw8", "root-sw8", "T_SW8", now);

    const gatewayResolverSpy = vi.fn(() => {
      throw new Error("gateway rpc timeout");
    });

    // First child launch fails after claim -> sets mid-turn barrier (has_ended_unknown = 1)!
    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T_SW8", entryIds: ["entry-sw8"], rootEntryIds: ["root-sw8"] },
        () =>
          callNativeSubagentGateway(
            {
              method: "agent",
              params: {
                sessionKey: "agent:main:subagent:child-w8-1",
                idempotencyKey: "idem-w8-1",
              },
            },
            { gatewayContextResolver: gatewayResolverSpy as never } as never,
          ),
      ),
    ).rejects.toThrow();

    // Verify barrier is set (`has_ended_unknown = 1`) and re-emitted child launch is REFUSED BEFORE gatewayResolverSpy!
    const inv = db
      .prepare(
        `SELECT has_ended_unknown FROM agent_turn_effect_inventory WHERE turn_run_id = 'T_SW8'`,
      )
      .get() as { has_ended_unknown: number };
    expect(inv.has_ended_unknown).toBe(1);
    const callsAfterFirst = gatewayResolverSpy.mock.calls.length;

    await expect(
      runWithContinuationTurnContext(
        { db, turnRunId: "T_SW8", entryIds: ["entry-sw8"], rootEntryIds: ["root-sw8"] },
        () =>
          callNativeSubagentGateway(
            {
              method: "agent",
              params: {
                sessionKey: "agent:main:subagent:child-w8-2",
                idempotencyKey: "idem-w8-2",
              },
            },
            { gatewayContextResolver: gatewayResolverSpy as never } as never,
          ),
      ),
    ).rejects.toThrow(ContinuationEffectBlockedError);
    expect(gatewayResolverSpy).toHaveBeenCalledTimes(callsAfterFirst);
  });
});
