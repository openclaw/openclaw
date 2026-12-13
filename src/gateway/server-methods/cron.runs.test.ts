import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  deleteSessionEntryLifecycle,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { applySessionEntryCanonicalReplacements } from "../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveCronJobConfigRevision } from "../../cron/config-revision.js";
import { cronRunLogEntryToDetail } from "../../cron/run-history-detail.js";
import type { CronRunLogEntry } from "../../cron/run-log-types.js";
import { scriptEvidenceDefinition } from "../../cron/script-offer.js";
import type { CronService } from "../../cron/service.js";
import { loadCronStore, saveCronStore } from "../../cron/store.js";
import { cronStoreKey } from "../../cron/store/key.js";
import * as cronHistoryStore from "../../cron/store/read-only.js";
import type { CronRunHistoryWrite } from "../../cron/store/run-history.types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureUserProfilesSchema } from "../../state/user-profiles-schema.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import {
  roleClient,
  rolePolicyConfig,
  sharingPolicyClient,
} from "../session-sharing.test-utils.js";
import {
  callCron as invokeCron,
  createReadService,
  createHistoryJob,
  historyRecord,
  persistRuns,
} from "./cron-read.test-support.js";
import {
  createCronCallerClient,
  expectCronReply as expectReply,
  expectCronFailure as expectError,
} from "./cron.validation.test-support.js";
import {
  disposeSessionReadContexts,
  initializeSessionReadContext,
} from "./sessions-read-cache.test-support.js";
import type { GatewayClient, RespondFn } from "./types.js";

function expectNotFound(respond: ReturnType<typeof vi.fn<RespondFn>>, jobId: string) {
  expectError(respond, expect.objectContaining({ details: { code: "CRON_JOB_NOT_FOUND", jobId } }));
}

function makeRun(
  jobId: string,
  runId: string,
  fields: Omit<Partial<CronRunLogEntry>, "runId">,
): CronRunLogEntry & { runId: string } {
  return { action: "finished", jobId, runId, status: "ok", ts: Date.now(), ...fields };
}
function createOwnedSession(agentId: string, sessionKey: string, client: GatewayClient) {
  return upsertSessionEntryCore(
    { agentId, sessionKey },
    {
      sessionId: sessionKey,
      updatedAt: Date.now(),
      createdActor: {
        type: "human",
        source: "profile",
        id: expectDefined(client.authenticatedUserProfile, "fixture profile").profileId,
      },
    },
  );
}

function expectVisibleRuns(respond: ReturnType<typeof vi.fn<RespondFn>>, runIds: string[]) {
  expectReply(
    respond,
    expect.objectContaining({
      total: runIds.length,
      entries: runIds.map((runId) => expect.objectContaining({ runId })),
    }),
  );
}

const profileState = { scenario: "minimal", prepareProfileCatalog: true } as const;

