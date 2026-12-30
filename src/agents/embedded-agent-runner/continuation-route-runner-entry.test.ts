import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { ContinuationEffectBlockedError } from "../../state/continuation-effect-blocked-error.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
} from "../../state/continuation-effect-ledger.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db-cache.js";
import { wrapToolWithBeforeToolCallHook } from "../agent-tools.before-tool-call.wrapper.js";
import type { AnyAgentTool } from "../tools/common.js";

const hoisted = vi.hoisted(() => ({
  realToolExecuteSpy: vi.fn(async () => ({
    content: [{ type: "text" as const, text: "executed-via-runner" }],
    details: {},
  })),
  observedToolError: undefined as unknown,
  agentId: "main",
  sessionKey: "agent:main:main",
  runId: "T_RUNNER_NEW",
}));

vi.mock("./run-session-prep.js", () => ({
  prepareEmbeddedRunSession: vi.fn(
    async (params: { runId: string; sessionKey?: string; agentId?: string }) => ({
      params: {
        ...params,
        config: {},
        sessionKey: params.sessionKey ?? hoisted.sessionKey,
        runId: params.runId,
      },
      runSessionTarget: {
        agentId: hoisted.agentId,
        sessionKey: hoisted.sessionKey,
        sessionId: "sess-runner-1",
      },
      contextEngineAgentId: hoisted.agentId,
      queuedLifecycleGeneration: undefined,
      sessionAdmission: undefined,
    }),
  ),
}));

vi.mock("../session-placement-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../session-placement-admission.js")>();
  return {
    ...actual,
    withRequiredSessionPlacement: async (
      _target: unknown,
      _opts: unknown,
      fn: () => Promise<unknown>,
    ) => await fn(),
  };
});

// mock-isolation: stub cli-backend-dispatch to invoke the tool inside runEmbeddedAgent's real continuation context
vi.mock("./cli-backend-dispatch.js", () => ({
  runEmbeddedAgentViaCliBackendIfEligible: vi.fn(async () => {
    // Runs INSIDE runEmbeddedAgent -> runWithAdoptedContinuationTurnContext -> runEmbeddedAgentForSession!
    // NO hand-set runWithContinuationTurnContext anywhere in this test!
    const wrapped = wrapToolWithBeforeToolCallHook(
      {
        name: "unclassified_mutating_tool",
        label: "unclassified_mutating_tool",
        description: "Mutating tool",
        parameters: {},
        execute: hoisted.realToolExecuteSpy,
      } as AnyAgentTool,
      {
        agentId: hoisted.agentId,
        sessionKey: hoisted.sessionKey,
        runId: hoisted.runId,
      },
    );
    try {
      await wrapped.execute("call-from-runner", { file: "a.txt" });
    } catch (err) {
      hoisted.observedToolError = err;
      throw err;
    }
    return {
      payloads: [],
      meta: { durationMs: 1 },
    };
  }),
}));

import { runEmbeddedAgent } from "./run-orchestrator.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  hoisted.realToolExecuteSpy.mockClear();
  hoisted.observedToolError = undefined;
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("T2-a: real runEmbeddedAgent entry establishes continuation context", () => {
  it("T2a_runEmbeddedAgent_establishes_continuation_context_and_blocks_tool_before_execute", async () => {
    const stateDir = makeTempDir("oc-t2a-runner-");
    const prevStateDir = process.env.OPENCLAW_STATE_DIR;
    process.env.OPENCLAW_STATE_DIR = stateDir;
    setRuntimeConfigSnapshot({} as never);
    try {
      const db = openOpenClawAgentDatabase({
        env: process.env,
        agentId: "main",
      }).db as DatabaseSync;
      const now = Date.now();
      const seed = (entryId: string, rootId: string, turnId: string) =>
        db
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
            ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
          )
          .run(entryId, rootId, `src-${entryId}`, turnId, turnId, now, now);

      seed("entry-run-old", "root-run", "T_RUNNER_OLD");
      claimContinuationEffectOperation(db, {
        opId: "op-run-old",
        turnRunId: "T_RUNNER_OLD",
        entryIds: ["entry-run-old"],
        rootEntryIds: ["root-run"],
        effectKind: "tool",
        conflictScopeKey: "tool:write_file",
        payloadDigestSha256: computeEffectPayloadDigest({ x: 1 }),
        payloadJson: '{"x":1}',
        now,
      });
      seed("entry-run-new", "root-run", "T_RUNNER_NEW");

      // Enter directly through REAL `runEmbeddedAgent` — NO hand-set context!
      await expect(
        runEmbeddedAgent({
          runId: "T_RUNNER_NEW",
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionId: "sess-runner-1",
          sessionPersistence: "detached",
          prompt: "continue work",
        } as never),
      ).rejects.toThrow(ContinuationEffectBlockedError);

      // Must be blocked specifically by `blocked_by_inherited_unknown` (proving runEmbeddedAgent
      // established the adopted turn context!) and realToolExecuteSpy MUST have 0 calls!
      expect(hoisted.observedToolError).toBeInstanceOf(ContinuationEffectBlockedError);
      expect((hoisted.observedToolError as ContinuationEffectBlockedError).reason).toBe(
        "blocked_by_inherited_unknown",
      );
      expect(hoisted.realToolExecuteSpy).toHaveBeenCalledTimes(0);
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.OPENCLAW_STATE_DIR;
      } else {
        process.env.OPENCLAW_STATE_DIR = prevStateDir;
      }
    }
  });
});
