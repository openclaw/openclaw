import { renameSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { claimCronRunReceiptInDatabase } from "../cron/store/run-receipt-store.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { recordAuditEventInDatabase } from "./audit-event-store.js";
import { recordExecutionDecisionFactInDatabase } from "./execution-decision-facts.js";
import { receipt, seedExecutionContext } from "./execution-decision-facts.test-support.js";
import {
  ExecutionDecisionCursorError,
  isExecutionDecisionCursor,
} from "./execution-decision-receipts.js";
import { createExecutionIdentityAdmissionToken } from "./execution-identity-admission.js";
import { inspectExecutionIdentityRun } from "./execution-identity-context.js";
import {
  prepareExecutionIdentityContextAtAdmission,
  recordDeniedApprovalForRun,
} from "./execution-identity.test-support.js";
import {
  bindExecutionOwnerLifecycleMetadata,
  ensureExecutionOwnerLifecycleBindingSchema,
} from "./execution-owner-lifecycle-binding-store.js";

const tempDirs = useAutoCleanupTempDirTracker(afterAll);
const now = 200;
const stages = [
  { prefix: "a", owner: "operator_approvals" },
  { prefix: "m", owner: "audit_events" },
  { prefix: "g", owner: "tool-policy" },
  { prefix: "c", owner: "cron_run_receipts" },
] as const;
type Stage = (typeof stages)[number]["prefix"];
let options: { env: { OPENCLAW_STATE_DIR: string } };
let db: EngineConnection;

function inspect(decisionCursor: string, executionId = "execution-local") {
  return inspectExecutionIdentityRun(
    { executionId, decisionCursor, decisionLimit: 1 },
    { ...options, now },
  );
}

async function expectUnretained(decisionCursor: string, executionId?: string) {
  const result = inspect(decisionCursor, executionId);
  await expect(result).rejects.toBeInstanceOf(ExecutionDecisionCursorError);
  await expect(result).rejects.toThrow(
    "decision cursor is no longer retained; restart inspection without --cursor",
  );
}

beforeAll(async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("decision-cursors-") } };
  const database = openOpenClawStateDatabase(options);
  db = database.db;
  ensureExecutionOwnerLifecycleBindingSchema(db);
  for (const scope of ["local", "foreign", "sibling"]) {
    const context = prepareExecutionIdentityContextAtAdmission(
      {
        runId: scope === "sibling" ? "run-local" : `run-${scope}`,
        agentId: "main",
        ingress: { kind: "local-cli", boundary: "agent-command.local", state: "present" },
        runtime: { kind: "embedded" },
      },
      {
        ...options,
        contextId: `context-${scope}`,
        executionId: `execution-${scope}`,
        runtimeInstanceId: `runtime-${scope}`,
        now: 50,
      },
    );
    const token = createExecutionIdentityAdmissionToken(context.runId, {
      contextId: context.contextId,
      executionId: context.executionId,
      now: context.createdAt,
    });
    for (const index of [1, 2]) {
      const id = `${scope}-${index}`;
      await recordDeniedApprovalForRun(context.runId, options, `approval-${id}`, context);
      expect(
        recordAuditEventInDatabase(
          {
            sourceId: `message-${id}`,
            sourceSequence: 1,
            occurredAt: now,
            kind: "message",
            action: "message.outbound.finished",
            status: "succeeded",
            outcome: "sent",
            actorType: "agent",
            actorId: "main",
            agentId: "main",
            runId: context.runId,
            executionIdentityToken: token,
            direction: "outbound",
            channel: "qa-channel",
            conversationKind: "direct",
            resultCount: 1,
          },
          { ...options, database },
        ),
      ).toBeDefined();
      expect(
        recordExecutionDecisionFactInDatabase(
          {
            ...receipt(`generic-${id}`, now),
            contextId: context.contextId,
            executionId: context.executionId,
            runId: context.runId,
          },
          { ...options, database, now },
        ),
      ).toBe("inserted");
      db.prepare(`INSERT INTO cron_run_receipts (
        receipt_id, store_key, job_id, config_revision, agent_id, request_run_id,
        status, owner_pid, started_at_ms, finished_at_ms, cursor_id
      ) VALUES (?, 'default', ?, 'revision-1', 'main', ?, 'ok', 1, ?, ?, (SELECT COALESCE(MAX(cursor_id), 0) + 1 FROM cron_run_receipts))`).run(
        `cron-${id}`,
        `job-${id}`,
        context.runId,
        now,
        now,
      );
      expect(
        bindExecutionOwnerLifecycleMetadata({
          db,
          ownerKind: "cron",
          ownerId: "cron-" + id,
          binding: context,
        }),
      ).toBe("bound");
    }
  }
});

afterAll(async () => {
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  vi.restoreAllMocks();
});

const removeAnchor: Record<Stage, () => void> = {
  a: () => {
    db.prepare("DELETE FROM operator_approvals WHERE approval_id = ?").run("approval-local-1");
  },
  m: () => {
    db.prepare(
      "DELETE FROM audit_events WHERE sequence = (SELECT MIN(sequence) FROM audit_events)",
    ).run();
  },
  g: () => {
    db.prepare("DELETE FROM execution_decision_facts WHERE receipt_id = ?").run("generic-local-1");
  },
  c: () => {
    db.prepare("DELETE FROM cron_run_receipts WHERE receipt_id = ?").run("cron-local-1");
  },
};