async function withCronHistory(
  run: (fixture: {
    jobId: string;
    foreignJobId: string;
    cron: CronService;
    rows: CronRunHistoryWrite[];
    recordRun: (entry: CronRunLogEntry, suffix: string, agentId?: string) => void;
    storePath: string;
    query: (
      params: Record<string, unknown>,
      client?: GatewayClient,
      method?: "cron.runs" | "cron.list" | "cron.get" | "cron.update",
    ) => Promise<ReturnType<typeof vi.fn<RespondFn>>>;
    viewer: GatewayClient;
    owner: GatewayClient;
  }) => Promise<void>,
  options: {
    unresolvedDefault?: boolean;
    agentId?: string;
    scheduled?: boolean;
    humanOwned?: boolean;
    hostExecutionDisabled?: boolean;
    roles?: boolean;
  } = {},
) {
  await withOpenClawTestState(profileState, async (state) => {
    const agentId = options.agentId ?? "main";
    const cfg = {
      ...(options.roles === false ? {} : rolePolicyConfig()),
      agents: {
        entries: {
          [agentId]: { workspace: state.workspaceDir },
          ...(options.unresolvedDefault ? { ops: {} } : {}),
        },
        ...(options.unresolvedDefault ? { ownership: "explicit" as const } : {}),
      },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    ensureUserProfilesSchema({});
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const owner = roleClient("none", "history-owner");
    const foreign = roleClient("none", "history-foreign");
    const viewer = roleClient("view", "history-viewer");
    const ownKey = `agent:${agentId}:history-own`;
    const foreignKey = `agent:${agentId}:history-foreign`;
    for (const [sessionKey, client] of [
      [ownKey, owner],
      [foreignKey, foreign],
    ] as const) {
      await createOwnedSession(agentId, sessionKey, client);
    }
    const storePath = state.path("cron", "jobs.json");
    const cron = createReadService({
      storePath,
      resolveDefaultAgentId: () => (options.unresolvedDefault ? undefined : agentId),
      cronEnabled: false,
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(),
      hostExecutionDisabled: options.hostExecutionDisabled,
    });
    try {
      const jobs = [];
      for (const sessionKey of [ownKey, foreignKey]) {
        const result = await cron.add(
          {
            ...createHistoryJob(agentId, sessionKey, sessionKey),
            ...(options.scheduled ? { owner: { agentId, sessionKey, accountId: "default" } } : {}),
          },
          options.scheduled
            ? {
                ...(options.humanOwned
                  ? {
                      createdActor: {
                        type: "human",
                        source: "profile",
                        id: expectDefined(
                          (sessionKey === ownKey ? owner : foreign).authenticatedUserProfile,
                          "human owner",
                        ).profileId,
                      } as const,
                    }
                  : {}),
                scheduledToolPolicy: {
                  version: 1,
                  mode: "account",
                  ownerSessionKey: sessionKey,
                  ownerAccountId: "default",
                },
              }
            : undefined,
        );
        jobs.push("job" in result ? result.job : result);
      }
      const jobId = expectDefined(jobs[0], "own job").id;
      const foreignJobId = expectDefined(jobs[1], "foreign job").id;
      const now = Date.now();
      const records = (
        [
          [foreignKey, "error", "needle hidden"],
          [ownKey, "error", "needle first"],
          [foreignKey, "ok", "other hidden"],
          [undefined, "error", "needle second"],
          [ownKey, "ok", "other third"],
          [ownKey, "error", "needle foreign job", foreignJobId],
        ] as const
      ).map(([sessionKey, status, summary, id = jobId], index) =>
        historyRecord(
          makeRun(id, `history-run-${index}`, {
            sessionKey,
            status,
            summary,
            ts: now + index,
            deliveryStatus: status === "error" ? "not-delivered" : "delivered",
          }),
          storePath,
          agentId,
          `cron:${id}:${now + index}:history`,
        ),
      );
      persistRuns(records);
      const context = createDirectChatContext({
        cron,
        cronStorePath: storePath,
        getRuntimeConfig: () => cfg,
      });
      await initializeSessionReadContext(context);
      const query = (
        params: Record<string, unknown>,
        client = owner,
        method: "cron.runs" | "cron.list" | "cron.get" | "cron.update" = "cron.runs",
      ) => invokeCron(context, method, params, { client });
      const recordRun = (entry: CronRunLogEntry, suffix: string, runAgentId = agentId) =>
        persistRuns([
          historyRecord(entry, storePath, runAgentId, `cron:${entry.jobId}:${entry.ts}:${suffix}`),
        ]);
      await run({
        jobId,
        foreignJobId,
        cron,
        query,
        viewer,
        owner,
        rows: records,
        storePath,
        recordRun,
      });
    } finally {
      cron.stop();
      await disposeSessionReadContexts();
    }
  });
}

describe("cron.runs session visibility", () => {
  it("requires a live owner binding for unkeyed deleted-job summaries", () =>
    withCronHistory(
      async ({ query, cron, jobId, owner, viewer }) => {
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: "agent:main:history-own" },
          { visibility: "draft" },
        );
        await cron.remove(jobId);
        for (const denied of [viewer, owner, sharingPolicyClient({})]) {
          expectReply(
            await query({ id: jobId, view: "summary", runId: "history-run-3" }, denied),
            expect.objectContaining({ entries: [], total: 0 }),
          );
        }
        for (const allowed of [owner, sharingPolicyClient({})]) {
          expectVisibleRuns(
            await query({ id: jobId, view: "summary", runId: "history-run-1" }, allowed),
            ["history-run-1"],
          );
        }
        expectVisibleRuns(
          await query(
            { id: jobId, view: "summary", runId: "history-run-3" },
            sharingPolicyClient({ scopes: ["operator.admin"] }),
          ),
          ["history-run-3"],
        );
      },
      { roles: false },
    ));

  it("hides Draft cron metadata from pending profiles without restricting the anonymous solo owner", () =>
    withCronHistory(
      async ({ query, jobId, foreignJobId }) => {
        for (const sessionKey of ["agent:main:history-own", "agent:main:history-foreign"]) {
          await upsertSessionEntryCore({ agentId: "main", sessionKey }, { visibility: "draft" });
        }
        const pending = sharingPolicyClient({ githubSyncPending: true });
        const solo = sharingPolicyClient({});
        expectReply(
          await query({ includeDisabled: true, compact: true }, pending, "cron.list"),
          expect.objectContaining({ jobs: [], total: 0, hasMore: false, nextOffset: null }),
        );
        expectNotFound(await query({ id: jobId }, pending, "cron.get"), jobId);
        expectNotFound(await query({ id: jobId, view: "summary" }, pending), jobId);
        expectReply(
          await query({ scope: "all", view: "summary" }, pending),
          expect.objectContaining({ entries: [], total: 0, hasMore: false, nextOffset: null }),
        );
        expectReply(
          await query({ includeDisabled: true, compact: true }, solo, "cron.list"),
          expect.objectContaining({
            total: 2,
            jobs: expect.arrayContaining([
              expect.objectContaining({ id: jobId }),
              expect.objectContaining({ id: foreignJobId }),
            ]),
          }),
        );
        expectReply(
          await query({ id: jobId }, solo, "cron.get"),
          expect.objectContaining({ id: jobId }),
        );
        expectReply(
          await query({ scope: "all", view: "summary" }, solo),
          expect.objectContaining({ total: 6 }),
        );
      },
      { roles: false },
    ));

  it.each(["view", "write"] as const)(
    "filters confidential summaries and page metadata for %s outsiders and revocation",
    (cap) =>
      withCronHistory(async ({ query, jobId, viewer, owner }) => {
        const setAccess = async (
          sessionKey: string,
          access: NonNullable<SessionEntry["access"]>,
        ) => {
          await applySessionEntryCanonicalReplacements({
            agentId: "main",
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            sessionKeys: [sessionKey],
            update: (rows) => {
              expect(rows).toHaveLength(1);
              return {
                result: undefined,
                replacements: rows.map((row) => ({
                  ...row,
                  previousSessionKeys: [],
                  accessMutation: true,
                  entry: { ...row.entry, access },
                })),
              };
            },
          });
        };
        await setAccess("agent:main:history-own", {
          mode: "audience",
          profileIds: [expectDefined(viewer.authenticatedUserProfile, "fixture viewer").profileId],
        });
        await setAccess("agent:main:history-foreign", { mode: "creator" });
        const outsider = roleClient(cap, `confidential-history-outsider-${cap}`);
        const all = { scope: "all", view: "summary", sortDir: "asc" };
        expectReply(
          await query({ ...all, limit: 1 }, outsider),
          expect.objectContaining({ entries: [], total: 0, hasMore: false, nextOffset: null }),
        );
        expectNotFound(await query({ id: jobId, view: "summary" }, outsider), jobId);
        expectReply(
          await query({ ...all, query: "needle" }, outsider),
          expect.objectContaining({ entries: [], total: 0, hasMore: false, nextOffset: null }),
        );
        const visibleRuns = ["history-run-1", "history-run-3", "history-run-4"];
        for (const allowed of [viewer, owner]) {
          expectVisibleRuns(await query(all, allowed), visibleRuns);
          expectReply(
            await query({ ...all, limit: 1 }, allowed),
            expect.objectContaining({
              entries: [expect.objectContaining({ runId: "history-run-1" })],
              total: 3,
              hasMore: true,
              nextOffset: 1,
            }),
          );
        }
        const read = cronHistoryStore.readCronRunHistoryRecords;
        const held = vi
          .spyOn(cronHistoryStore, "readCronRunHistoryRecords")
          .mockImplementationOnce(async (...args) => {
            const details = await read(...args);
            await setAccess("agent:main:history-own", { mode: "creator" });
            return details;
          });
        try {
          expectReply(
            await query(all, viewer),
            expect.objectContaining({ entries: [], total: 0, hasMore: false, nextOffset: null }),
          );
          expect(held).toHaveBeenCalledTimes(1);
        } finally {
          held.mockRestore();
        }
        expectVisibleRuns(await query(all, owner), visibleRuns);
      }),
  );
  it("lets an admitted job read its receipts across delivery accounts, but no other job", async () => {
    await withCronHistory(
      async ({ jobId, foreignJobId, query, owner }) => {
        const client = {
          ...owner,
          internal: createCronCallerClient(
            "main",
            "delivery-account",
            "agent:main:resumed-turn",
            jobId,
          ).internal,
        };
        expectReply(
          await query({ id: jobId, limit: 2 }, client),
          expect.objectContaining({
            total: 5,
            entries: [
              expect.objectContaining({ runId: "history-run-4", deliveryStatus: "delivered" }),
              expect.objectContaining({ runId: "history-run-3", deliveryStatus: "not-delivered" }),
            ],
          }),
        );
        expectNotFound(await query({ id: foreignJobId }, client), foreignJobId);
        client.internal!.agentRuntimeIdentity!.cronSelfManagementContext!.expiresAtMs =
          Date.now() - 1;
        expectNotFound(await query({ id: jobId }, client), jobId);
      },
      { scheduled: true },
    );
  });

  it.each([true, false])(
    "keeps retained deleted-main visibility ahead of replacement-agent aliases (visible: %s)",
    (visible) =>
      withCronHistory(
        async ({ jobId, query, owner, viewer, recordRun }) => {
          await createOwnedSession("main", "agent:main:main", visible ? owner : viewer);
          await createOwnedSession("research", "agent:research:main", visible ? viewer : owner);
          const entry = makeRun(jobId, "retained-main-run", {
            sessionKey: "agent:main:main",
            summary: "Retained run before the job changed agents",
          });
          recordRun(entry, "retained-main", "main");
          const params = { id: jobId, runId: entry.runId };
          expectVisibleRuns(await query(params), visible ? [entry.runId] : []);
        },
        { agentId: "research" },
      ),
  );

  it("searches full run details before paging summary views without changing visibility", () =>
    withCronHistory(async ({ jobId, foreignJobId, query, storePath }) => {
      const entries: CronRunLogEntry[] = (
        [
          [jobId, "agent:main:history-foreign", "not-delivered"],
          [jobId, "agent:main:history-own", "not-delivered"],
          [jobId, "agent:main:history-own", "unknown"],
          [foreignJobId, "agent:main:history-own", "not-delivered"],
        ] as const
      ).map(([entryJobId, sessionKey, deliveryStatus], index) => ({
        jobId: entryJobId,
        sessionKey,
        deliveryStatus,
        action: "finished",
        ts: 100 + index,
        runId: `delivery-search-${index}`,
        status: "ok",
        completionStatus: deliveryStatus === "unknown" ? "unknown" : "failed",
        summary: "Report completed",
        deliveryError: "Synthetic recipient unavailable",
        sessionId: `delivery-session-${index}`,
        diagnostics: { summary: "Diagnostic-only search", entries: [] },
        delivery: { intended: { channel: "synthetic-channel" } },
        failureNotificationDelivery: { status: "not-delivered", error: "Notification failed" },
      }));
      persistRuns(
        entries.map((entry) =>
          historyRecord(
            entry,
            storePath,
            "main",
            `cron:${entry.jobId}:${entry.ts}:delivery-search`,
          ),
        ),
      );
      for (const scope of ["job", "all"] as const) {
        for (const view of ["summary", undefined] as const) {
          for (const search of ["RECIPIENT unavailable", "diagnostic-only", "synthetic-channel"]) {
            const respond = await query({
              ...(scope === "job" ? { id: jobId } : { scope }),
              ...(view ? { view } : {}),
              query: search,
              sortDir: "asc",
              offset: 1,
              limit: 1,
            });
            expectReply(respond, {
              entries: [
                expect.objectContaining({
                  runId: "delivery-search-2",
                  sessionId: "delivery-session-2",
                  summary: "Report completed",
                  deliveryStatus: "unknown",
                  deliveryError: "Synthetic recipient unavailable",
                }),
              ],
              total: 2,
              offset: 1,
              limit: 1,
              hasMore: false,
              nextOffset: null,
            });
            const page = respond.mock.calls[0]?.[1];
            for (const field of ["diagnostics", "delivery", "failureNotificationDelivery"]) {
              if (view === "summary") {
                expect(page).not.toHaveProperty(`entries.0.${field}`);
              } else {
                expect(page).toHaveProperty(`entries.0.${field}`);
              }
            }
          }
        }
      }
    }));

  it.each([
    {
      sessionTarget: "session:custom-target",
      agentId: "main",
      explicitOwner: true,
      sqlOwner: null,
    },
    { sessionTarget: "main", agentId: "ops", explicitOwner: false, sqlOwner: null },
    { sessionTarget: "main", agentId: "ops", explicitOwner: false, sqlOwner: "main" },
  ] as const)(
    "uses canonical sharing for $sessionTarget without a fleet default (explicit=$explicitOwner, SQL owner=$sqlOwner)",
    ({ sessionTarget, agentId, explicitOwner, sqlOwner }) =>
      withCronHistory(
        async ({ cron, query, jobId, storePath, owner, viewer }) => {
          const store = await loadCronStore(storePath);
          const job = expectDefined(
            store.jobs.find((entry) => entry.id === jobId),
            "fixture job",
          );
          job.sessionKey = explicitOwner
            ? expectDefined(job.owner?.sessionKey, "authored session owner")
            : "main";
          delete job.agentId;
          delete job.owner;
          job.sessionTarget = sessionTarget;
          if (sessionTarget === "main") {
            job.payload = { kind: "systemEvent", text: "visibility fixture" };
          }
          await saveCronStore(storePath, store);
          runOpenClawStateWriteTransaction(({ db }) => {
            if (sqlOwner) {
              db.prepare(
                "UPDATE cron_jobs SET agent_id = ? WHERE store_key = ? AND job_id = ?",
              ).run(sqlOwner, cronStoreKey(storePath), jobId);
            }
          });
          const targetKey = sessionTarget === "main" ? "main" : "custom-target";
          await createOwnedSession(agentId, targetKey, owner);
          const loaded = await cron.readJob(jobId);
          expect(loaded).toMatchObject({
            sessionKey: job.sessionKey,
            sessionTarget,
          });
          if (!explicitOwner) {
            expect(loaded?.agentId).toBeUndefined();
            expect(loaded?.owner).toBeUndefined();
          }
          for (const method of ["cron.get", "cron.runs"] as const) {
            const inspected = await query({ id: jobId }, owner, method);
            if (explicitOwner) {
              expectReply(inspected, expect.any(Object));
            } else {
              expectError(inspected, expect.any(Object));
              expectReply(await query({ id: jobId }, viewer, method), expect.any(Object));
            }
            expectError(
              await query({ id: jobId }, roleClient("none", "visibility-foreign"), method),
              expect.any(Object),
            );
          }
          if (!explicitOwner) {
            const list = (client: GatewayClient) =>
              query({ includeDisabled: true, includeDeliveryPreviews: false }, client, "cron.list");
            expectReply(await list(owner), expect.objectContaining({ jobs: [] }));
            expectReply(
              await list(viewer),
              expect.objectContaining({
                jobs: expect.arrayContaining([expect.objectContaining({ id: jobId })]),
              }),
            );
          }
        },
        { unresolvedDefault: true },
      ),
  );
  it.each(["cron.list", "cron.runs"] as const)(
    "%s filters jobs before preparing unavailable foreign sessions",
    (method) =>
      withCronHistory(async ({ cron, query, jobId, foreignJobId, recordRun }) => {
        const unavailable = await cron.add(
          createHistoryJob("broken", "agent:broken:creator", "Unavailable foreign job"),
        );
        const agentDir = path.dirname(
          path.dirname(resolveSessionStorePathCore(undefined, { agentId: "broken" })),
        );
        fs.mkdirSync(path.dirname(agentDir), { recursive: true });
        fs.writeFileSync(agentDir, "unavailable agent directory\n");
        expectReply(
          await query(
            {
              agentId: "MAIN",
              ...(method === "cron.list" ? { includeDisabled: true } : { scope: "all" }),
            },
            undefined,
            method,
          ),
          expect.objectContaining({ total: method === "cron.list" ? 1 : 3 }),
        );
        if (method === "cron.list") {
          expectReply(
            await query(
              { includeDisabled: true, query: "agent:main:history-own" },
              undefined,
              method,
            ),
            expect.objectContaining({ total: 1 }),
          );
          expectReply(
            await query(
              { includeDisabled: true, sessionKey: `agent:main:cron:${jobId}` },
              undefined,
              method,
            ),
            expect.objectContaining({ total: 1 }),
          );
        } else {
          const unavailableId = "job" in unavailable ? unavailable.job.id : unavailable.id;
          expectNotFound(await query({ id: unavailableId, agentId: "main" }), unavailableId);
          await cron.remove(unavailableId);
          const historicalEntry = makeRun(jobId, "historical-ops-run", {
            summary: "run before the job changed agents",
          });
          recordRun(historicalEntry, "historical-ops-run", "ops");
          for (const [selector, total] of [
            [{ scope: "all" }, 1],
            [{ scope: "all", agentId: "MAIN" }, 0],
            [{ id: jobId, agentId: "MAIN" }, 1],
          ] as const) {
            expectVisibleRuns(
              await query({ ...selector, runId: historicalEntry.runId }),
              total === 0 ? [] : [historicalEntry.runId],
            );
          }
          for (const [id, runId] of [
            [foreignJobId, "hidden-unavailable"],
            [jobId, "filtered-unavailable"],
          ] as const) {
            const entry = makeRun(id, runId, {
              sessionKey: `agent:broken:${runId}`,
              status: "error",
            });
            recordRun(entry, runId, "broken");
          }
          const selected = await Promise.allSettled([
            query({ scope: "all", runId: "history-run-1" }),
            query({ id: jobId, runId: "history-run-1" }),
            query({ scope: "all", runId: "hidden-unavailable" }),
          ]);
          for (const [index, result] of selected.entries()) {
            if (result.status === "rejected") {
              throw result.reason;
            }
            expectReply(result.value, expect.objectContaining({ total: index < 2 ? 1 : 0 }));
          }
        }
      }),
  );

  /** A disk check whose six agent runs a script would have matched. */
  async function recordDiskCheckRuns({
    jobId,
    cron,
    rows,
    storePath,
  }: Parameters<Parameters<typeof withCronHistory>[0]>[0]) {
    const message = "Run `cat disk.txt`. If usage is at or above 85, say so.";
    const { payload } = await cron.update(jobId, { payload: { kind: "agentTurn", message } });
    const definition = payload.kind === "agentTurn" ? scriptEvidenceDefinition(payload) : "";
    const ownRun = expectDefined(rows[1], "own run");
    persistRuns(
      [62, 91, 70, 88, 55, 93].map((usage, index) => {
        const entry = makeRun(jobId, `disk-${index}`, {
          sessionKey: ownRun.sessionKey,
          ts: ownRun.endedAt + 100 + index,
          ...(usage >= 85 ? { summary: `Disk usage is ${usage}%.` } : {}),
        });
        const record = historyRecord(entry, storePath, "main", `cron:${jobId}:disk-${index}`);
        const reading = { args: { command: "cat disk.txt" }, value: usage };
        record.detail = cronRunLogEntryToDetail(entry, {
          storeKey: ownRun.storeKey,
          scriptEvidence: { definition, reading },
        });
        return record;
      }),
    );
  }

  async function expectNoOffer(
    query: (params: Record<string, unknown>) => Promise<ReturnType<typeof vi.fn<RespondFn>>>,
    jobId: string,
  ) {
    const reply = (await query({ id: jobId })).mock.calls[0]?.[1];
    expect(reply).toMatchObject({ entries: expect.arrayContaining([expect.any(Object)]) });
    expect(reply).not.toHaveProperty("scriptOffer");
  }

  it("offers a script for the current job version only while the job can take one", () =>
    withCronHistory(async (fixture) => {
      const { jobId, cron, query } = fixture;
      await recordDiskCheckRuns(fixture);
      const offered = await query({ id: jobId });
      const job = expectDefined(cron.getJob(jobId), "job");
      expectReply(
        offered,
        expect.objectContaining({
          scriptOffer: expect.objectContaining({
            configRevision: resolveCronJobConfigRevision(job),
          }),
        }),
      );

      await cron.update(jobId, { trigger: { script: "return true" } });
      await expectNoOffer(query, jobId);
    }));

  it.each([
    ["a cyber access program", { cyberAccessProgram: "standard" }],
    ["an event schedule", { schedule: { kind: "event", source: "fixture-events", options: {} } }],
  ] as const)("makes no script offer for a job with %s", (_label, patch) =>
    withCronHistory(async (fixture) => {
      await recordDiskCheckRuns(fixture);
      const registry = createEmptyPluginRegistry();
      registry.services.push({
        id: "fixture-events",
        pluginId: "fixture-events",
        source: "test",
        origin: "workspace",
        service: { id: "fixture-events", start() {} },
      });
      await withPluginRuntimeRegistryScope(registry, () =>
        fixture.cron.update(fixture.jobId, patch),
      );
      await expectNoOffer(fixture.query, fixture.jobId);
    }),
  );

  it("withdraws an offer and refuses its saved script after binding the parent workspace", () =>
    withCronHistory(
      async (fixture) => {
        const { cron, jobId, query, owner, storePath } = fixture;
        await recordDiskCheckRuns(fixture);
        const reply = (await query({ id: jobId })).mock.calls[0]?.[1];
        const offer =
          isRecord(reply) && isRecord(reply.scriptOffer) ? reply.scriptOffer : undefined;
        if (typeof offer?.script !== "string" || typeof offer.configRevision !== "string") {
          throw new Error("Expected the unbound disk check to offer its script");
        }
        const sessionKey = expectDefined(cron.getJob(jobId)?.owner?.sessionKey, "parent key");
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            spawnedCwd: path.join(path.dirname(storePath), "parent-project"),
            sandbox: "required",
          },
        );
        await cron.update(
          jobId,
          {},
          { bindSourceConversation: { sessionKey, sessionId: sessionKey } },
        );
        await expectNoOffer(query, jobId);
        const boundJob = expectDefined(cron.getJob(jobId), "bound job");
        const actualConfigRevision = resolveCronJobConfigRevision(boundJob);
        expect(actualConfigRevision).not.toBe(offer.configRevision);
        // The Switch button sends the revision it displayed, not the revision after binding.
        const staleSwitch = await query(
          {
            id: jobId,
            expectedConfigRevision: offer.configRevision,
            patch: { payload: { kind: "script", script: offer.script, toolsAllow: ["exec"] } },
          },
          owner,
          "cron.update",
        );
        expectError(
          staleSwitch,
          expect.objectContaining({
            details: {
              code: "CRON_JOB_CHANGED",
              expectedConfigRevision: offer.configRevision,
              actualConfigRevision,
            },
          }),
        );
        expect(cron.getJob(jobId)?.payload.kind).toBe("agentTurn");

        // A separate, intentional script edit is not an equivalence claim.
        const manual = {
          kind: "script",
          script: 'return { notify: "Daily reminder" };',
          toolsAllow: [],
        };
        expectReply(
          await query({ id: jobId, patch: { payload: manual } }, owner, "cron.update"),
          expect.objectContaining({
            payload: expect.objectContaining({ kind: "script", script: manual.script }),
          }),
        );
      },
      { scheduled: true, humanOwned: true },
    ));

  it("withholds a script that would run after the automation’s scratch is cleared", () =>
    withCronHistory(async (fixture) => {
      const { cron, jobId, query } = fixture;
      await recordDiskCheckRuns(fixture);
      await cron.update(jobId, { payload: { kind: "agentTurn", skipIfScratchEmpty: true } });
      await expectNoOffer(query, jobId);
      await cron.update(jobId, { payload: { kind: "agentTurn", skipIfScratchEmpty: false } });
      expectReply(
        await query({ id: jobId }),
        expect.objectContaining({ scriptOffer: expect.any(Object) }),
      );
    }));

  it("offers only deadlines that the script can preserve without clamping", () =>
    withCronHistory(async (fixture) => {
      const { cron, jobId, query } = fixture;
      await recordDiskCheckRuns(fixture);
      for (const timeoutSeconds of [0, 1.5, 901]) {
        await cron.update(jobId, { payload: { kind: "agentTurn", timeoutSeconds } });
        await expectNoOffer(query, jobId);
      }
      await cron.update(jobId, { payload: { kind: "agentTurn", timeoutSeconds: 900 } });
      expectReply(
        await query({ id: jobId }),
        expect.objectContaining({ scriptOffer: expect.any(Object) }),
      );
    }));

  it("makes no script offer while the Gateway refuses host execution", () =>
    withCronHistory(
      async (fixture) => {
        await recordDiskCheckRuns(fixture);
        await expectNoOffer(fixture.query, fixture.jobId);
      },
      { hostExecutionDisabled: true },
    ));

  it("refreshes run and job visibility after session creation and deletion", () =>
    withCronHistory(async ({ jobId, query, owner, rows, recordRun }) => {
      const sessionKey = "agent:main:history-created";
      const entry = makeRun(jobId, "created-session-run", {
        sessionKey,
        ts: Math.max(...rows.map((row) => row.endedAt ?? row.startedAt)) + 1,
      });
      recordRun(entry, "created-session");
      const params = { id: jobId, sortDir: "asc" };
      expectVisibleRuns(await query(params), ["history-run-1", "history-run-3", "history-run-4"]);
      await createOwnedSession("main", sessionKey, owner);
      expectVisibleRuns(await query(params), [
        "history-run-1",
        "history-run-3",
        "history-run-4",
        entry.runId,
      ]);
      const deleteSession = (key: string) =>
        deleteSessionEntryLifecycle({
          agentId: "main",
          storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          target: { canonicalKey: key, storeKeys: [key] },
          archiveTranscript: false,
        });
      expect((await deleteSession(sessionKey)).deleted).toBe(true);
      expectVisibleRuns(await query(params), ["history-run-1", "history-run-3", "history-run-4"]);
      expect((await deleteSession("agent:main:history-own")).deleted).toBe(true);
      expectNotFound(await query(params), jobId);
    }));

  it.each(["job", "all"] as const)("combines %s visibility with history filters", (scope) =>
    withCronHistory(async ({ jobId, query }) => {
      const respond = await query({
        ...(scope === "job" ? { id: jobId } : { scope }),
        agentId: "MAIN",
        statuses: ["error"],
        status: "ok",
        deliveryStatuses: ["not-delivered"],
        deliveryStatus: "delivered",
        query: "needle",
        sortDir: "asc",
        offset: 1,
        limit: 1,
      });
      expectReply(respond, {
        entries: [expect.objectContaining({ summary: "needle second" })],
        total: 2,
        offset: 1,
        limit: 1,
        hasMore: false,
        nextOffset: null,
      });
    }),
  );

  it.each([
    { filter: { runId: "absent-run" }, total: 0, offset: 0 },
    { filter: { runId: "history-run-1", offset: 99 }, total: 1, offset: 1 },
  ])(
    "keeps deleted-job empty pages distinct from missing history: $filter",
    ({ filter, total, offset }) =>
      withCronHistory(async ({ jobId, foreignJobId, cron, query, viewer }) => {
        expectNotFound(await query({ id: foreignJobId }), foreignJobId);
        await cron.remove(jobId);
        expectNotFound(await query({ id: jobId }), jobId);
        expectReply(
          await query({ id: jobId, limit: 1, runId: "history-run-1" }, viewer),
          expect.objectContaining({
            entries: [expect.objectContaining({ summary: "needle first" })],
            total: 1,
          }),
        );
        expectReply(await query({ id: jobId, ...filter, limit: 1 }, viewer), {
          entries: [],
          total,
          offset,
          limit: 1,
          hasMore: false,
          nextOffset: null,
        });
        expectNotFound(
          await query({ id: "missing-job", ...filter, limit: 1 }, viewer),
          "missing-job",
        );
      }),
  );
});
