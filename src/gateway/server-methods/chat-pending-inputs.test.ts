import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expectDefined } from "@openclaw/normalization-core";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  observeHostDataSql,
  trackSqliteStatementExecutions,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { callGatewayTool } from "../../agents/tools/gateway.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  appendTranscriptMessage,
  appendTranscriptMessages,
  bindSessionPendingInputSources,
  listSessionPendingInputs,
  listSessionPendingInputReceipts,
  patchSessionEntryCore,
  stageSessionPendingInput,
  upsertSessionEntryCore,
  loadTranscriptEvents,
  type SessionPendingInputReceipt,
} from "../../config/sessions/session-accessor.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import * as pendingReceipts from "../../config/sessions/session-pending-input-receipts.js";
import { runSessionStartupMigration } from "../../config/sessions/startup-migration-runtime.js";
import { saveCronJobsStore } from "../../cron/store.js";
import type { CronJob } from "../../cron/types.js";
import { retireSessionControllerSourceCancellation } from "../../sessions/session-controller.mailbox.js";
import { requestRpcSourceCancellation } from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../state/openclaw-agent-db-contract.js";
import { withAgentDatabaseMaintenanceLease } from "../../state/openclaw-agent-db-maintenance-lease.js";
import { migrateOpenClawAgentDatabaseForMaintenance } from "../../state/openclaw-agent-db-maintenance.js";
import { persistAgentSchemaMetadata } from "../../state/openclaw-agent-db-metadata-write.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import * as stateReads from "../../state/openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import * as userProfileList from "../../state/user-profile-list.js";
import { setAvatar } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createSessionGoalFixture } from "../session-goal.test-support.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import { createRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { historyPayload, historyRpc } from "./chat-history-fixture.test-support.js";
import { requestHistory } from "./chat-history-fixtures.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { createChatMetadataHarness } from "./chat-metadata-runtime.test-support.js";
import * as pendingHistory from "./chat-pending-inputs.js";
import { captureRpcTargetForTest } from "./rpc-source-fixtures.test-support.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

async function createScope(name: string, sessionId = name) {
  await captureRuntimeConfigAsyncReader()();
  const scope = { agentId: "main", sessionKey: `agent:main:${name}`, sessionId };
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
  return scope;
}

function queueSource(
  scope: Awaited<ReturnType<typeof createScope>>,
  runId: string,
  overrides: Partial<Parameters<typeof createRpcSourceForTest>[1]> = {},
) {
  const source = createRpcSourceForTest(
    {},
    {
      ...scope,
      runId,
      storeScope: captureRpcTargetForTest(scope).storeScope,
      phase: "waiting",
      ...overrides,
    },
  );
  rpcSourceTesting.set(runId, source);
  return source;
}

function pendingInputs(scope: Parameters<typeof stageSessionPendingInput>[0]) {
  const receipts: SessionPendingInputReceipt[] = [];
  return {
    receipts,
    async stage(
      runId: string,
      message: Partial<Parameters<typeof stageSessionPendingInput>[1]["message"]> = {},
    ) {
      const idempotencyKey = `${runId}:user`;
      const receipt = expectDefined(
        await stageSessionPendingInput(scope, {
          runId,
          assertCurrent: () => {},
          message: { role: "user", content: runId, timestamp: 1, idempotencyKey, ...message },
        }),
        "pending input receipt",
      );
      receipts.push(receipt);
      return receipt;
    },
    async [Symbol.asyncDispose]() {
      for (const receipt of receipts) {
        receipt.finish("interrupted", "failed");
        await receipt.settled?.();
      }
    },
  };
}

async function read(
  context: GatewayRequestContext,
  params: Record<string, unknown>,
  method: "chat.history" | "chat.startup" | "chat.message.get" = "chat.history",
  client: GatewayClient | null = null,
) {
  return historyPayload(await historyRpc(context, "")(method, params, { client }));
}

function queueObservationClient(optIn: boolean) {
  const client = sharingPolicyClient({});
  client.connect.caps = ["chat-queue-status", ...(optIn ? ["chat-history-queue-observation"] : [])];
  return client;
}