describe("inspection decision cursor rejection matrix", () => {
  it.each([false, true])(
    "rejects a generic bookmark after restoring a snapshot without its table (cron receipt: %s)",
    async (hasCron) => {
      const fixture = { env: { OPENCLAW_STATE_DIR: tempDirs.make("decision-restore-") } };
      const context = seedExecutionContext(fixture);
      const database = openOpenClawStateDatabase(fixture);
      if (hasCron) {
        const handle = {
          receiptId: "prior-cron",
          storeKey: "default",
          jobId: "prior-job",
          agentId: "main",
          configRevision: "revision-1",
          ownerPid: 1,
          ownerStartTime: null,
          startedAtMs: now,
        };
        expect(
          claimCronRunReceiptInDatabase({
            database: database.db,
            handle,
            requestRunId: context.runId,
          }),
        ).toBeDefined();
        ensureExecutionOwnerLifecycleBindingSchema(database.db);
        expect(
          bindExecutionOwnerLifecycleMetadata({
            db: database.db,
            ownerKind: "cron",
            ownerId: handle.receiptId,
            binding: context,
          }),
        ).toBe("bound");
      }
      const snapshot = database.path + ".before-decisions";
      database.db.prepare("VACUUM INTO ?").run(snapshot);
      for (const id of ["first", "second"]) {
        expect(
          recordExecutionDecisionFactInDatabase(receipt(id, now), { ...fixture, database, now }),
        ).toBe("inserted");
      }
      const page = (decisionCursor?: string) =>
        inspectExecutionIdentityRun(
          { executionId: context.executionId, decisionLimit: 1, decisionCursor },
          { ...fixture, now },
        );
      const first = await page("g:0:0");
      const cursor = first.nextDecisionCursor;
      expect(first.decisions.map((row) => row.receiptId)).toEqual(["first"]);
      expect(cursor).toMatch(/^g:200:[1-9]\d*$/);
      expect((await page(cursor)).decisions.map((row) => row.receiptId)).toEqual(["second"]);

      await closeOpenClawStateDatabaseByPathAsync(database.path);
      renameSync(snapshot, database.path);
      expect(tableExists(openOpenClawStateDatabase(fixture).db, "execution_decision_facts")).toBe(
        false,
      );
      const restarted = await page();
      expect(restarted.identity).toEqual({ state: "present", context });
      expect(restarted.decisions.map((row) => row.receiptId)).toEqual([
        `${context.contextId}:admission`,
      ]);
      expect((await page("g:0:0")).decisions.map((row) => row.receiptId)).toEqual(
        hasCron ? ["cron:prior-cron"] : [],
      );
      await expect(page(cursor)).rejects.toThrow(
        "decision cursor is no longer retained; restart inspection without --cursor",
      );
    },
  );

  it.each(["t", "f"])(
    "reports well-formed retired %s cursors as no longer retained",
    async (prefix) => {
      for (const suffix of ["0:0", "1:1", "200:1", "9007199254740991:9007199254740991"]) {
        const cursor = prefix + ":" + suffix;
        expect(isExecutionDecisionCursor(cursor)).toBe(true);
        await expect(inspect(cursor)).rejects.toThrow(
          "decision cursor is no longer retained; restart inspection without --cursor",
        );
      }
      for (const suffix of [
        "-1:1",
        "1:-1",
        "1.5:1",
        "1:1.5",
        "01:1",
        "1:01",
        "9007199254740992:1",
        "1:9007199254740992",
        "1",
        "1:1:extra",
      ]) {
        const cursor = prefix + ":" + suffix;
        expect(isExecutionDecisionCursor(cursor)).toBe(false);
        await expect(inspect(cursor)).rejects.toThrow("invalid execution decision cursor");
      }
    },
  );

  it.each(stages)(
    "rejects malformed and unretained $prefix anchors through inspection",
    async ({ prefix, owner }) => {
      const first = await inspect(`${prefix}:0:0`);
      expect(first.decisions).toHaveLength(1);
      expect(first.decisions[0]?.source.owner).toBe(owner);
      const cursor = first.nextDecisionCursor;
      expect(cursor).toMatch(new RegExp(`^${prefix}:${now}:[1-9]\\d*$`));
      if (!cursor) {
        throw new Error("Expected an owner cursor with another row at the same timestamp");
      }
      const second = await inspect(cursor);
      expect(second.decisions).toHaveLength(1);
      expect(second.decisions[0]?.source.owner).toBe(owner);
      expect(second.decisions[0]?.receiptId).not.toBe(first.decisions[0]?.receiptId);

      if (prefix === "a") {
        for (const suffix of [
          "-1:1",
          "1:-1",
          "1.5:1",
          "1:1.5",
          "01:1",
          "1:01",
          "9007199254740992:1",
          "1:9007199254740992",
          "1",
          "1:1:extra",
        ]) {
          await expect(inspect(`${prefix}:${suffix}`)).rejects.toThrow(
            "invalid execution decision cursor",
          );
        }
      }
      const rowId = cursor.split(":")[2];
      for (const invalid of [
        `${prefix}:${now + 1}:${rowId}`,
        `${prefix}:${now}:9007199254740991`,
      ]) {
        await expectUnretained(invalid);
      }
      await expectUnretained(cursor, "execution-foreign");
      if (prefix === "a") {
        const sibling = await inspect(cursor, "execution-sibling");
        expect(sibling.decisions).toHaveLength(1);
        expect(sibling.decisions[0]).toMatchObject({
          contextId: "context-sibling",
          executionId: "execution-sibling",
          runId: "run-local",
          decision: {
            outcome: "unknown",
            reasonCode: "operator_approval_execution_link_mismatch",
          },
          enforcement: { coverageState: "unknown", grantRefs: [] },
          missingEvidence: ["decision.execution_link"],
        });
      } else {
        await expectUnretained(cursor, "execution-sibling");
      }
      removeAnchor[prefix]();
      await expectUnretained(cursor);
      expect((await inspect(`${prefix}:0:0`)).decisions[0]?.receiptId).toBe(
        second.decisions[0]?.receiptId,
      );
    },
  );
});