describe("pending input read boundary", () => {
  it("skips pending inputs when startup expires during metadata preparation", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { sessionKey } = await createScope("expired-startup");
      const context = await createHistoryReadContext();
      const deadline = new AbortController();
      const expired = new Error("startup expired");
      context.readChatStartupProjection = async () => {
        deadline.abort(expired);
        return undefined;
      };
      using pending = vi.spyOn(pendingHistory, "readChatPendingInputs");
      const request = requestHistory(
        "chat.startup",
        { sessionKey },
        context,
        null,
        undefined,
        false,
        deadline.signal,
      );
      await expect(request).rejects.toBe(expired);
      expect(pending).not.toHaveBeenCalled();
    }));

  it("skips automation name and receipt queries when startup expires during the pending input read", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const scope = await createScope("expired-pending-inputs");
      const cronStorePath = state.statePath("cron", "jobs.json");
      await saveCronJobsStore(cronStorePath, {
        version: 1,
        jobs: [
          {
            id: "report",
            name: "Selected automation",
            enabled: false,
            createdAtMs: 1,
            updatedAtMs: 1,
            schedule: { kind: "every", everyMs: 60_000 },
            sessionTarget: "isolated",
            wakeMode: "next-heartbeat",
            payload: { kind: "agentTurn", message: "Check the queue." },
            state: {},
          },
        ],
      });
      const context = await createHistoryReadContext({ cronStorePath });
      await using inputs = pendingInputs(scope);
      const receipt = await inputs.stage("queued");
      await receipt.run(() => appendTranscriptMessage(scope, { message: receipt.message }));
      await inputs.stage("automation", {
        provenance: {
          kind: "inter_session",
          sourceTool: "sessions_send",
          sourceSessionKey: "agent:main:cron:report:run:finished",
        },
      });
      const deadline = new AbortController();
      const expired = new Error("startup expired");
      const listPending = listSessionPendingInputs;
      using pending = vi
        .spyOn(sessionAccessor, "listSessionPendingInputs")
        .mockImplementationOnce(async (...args) => {
          const page = await listPending(...args);
          deadline.abort(expired);
          return page;
        });
      using receipts = vi.spyOn(pendingReceipts, "readSessionPendingInputReceiptsInWorker");
      using stateRead = vi.spyOn(stateReads, "executeExistingOpenClawStateRead");
      const nameReads = () =>
        stateRead.mock.calls.filter(([, command]) => command.type === "cron.jobNames");
      const params = { sessionKey: scope.sessionKey, inputRunIds: ["queued"] };
      const request = requestHistory(
        "chat.startup",
        params,
        context,
        null,
        undefined,
        false,
        deadline.signal,
      );
      const [result] = await Promise.allSettled([request]);
      expect(pending).toHaveBeenCalledTimes(1);
      expect(receipts).not.toHaveBeenCalled();
      expect(nameReads()).toHaveLength(0);
      expect(result).toEqual({ status: "rejected", reason: expired });

      const retry = await read(context, params);
      expect(retry.inputReceipts).toEqual([
        { runId: "queued", state: "consumed", consumedByEventId: receipt.inputId },
      ]);
      expect(receipts).toHaveBeenCalledTimes(1);
      expect(nameReads()).toHaveLength(1);
      expect(retry.pendingInputs).toMatchObject({
        total: 1,
        items: [
          { message: { role: "assistant", senderSession: { label: "Selected automation" } } },
        ],
      });
    }));

  it.each([false, true])("pairs terminal history and the queue with opt-in=%s", (optIn) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("paired-terminal-queue");
      await patchSessionEntryCore(scope, () => ({ status: "done", lastRunId: "previous-run" }));
      await using inputs = pendingInputs(scope);
      const context = await createHistoryReadContext();
      const rendezvous = vi.fn(async () => undefined);
      context.readChatStartupProjection = rendezvous.mockImplementationOnce(async () => {
        await inputs.stage("followup");
        await appendTranscriptMessage(scope, { message: { role: "assistant", content: "Done" } });
        await patchSessionEntryCore(scope, () => ({ status: "done", lastRunId: "in-flight" }));
        return undefined;
      });
      const payload = await read(
        context,
        { sessionKey: scope.sessionKey },
        "chat.history",
        queueObservationClient(optIn),
      );
      expect(rendezvous).toHaveBeenCalledTimes(2);
      expect(payload).toMatchObject({
        messages: [{ role: "assistant", content: "Done" }],
        sessionInfo: { status: "done", lastRunId: "in-flight" },
        pendingInputs: { total: 1, items: [{ runId: "followup", state: "queued" }] },
      });
    }),
  );

  it.each([
    { page: "full", transitions: 1 },
    { page: "delta", transitions: 1 },
    { page: "full", transitions: 2 },
  ])("keeps $page history consistent (run changes = $transitions)", ({ page, transitions }) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("stale-terminal-queue");
      const context = await createHistoryReadContext();
      const request = historyRpc(context, scope.sessionKey);
      const client = queueObservationClient(page === "delta");
      await using inputs = pendingInputs(scope);
      await appendTranscriptMessage(scope, { message: { role: "user", content: "First turn" } });
      const params =
        page === "delta"
          ? { cursor: historyPayload(await request("chat.history", {}, { client })).deltaCursor }
          : {};
      const readPendingInputs = pendingHistory.readChatPendingInputs;
      using barrier = vi.spyOn(pendingHistory, "readChatPendingInputs");
      for (let run = 1; run <= transitions; run++) {
        barrier.mockImplementationOnce(async (...args) => {
          const pending = await readPendingInputs(...args);
          await inputs.stage(`followup-${run}`);
          await appendTranscriptMessage(scope, {
            message: { role: "assistant", content: `Finished turn ${run}` },
          });
          await patchSessionEntryCore(scope, () => ({ status: "done", lastRunId: `run-${run}` }));
          return pending;
        });
      }
      const response = await request("chat.history", params, { client });
      if (transitions === 2) {
        expect(response).toHaveBeenCalledExactlyOnceWith(
          false,
          undefined,
          expect.objectContaining({ code: "UNAVAILABLE", retryable: true }),
        );
      } else {
        const reply = expect.objectContaining({ content: "Finished turn 1" });
        expect(historyPayload(response)).toMatchObject({
          ...(page === "delta"
            ? { kind: "delta", messages: [{ message: reply }] }
            : { messages: expect.arrayContaining([reply]) }),
          sessionInfo: { status: "done", lastRunId: "run-1" },
          pendingInputs: { items: [{ runId: "followup-1", state: "queued" }] },
        });
      }
    }),
  );

  it("preserves the legacy pending shape and revision without the new capability", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("legacy-queue-observation");
      await appendTranscriptMessage(scope, { message: { role: "user", content: "Hello" } });
      const context = await createHistoryReadContext();
      const legacyPage = { items: [], total: 0, queuedCount: 0 };
      const call = (optIn: boolean, options: Record<string, unknown> = {}) =>
        read(
          context,
          { sessionKey: scope.sessionKey, knownState: {}, ...options },
          "chat.startup",
          queueObservationClient(optIn),
        );
      const legacy = await call(false);
      expect(legacy.pendingInputs).toEqual(legacyPage);
      expect(legacy.stateRevision).toMatchObject({
        pendingInputs: sha256StableValue(legacyPage).digest,
      });
      const modern = await call(true, {
        cursor: legacy.deltaCursor,
        knownState: legacy.stateRevision,
      });
      expect(modern).toMatchObject({
        kind: "delta",
        pendingInputs: { ...legacyPage, hasQueuedInput: false },
      });
      const warmLegacy = await call(false, {
        cursor: legacy.deltaCursor,
        knownState: legacy.stateRevision,
      });
      expect(warmLegacy).toMatchObject({ kind: "delta" });
      expect(warmLegacy.pendingInputs).toBeUndefined();
    }));

  it.each(["durable", "incognito", "plugin"])(
    "reports %s queued work outside the displayed history page",
    (backend) =>
      withOpenClawTestState({ scenario: "minimal" }, async () => {
        const scope = await createScope(
          backend === "incognito" ? "dashboard:incognito-off-page-queue" : "off-page-queue",
          "off-page-queue",
        );
        await patchSessionEntryCore(scope, () => ({
          status: "done",
          lastRunId: "prior-run",
          updatedAt: Date.now(),
        }));
        await using inputs = pendingInputs(scope);
        const older = await inputs.stage("older");
        const newer = await inputs.stage("newer");
        newer.finish("cancelled", "failed");
        await newer.settled?.();
        const context = await createHistoryReadContext();
        const { agentId, sessionKey } = scope;
        const params = { sessionKey, limit: 1 };
        const page = (method: "chat.history" | "chat.startup" = "chat.history") =>
          backend === "plugin"
            ? withGatewayToolCallerIdentity(
                { agentId, sessionKey, gatewayContextResolver: () => context },
                () => callGatewayTool(method, {}, params),
              )
            : read(context, params, method, queueObservationClient(true));
        const displayed = {
          total: 2,
          queuedCount: 0,
          items: [{ id: newer.inputId, state: "cancelled" }],
        };
        expect((await page()).pendingInputs).toMatchObject({ ...displayed, hasQueuedInput: true });
        if (backend === "plugin") {
          expect((await page("chat.startup")).pendingInputs).not.toHaveProperty("hasQueuedInput");
        }
        older.finish("cancelled", "failed");
        await older.settled?.();
        expect((await page()).pendingInputs).toMatchObject({ ...displayed, hasQueuedInput: false });
      }),
  );

  it("omits retained startup state while delivering changed pending inputs and session metadata", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("warm-metadata");
      await upsertSessionEntryCore(scope, {
        displayName: "Synthetic warm conversation",
        goal: createSessionGoalFixture(
          "warm-goal",
          "Review the synthetic project and its pending followups. ".repeat(30),
          { status: "complete" },
        ),
      });
      await appendTranscriptMessages(scope, {
        messages: Array.from({ length: 820 }, (_, index) => ({
          message: { role: index % 2 ? "assistant" : "user", content: `Message ${index}` },
        })),
      });
      const context = await createHistoryReadContext();
      const metadata = createChatMetadataHarness();
      onTestFinished(metadata.runtime.stop);
      const commands = Array.from({ length: 150 }, (_, index) => ({
        name: `synthetic_command_${index}`,
        description: "Synthetic skill or plugin command description. ".repeat(6),
        source: index % 2 ? ("skill" as const) : ("plugin" as const),
        scope: "text" as const,
        acceptsArgs: true,
      }));
      metadata.buildCommands.mockResolvedValue({ commands });
      await metadata.refresh();
      await metadata.read();
      context.readChatStartupProjection = metadata.runtime.readStartup;
      const call = (params: Record<string, unknown> = {}) =>
        read(
          context,
          { sessionKey: scope.sessionKey, limit: 80, knownState: {}, ...params },
          "chat.startup",
        );
      await using inputs = pendingInputs(scope);
      for (const runId of [
        "followup",
        ...Array.from({ length: 7 }, (_, index) => `queued-${index}`),
      ]) {
        await inputs.stage(runId, {
          content: "Synthetic pending project instructions. ".repeat(780),
          __openclaw: {
            media: [{ url: "media://inbound/fixture.txt", fileName: "fixture.txt", kind: "file" }],
          },
        });
      }
      const first = await call();
      expect(first.metadata).toMatchObject({ commands });
      const legacy = await call({ cursor: first.deltaCursor, knownState: undefined });
      expect(legacy).toMatchObject({ kind: "delta", messages: [], pendingInputs: { total: 8 } });
      expect(Buffer.byteLength(JSON.stringify(legacy))).toBeGreaterThan(60_000);
      const warm = await call({ cursor: first.deltaCursor, knownState: first.stateRevision });
      expect(warm).toMatchObject({
        kind: "delta",
        messages: [],
        stateRevision: first.stateRevision,
      });
      expect([warm.pendingInputs, warm.sessionInfo]).toEqual([undefined, undefined]);
      expect(warm.sessionInfoSnapshotAt).toBeTypeOf("number");
      expect(asOptionalRecord(warm.metadata)?.commands).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(warm))).toBeLessThan(2_500);

      metadata.setSkillsVersion(2);
      metadata.buildCommands.mockResolvedValue({
        commands: [{ ...expectDefined(commands[0], "command"), name: "replacement_skill" }],
      });
      await metadata.refresh();
      await metadata.read();
      const refreshed = await call({ cursor: warm.deltaCursor, knownState: warm.stateRevision });
      expect(refreshed.metadata).toMatchObject({ commands: [{ name: "replacement_skill" }] });
      expect(refreshed.stateRevision).not.toEqual(warm.stateRevision);

      const source = queueSource(scope, "followup");
      const queued = await call({ cursor: warm.deltaCursor, knownState: warm.stateRevision });
      expect(queued.pendingInputs).toMatchObject({
        queuedCount: 1,
        items: expect.arrayContaining([
          expect.objectContaining({ runId: "followup", queued: true }),
        ]),
      });
      expect(queued.sessionInfo).toMatchObject({
        hasActiveRun: true,
        activeRunIds: ["followup"],
        status: "queued",
      });
      requestRpcSourceCancellation(source, undefined);
      for (const receipt of inputs.receipts) {
        await receipt.run(() => appendTranscriptMessage(scope, { message: receipt.message }));
      }
      const consumed = await call({ cursor: queued.deltaCursor, knownState: queued.stateRevision });
      expect(consumed.pendingInputs).toMatchObject({ items: [], total: 0, queuedCount: 0 });
      expect(consumed.messages).toHaveLength(8);
      await upsertSessionEntryCore(scope, { displayName: "Renamed synthetic conversation" });
      const renamed = await call({
        cursor: consumed.deltaCursor,
        knownState: consumed.stateRevision,
      });
      expect(renamed.sessionInfo).toMatchObject({ displayName: "Renamed synthetic conversation" });
      expect(renamed.pendingInputs).toBeUndefined();
      const full = await call({ knownState: renamed.stateRevision });
      expect(full.pendingInputs).toMatchObject({ items: [], total: 0 });
      expect(full.sessionInfo).toBeDefined();
      expect(await call({ cursor: "invalid", knownState: renamed.stateRevision })).toEqual({
        kind: "reset",
      });
    }));

  it("prepares automation names once per pending page from the Gateway's selected partition", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const scope = await createScope("pending-automation");
      const job: CronJob = {
        id: "report",
        name: "Wrong partition",
        enabled: false,
        createdAtMs: 1,
        updatedAtMs: 1,
        schedule: { kind: "every", everyMs: 60_000 },
        sessionTarget: "isolated",
        wakeMode: "next-heartbeat",
        payload: { kind: "agentTurn", message: "Check the queue." },
        state: {},
      };
      await saveCronJobsStore(state.statePath("cron", "jobs.json"), { version: 1, jobs: [job] });
      const cronStorePath = state.statePath("selected-cron", "jobs.json");
      const context = await createHistoryReadContext({ cronStorePath });
      await using inputs = pendingInputs(scope);
      const { receipts } = inputs;
      for (let index = 0; index < 20; index += 1) {
        await inputs.stage(`automation-${index}`, {
          content: "The queue is clear.",
          provenance: {
            kind: "inter_session",
            sourceTool: "sessions_send",
            sourceSessionKey: "agent:main:cron:report:run:finished",
          },
        });
      }
      for (const name of ["Selected automation", "Renamed automation", undefined]) {
        await saveCronJobsStore(cronStorePath, {
          version: 1,
          jobs: name ? [{ ...job, name }] : [],
        });
        const counter = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(openOpenClawStateDatabase().db),
          ["names", "selection"],
          (sql) =>
            /\bfrom\s+"?cron_jobs"?\b/iu.test(sql)
              ? "names"
              : sql.includes('"config_machine_state"')
                ? "selection"
                : null,
        );
        try {
          const expectedMessage = {
            role: "assistant",
            senderSession: expect.objectContaining({ label: name ?? "Automation" }),
          };
          const page = await read(context, { sessionKey: scope.sessionKey });
          expect(counter.counts).toEqual({ names: 0, selection: 0 });
          expect(page.pendingInputs).toMatchObject({
            total: 20,
            items: Array.from({ length: 20 }, () => ({ message: expectedMessage })),
          });
          const message = await read(
            context,
            {
              sessionKey: scope.sessionKey,
              messageId: `pending:${expectDefined(receipts[0], "first automation receipt").inputId}`,
            },
            "chat.message.get",
          );
          expect(message).toEqual({ ok: true, message: expect.objectContaining(expectedMessage) });
          expect(counter.counts).toEqual({ names: 0, selection: 0 });
        } finally {
          counter.restore();
        }
      }
    }));

  it("projects pending input acceptance times with fresh page-scoped sender displays", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("pending-display-time");
      const profile = ensureProfileForEmail("pending-sender@example.test");
      await using inputs = pendingInputs(scope);
      const { receipts } = inputs;
      const readDisplay = vi.spyOn(userProfileList, "getResidentUserProfileDisplay");
      try {
        for (let index = 0; index < 20; index += 1) {
          await inputs.stage(`pending-display-run-${index}`, {
            content: `Pending input ${index}`,
            timestamp: 1_000 + index,
            __openclaw: {
              senderIdentity: { type: "profile", id: profile.id },
              senderName: "Historical sender",
            },
          });
        }
        const storedInputs = await listSessionPendingInputs(scope);
        const acceptanceTimes = new Map(
          storedInputs.items.map((input) => [input.id, input.acceptedAt]),
        );
        const context = await createHistoryReadContext();
        for (const [index, overrides] of [
          {},
          { sessionId: "another-session" },
          { agentId: "another-agent" },
          {},
          {},
          {},
        ].entries()) {
          const runId = index === 5 ? "external-run-".repeat(30) : `pending-display-run-${index}`;
          const ref = queueSource(scope, runId, overrides);
          if (index === 3) {
            retireSessionControllerSourceCancellation(ref.input);
          } else if (index === 4) {
            requestRpcSourceCancellation(ref, undefined);
          }
        }
        const readPage = async () => {
          readDisplay.mockClear();
          const page = await read(context, { sessionKey: scope.sessionKey });
          const pending = expectDefined(asOptionalRecord(page.pendingInputs), "pending inputs");
          expect(pending).toMatchObject({ total: 20, queuedCount: 2 });
          expect(readDisplay.mock.calls.filter(([id]) => id === profile.id)).toHaveLength(1);
          return pending.items as Array<Record<string, unknown>>;
        };
        const initial = await readPage();
        expect(initial.filter((item) => item.queued).map((item) => item.runId)).toEqual([
          "pending-display-run-0",
          "pending-display-run-1",
        ]);
        expect(initial).toMatchObject(
          receipts.map((receipt, index) => {
            const acceptedAt = expectDefined(
              acceptanceTimes.get(receipt.inputId),
              "stored acceptance time",
            );
            expect(acceptedAt).not.toBe(1_000 + index);
            return {
              id: receipt.inputId,
              acceptedAt,
              message: {
                content: `Pending input ${index}`,
                timestamp: acceptedAt,
                __openclaw: {
                  senderIdentity: { type: "profile", id: profile.id },
                  senderName: "Historical sender",
                  senderProfileAvatarUrl: expect.stringContaining(profile.id),
                },
              },
            };
          }),
        );
        const initialBytes = JSON.stringify(initial);
        expect(initialBytes).not.toContain("idempotencyKey");
        expect(setAvatar(profile.id, Buffer.from("updated avatar"), "image/png").ok).toBe(true);
        const updated = await readPage();
        const avatar = (items: typeof initial) =>
          asOptionalRecord(asOptionalRecord(items[0]?.message)?.["__openclaw"])
            ?.senderProfileAvatarUrl;
        const updatedAvatar = avatar(updated);
        expect(updatedAvatar).not.toBe(avatar(initial));
        const expected = structuredClone(initial);
        for (const item of expected) {
          const metadata = expectDefined(
            asOptionalRecord(asOptionalRecord(item.message)?.["__openclaw"]),
            "sender metadata",
          );
          metadata.senderProfileAvatarUrl = updatedAvatar;
        }
        expect(updated).toEqual(expected);
        expect(JSON.stringify(initial)).toBe(initialBytes);
      } finally {
        readDisplay.mockRestore();
      }
    }));

  it("keeps cancelled input readable and sanitized without changing the transcript or crossing a reset", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("accepted", "accepted-session");
      await using inputs = pendingInputs(scope);
      const receipt = await inputs.stage("r".repeat(300), {
        content: "Accepted input ".repeat(2000),
        idempotencyKey: "queued:user",
        __openclaw: {
          media: [
            {
              kind: "image",
              data: "synthetic-inline-payload",
              url: "https://example.test/image?credential=synthetic",
            },
          ],
        },
      });
      receipt.finish("cancelled", "failed");
      await receipt.settled?.();
      const page = await pendingHistory.readChatPendingInputs(scope, { limit: 1, maxChars: 50 });
      const displayId = `pending:${receipt.inputId}`;
      expect(page).toMatchObject({
        total: 1,
        items: [
          { state: "cancelled", message: { __openclaw: { id: displayId, truncated: true } } },
        ],
      });
      expect(page.items[0]).not.toHaveProperty("runId");
      expect(JSON.stringify(page)).not.toMatch(/synthetic-inline-payload|credential=/);
      expect(await loadTranscriptEvents(scope)).toEqual([]);
      const context = await createHistoryReadContext();
      const lookup = () =>
        read(context, { sessionKey: scope.sessionKey, messageId: displayId }, "chat.message.get");
      const sql = observeHostDataSql();
      let message: Awaited<ReturnType<typeof read>>;
      try {
        message = await lookup();
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
      expect(message).toMatchObject({ ok: true, message: { content: receipt.message.content } });
      await upsertSessionEntryCore(scope, { sessionId: "replacement-session", updatedAt: 2 });
      expect(await lookup()).toEqual({ ok: false, unavailableReason: "not_found" });
    }));

  it("projects a version 42 stopped input with its canonical user-stop cause after startup admission", () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const scope = await createScope("legacy-stopped-input");
      await using inputs = pendingInputs(scope);
      const receipt = await inputs.stage("legacy-stopped-run");
      receipt.finish("cancelled", "failed");
      await receipt.settled?.();
      const options = { agentId: scope.agentId };
      const filename = openOpenClawAgentDatabase(options).path;
      const legacyMessage = JSON.stringify({
        ...receipt.message,
        __openclaw: { pendingInputCancelledByUser: true },
      });
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      fs.copyFileSync(filename, `${filename}.previous`);
      fs.renameSync(`${filename}.previous`, filename);
      {
        using old = new DatabaseSync(filename);
        old.exec(`
          ALTER TABLE session_members DROP COLUMN access;
          ALTER TABLE session_pending_inputs DROP COLUMN end_cause;
          ALTER TABLE session_pending_inputs DROP COLUMN origin_source_json;
          PRAGMA user_version = 42;
        `);
        persistAgentSchemaMetadata(old, scope.agentId, 42);
        old
          .prepare("UPDATE session_pending_inputs SET message_json = ? WHERE input_id = ?")
          .run(legacyMessage, receipt.inputId);
      }
      await withAgentDatabaseMaintenanceLease({ env: state.env }, (maintenance) =>
        migrateOpenClawAgentDatabaseForMaintenance(
          { agentId: scope.agentId, env: state.env, pathname: filename },
          maintenance,
        ),
      );
      await runSessionStartupMigration({
        cfg: { session: { store: filename } },
        env: state.env,
        agentIds: new Set(["main"]),
        log: { info: vi.fn(), warn: vi.fn() },
      });
      const admitted = openOpenClawAgentDatabase(options).db;
      expect(admitted.prepare("PRAGMA user_version").get()).toEqual({
        user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
      });
      expect(
        admitted.prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'").get(),
      ).toEqual({ schema_version: OPENCLAW_AGENT_SCHEMA_VERSION });
      expect(
        admitted
          .prepare("SELECT message_json FROM session_pending_inputs WHERE input_id = ?")
          .get(receipt.inputId),
      ).toEqual({ message_json: legacyMessage });
      expect(
        await pendingHistory.readChatPendingInputs(scope, { limit: 20, maxChars: 1_000 }),
      ).toMatchObject({
        total: 1,
        items: [
          {
            id: receipt.inputId,
            state: "cancelled",
            endCause: "user-stop",
            message: { content: "legacy-stopped-run" },
          },
        ],
      });
    }));

  it("reports a held command result without its command or output", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("held-results", "held-session");
      await using inputs = pendingInputs(scope);
      const stage = async (
        sourceTool: string,
        endCause: Parameters<Awaited<ReturnType<typeof inputs.stage>>["finish"]>[1] | undefined,
      ) => {
        const receipt = await inputs.stage(`${sourceTool}-${endCause ?? "waiting"}`, {
          content: "Exec completed (SECRET_COMMAND, code 0) :: SECRET_OUTPUT",
          provenance: { kind: "internal_system", sourceTool },
        });
        if (endCause) {
          receipt.finish("cancelled", endCause);
          await receipt.settled?.();
        }
        return receipt.inputId;
      };
      const held = [await stage("exec", "revoked"), await stage("exec", "policy-refused")];
      const hidden = [
        await stage("exec", "restart-unrecoverable"),
        await stage("exec", "user-stop"),
        await stage("exec", "reset"),
        await stage("exec", "failed"),
        await stage("exec", undefined),
        await stage("restart", "revoked"),
        await stage("cron_failure_repair", "revoked"),
        await stage("tool_handoff", "revoked"),
      ];
      const context = await createHistoryReadContext();
      const history = await read(context, { sessionKey: scope.sessionKey }, "chat.history");
      expect(history).toMatchObject({ pendingInputs: { total: held.length + hidden.length } });
      const { items } = (
        history as { pendingInputs: { items: { id: string; endCause?: string }[] } }
      ).pendingInputs;
      expect(new Map(items.map(({ id, endCause }) => [id, endCause]))).toEqual(
        new Map([
          [held[0], "revoked"],
          [held[1], "policy-refused"],
        ]),
      );
      expect(JSON.stringify(history)).not.toContain("SECRET_");
      const [id] = held;
      expect(
        JSON.stringify(
          await read(
            context,
            { sessionKey: scope.sessionKey, messageId: `pending:${id}` },
            "chat.message.get",
          ),
        ),
      ).not.toContain("SECRET_");
    }));

  it("does not reveal an input hidden by the canonical history visibility policy", () =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("hidden-input", "hidden-session");
      await using inputs = pendingInputs(scope);
      const receipt = await inputs.stage("hidden-run", {
        display: false,
        content: "Internal continuation",
        idempotencyKey: "hidden:user",
      });
      expect(
        await pendingHistory.readChatPendingInputs(scope, {
          limit: 20,
          maxChars: 100,
          queuedRunIds: new Set(["hidden-run"]),
        }),
      ).toMatchObject({ items: [], queuedCount: 0 });
      const message = await read(
        await createHistoryReadContext(),
        {
          sessionKey: scope.sessionKey,
          messageId: `pending:${receipt.inputId}`,
        },
        "chat.message.get",
      );
      expect(message).toEqual({ ok: false, unavailableReason: "not_visible" });
    }));
});

it.each(["chat.history", "chat.startup"] as const)(
  "%s returns only requested current-session receipts in pages and empty deltas",
  (method) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const scope = await createScope("collected");
      const context = await createHistoryReadContext();
      const call = (params: Record<string, unknown> = {}) =>
        read(context, { sessionKey: scope.sessionKey, ...params }, method);
      await using inputs = pendingInputs(scope);
      const direct = await inputs.stage("direct", { content: "Direct input outside the page" });
      await direct.run(() => appendTranscriptMessage(scope, { message: direct.message }));
      const sources = [];
      for (const runId of ["source-a", "source-b"]) {
        sources.push(await inputs.stage(runId));
      }
      const aggregate = expectDefined(
        bindSessionPendingInputSources(sources, {
          role: "user",
          content: "Collected inputs",
          timestamp: 2,
          idempotencyKey: "collect:batch",
        }),
        "aggregate receipt",
      );
      const retained = [];
      inputs.receipts.unshift(aggregate);
      await aggregate.run(() => appendTranscriptMessage(scope, { message: aggregate.message }));
      await appendTranscriptMessage(scope, {
        message: { role: "assistant", content: "Later reply" },
      });
      const inputRunIds = ["source-a", "direct", "missing"];
      const page = await call({ inputRunIds, limit: 1 });
      const expected = [
        { runId: "source-a", state: "consumed", consumedByEventId: aggregate.inputId },
        { runId: "direct", state: "consumed", consumedByEventId: direct.inputId },
      ];
      expect([page.inputReceipts, page.inputConsumptions, page.pendingInputs]).toEqual([
        expected,
        [
          { runId: "source-a", consumedByEventId: aggregate.inputId },
          { runId: "direct", consumedByEventId: direct.inputId },
        ],
        { items: [], total: 0, queuedCount: 0 },
      ]);
      expect(JSON.stringify(page.messages)).not.toContain("Collected inputs");
      expect(JSON.stringify(page.messages)).not.toContain("Direct input outside the page");
      expect(
        await listSessionPendingInputReceipts(
          { ...scope, sessionKey: "agent:main:other" },
          { runIds: ["direct"] },
        ),
      ).toEqual([]);
      const delta = await call({ inputRunIds, cursor: page.deltaCursor });
      expect(delta).toMatchObject({ kind: "delta", messages: [], inputReceipts: expected });
      for (let index = 0; index < 21; index += 1) {
        retained.push(await inputs.stage(`retained-${index}`, { timestamp: index + 3 }));
      }
      const retainedSource = queueSource(scope, "retained-0");
      const retainedPage = await call({ inputRunIds: ["retained-0", "retained-1"], limit: 1 });
      expect([retainedPage.inputReceipts, retainedPage.inputConsumptions]).toEqual([
        [
          { runId: "retained-0", state: "pending", queued: true },
          { runId: "retained-1", state: "pending" },
        ],
        [],
      ]);
      expect(retainedPage.pendingInputs).toMatchObject({
        total: 21,
        queuedCount: 1,
        items: [{ runId: "retained-20" }],
      });
      await appendTranscriptMessage(scope, {
        eventId: "receipt-delta-message",
        message: { role: "assistant", content: "Receipt delta" },
      });
      const receiptClient = queueObservationClient(true);
      const receiptParams = {
        sessionKey: scope.sessionKey,
        cursor: retainedPage.deltaCursor,
        limit: 1,
        inputRunIds: ["retained-0", "retained-1"],
      };
      const fullDelta = await read(context, receiptParams, method, receiptClient);
      receiptClient.connect.caps?.push(GATEWAY_CLIENT_CAPS.CHAT_HISTORY_COMPACT_DELTA);
      const compactDelta = await read(context, receiptParams, method, receiptClient);
      expect(compactDelta).toMatchObject({
        kind: "delta",
        messages: [{ messageId: "receipt-delta-message" }],
        inputReceipts: retainedPage.inputReceipts,
        inputConsumptions: retainedPage.inputConsumptions,
        pendingInputs: retainedPage.pendingInputs,
      });
      expect(compactDelta.inputReceipts).toEqual(fullDelta.inputReceipts);
      expect(compactDelta.inputConsumptions).toEqual(fullDelta.inputConsumptions);
      expect(compactDelta.pendingInputs).toEqual(fullDelta.pendingInputs);
      expect(requestRpcSourceCancellation(retainedSource, undefined)).toBe(true);
      retained[0]?.finish("cancelled", "failed");
      await retained[0]?.settled?.();
      const cancelledPage = await call({ inputRunIds: ["retained-0"], limit: 1 });
      expect(cancelledPage.pendingInputs).toMatchObject({ queuedCount: 0 });
      expect(cancelledPage.inputReceipts).toEqual([
        { runId: "retained-0", state: "pending", cancelled: true },
      ]);
      const anchor = await call({
        inputRunIds,
        messageId: aggregate.inputId,
        sessionId: scope.sessionId,
      });
      expect(anchor.inputReceipts).toEqual([]);
      await upsertSessionEntryCore(scope, { sessionId: "replacement", updatedAt: 2 });
      expect((await call({ inputRunIds })).inputReceipts).toEqual([]);
    }),
);
