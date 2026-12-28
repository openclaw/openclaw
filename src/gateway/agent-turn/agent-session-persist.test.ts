import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  isSessionEntryDataSql,
  observeHostDataSql,
} from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { readAcpSessionMetaAsync } from "../../acp/runtime/session-meta-read.js";
import { rebindDurableAcpSessionMetaAfterReset } from "../../acp/runtime/session-meta-reset.js";
import { resolveSessionResetPolicy } from "../../config/sessions/reset-policy.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { buildAgentSessionPatch } from "../server-methods/agent-session-patch.js";
import { persistAgentSessionPhase } from "./agent-session-persist.js";

vi.mock("../../acp/runtime/session-meta-read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta-read.js")>()),
  readAcpSessionMetaAsync: vi.fn(async () => undefined),
}));
vi.mock("../../acp/runtime/session-meta-reset.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta-reset.js")>()),
  rebindDurableAcpSessionMetaAfterReset: vi.fn(async () => undefined),
}));

type PersistParams = Parameters<typeof persistAgentSessionPhase>[0];
const withPersistFixture = (
  role: GatewayOperatorRoleDefinition,
  body: (params: PersistParams, profileId: string) => Promise<void>,
) =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async (state) => {
    const profile = ensureProfileForEmail("session-creator@example.com");
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
    const storePath = state.statePath("agents", "main", "sessions", "sessions.json");
    const runId = "session-run";
    const params: PersistParams = {
      runId,
      storePath,
      canonicalSessionKey: "agent:main:test",
      operatorRoleActor: { kind: "operator", profileId: profile.id },
      cfg: { gateway: { roles: { default: "test", definitions: { test: role } } } },
      request: { message: "sandboxed", idempotencyKey: runId },
      sessionAgentId: "main",
      mainSessionKey: "agent:main:main",
      creation: { via: "run" },
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
      agentId: "main",
      suppressVisibleSessionEffects: false,
      initialPatchBuild: {
        patch: { sessionId: runId, updatedAt: 1 },
        spawnedBy: undefined,
        groupId: undefined,
        groupChannel: undefined,
        groupSpace: undefined,
        freshSessionRotatedSinceLoad: false,
        isNewSession: true,
        rotatedSessionId: false,
        usableRequestedSessionId: undefined,
        freshness: undefined,
      },
      buildSessionPatch: async () => params.initialPatchBuild,
      state: {
        sessionPersistedBeforeGatewayAdmission: false,
        admittedSessionId: runId,
        skipAgentInitialSessionTouch: false,
        isNewSession: true,
        bestEffortDeliver: false,
      },
      touchInteraction: false,
      expectedSession: undefined,
      maintenanceConfig: undefined,
      assertGatewayWorkAdmissionAllowed: vi.fn(),
      respondToGatewayAdmissionOutcome: () => false,
      respond: vi.fn(),
    };
    await body(params, profile.id);
  });

it("sandboxes a synthetic run using current creation authority", () =>
  withPersistFixture(
    {
      sessions: { others: "view" },
      agents: ["main"],
      scopes: ["operator.write"],
      sandbox: "required",
    },
    async (params, profileId) => {
      const target = {
        agentId: "main",
        sessionKey: params.canonicalSessionKey,
        storePath: params.storePath,
      };
      const sql = observeHostDataSql();
      const committed = vi.fn((entry: { sessionId: string }) => {
        sql.restore();
        expect(loadSessionEntry(target)?.sessionId).toBe(entry.sessionId);
      });
      params.onSessionCommitted = committed;
      const result = await persistAgentSessionPhase(params).finally(sql.restore);

      expect(sql.queries.filter(isSessionEntryDataSql)).toEqual([]);
      expect(result?.sessionEntry).toMatchObject({
        createdVia: "run",
        createdActor: { type: "human", id: profileId },
        sandbox: "required",
      });
      expect(committed).toHaveBeenCalledOnce();
      expect(loadSessionEntry(target)).toMatchObject({ sandbox: "required" });
    },
  ));

it.each([false, true])(
  "surfaces creation denial when role authority forbids the agent (revoked during preparation: %s)",
  async (revokeDuringPreparation) => {
    const allowedAgents = revokeDuringPreparation ? ["main"] : [];
    await withPersistFixture(
      { sessions: { others: "none" }, agents: allowedAgents, scopes: [] },
      async (params) => {
        params.buildSessionPatch = async () => {
          await Promise.resolve();
          allowedAgents.length = 0;
          return params.initialPatchBuild;
        };
        await expect(persistAgentSessionPhase(params)).resolves.toBeUndefined();

        expect(params.respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({
            code: "FORBIDDEN",
            message: expect.stringContaining('agent "main"'),
          }),
        );
      },
    );
  },
);

it.each([
  { mode: "idle", rejection: undefined, writer: "running" },
  { mode: "idle", rejection: undefined, writer: "queued" },
  { mode: "idle", rejection: undefined, writer: "delivering" },
  { mode: "pending", rejection: undefined, writer: "delivering" },
  { mode: "daily", rejection: undefined, writer: undefined },
  { mode: "idle", rejection: "superseded", writer: undefined },
  { mode: "idle", rejection: "denied", writer: undefined },
  { mode: "daily", rejection: "owner-settled", writer: "running" },
] as const)("$mode reset (rejection: $rejection, writer: $writer)", ({ mode, rejection, writer }) =>
  withPersistFixture(
    { sessions: { others: "view" }, agents: ["main"], scopes: [] },
    async (params) => {
      const now = new Date(2026, 9, 20, 12).getTime();
      const expiredAt = new Date(2026, 9, 19, 12).getTime();
      const target = {
        agentId: "main",
        sessionKey: params.canonicalSessionKey,
        sessionId: "durable-transcript",
        storePath: params.storePath,
      };
      const entry = {
        sessionId: target.sessionId,
        lifecycleRevision: "before-expiry",
        updatedAt: mode === "pending" ? 0 : expiredAt,
        sessionStartedAt: expiredAt,
        lastInteractionAt: expiredAt,
      };
      await replaceSessionEntry(target, entry);
      await appendTranscriptMessage(target, {
        message: makeUserMessage("Before: AMBER731", expiredAt),
      });
      await replaceSessionEntry(target, entry);
      params.entry = entry;
      params.buildSessionPatch = (freshEntry) =>
        buildAgentSessionPatch({
          ...params,
          freshEntry,
          initialEntry: entry,
          normalizedSpawned: {},
          requestDeliveryHint: undefined,
          resetPolicy: resolveSessionResetPolicy({
            sessionCfg:
              mode === "pending"
                ? undefined
                : { reset: mode === "idle" ? { mode, idleMinutes: 1 } : { mode, atHour: 4 } },
            resetType: "direct",
          }),
          now,
          isSystemGatewayRun: false,
          visibleRequest: true,
          touchInteraction: true,
        });
      const delivery = writer === "delivering" ? createDeferred() : undefined;
      const turn = writer ? createReplyOperation({ ...target, resetTriggered: false }) : undefined;
      let result: Awaited<ReturnType<typeof persistAgentSessionPhase>>;
      try {
        turn?.setPhase(writer === "queued" ? "queued" : "running");
        if (delivery) {
          turn?.completeWithAfterClearBarrier(delivery.promise);
          expect(turn?.admissionRetired).toBe(true);
        }
        params.initialPatchBuild = await params.buildSessionPatch(entry);
        if (delivery) {
          expect(params.initialPatchBuild.isNewSession).toBe(false);
          expect(params.initialPatchBuild.automaticResetReason).toBeUndefined();
        }
        if (rejection === "owner-settled") {
          turn?.complete();
          await turn?.ownerSettlement;
        } else if (rejection === "superseded") {
          await replaceSessionEntry(target, { ...entry, lifecycleRevision: "newer-reset" });
        } else if (rejection === "denied") {
          params.request.deliver = true;
          params.cfg.session = { sendPolicy: { default: "deny" } };
        }
        result = await persistAgentSessionPhase(params);
        expect(turn?.abortSignal.aborted).not.toBe(true);
      } finally {
        delivery?.resolve();
        if (turn && !turn.admissionRetired) {
          turn.complete();
        }
        await turn?.ownerSettlement;
      }
      if (mode === "pending") {
        const stored = loadSessionEntry(target);
        const pending = {
          sessionId: target.sessionId,
          lifecycleRevision: entry.lifecycleRevision,
          updatedAt: 0,
        };
        expect(result?.sessionEntry).toMatchObject(pending);
        expect(stored).toMatchObject(pending);
        expect((await params.buildSessionPatch(stored)).isNewSession).toBe(true);
      }
      const reset = !rejection && writer !== "running" && writer !== "delivering";
      await appendTranscriptMessage(target, { message: makeUserMessage("After: COBALT942", now) });
      const events = await loadTranscriptEvents(target);
      expect(events.filter((event) => isRecord(event) && event.type === "reset")).toEqual(
        reset ? [expect.objectContaining({ reason: mode })] : [],
      );
      expect(events.filter((event) => isRecord(event) && event.type === "message")).toMatchObject([
        { message: { content: "Before: AMBER731" } },
        { message: { content: "After: COBALT942" } },
      ]);
      if (rejection) {
        expect(result).toBeUndefined();
        expect(params.respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({
            code: rejection === "denied" ? "INVALID_REQUEST" : "UNAVAILABLE",
          }),
        );
        return;
      }
      expect(result?.sessionEntry).toMatchObject({
        sessionId: target.sessionId,
        sessionStartedAt: reset ? now : expiredAt,
      });
      expect(result?.sessionEntry?.lifecycleRevision === entry.lifecycleRevision).toBe(!reset);
    },
  ),
);

it("rebinds ACP metadata after an implicit idle reset", () =>
  withPersistFixture(
    { sessions: { others: "view" }, agents: ["main"], scopes: [] },
    async (params) => {
      const now = new Date(2026, 9, 20, 12).getTime();
      const expiredAt = new Date(2026, 9, 19, 12).getTime();
      const target = {
        agentId: "main",
        sessionKey: params.canonicalSessionKey,
        sessionId: "durable-transcript",
        storePath: params.storePath,
      };
      const entry = {
        sessionId: target.sessionId,
        lifecycleRevision: "before-expiry",
        updatedAt: expiredAt,
        sessionStartedAt: expiredAt,
        lastInteractionAt: expiredAt,
      };
      await replaceSessionEntry(target, entry);
      await appendTranscriptMessage(target, {
        message: makeUserMessage("Before: AMBER731", expiredAt),
      });
      await replaceSessionEntry(target, entry);
      params.entry = entry;
      params.buildSessionPatch = (freshEntry) =>
        buildAgentSessionPatch({
          ...params,
          freshEntry,
          initialEntry: entry,
          normalizedSpawned: {},
          requestDeliveryHint: undefined,
          resetPolicy: resolveSessionResetPolicy({
            sessionCfg: { reset: { mode: "idle", idleMinutes: 1 } },
            resetType: "direct",
          }),
          now,
          isSystemGatewayRun: false,
          visibleRequest: true,
          touchInteraction: true,
        });
      params.initialPatchBuild = await params.buildSessionPatch(entry);
      expect(params.initialPatchBuild.automaticResetReason).toBeTruthy();
      const meta = {
        backend: "acpx",
        agent: "stub",
        runtimeSessionName: "run-1",
        identity: {
          state: "resolved",
          acpxSessionId: "acp-1",
          source: "ensure",
          lastUpdatedAt: expiredAt,
        },
        mode: "persistent",
        state: "idle",
        lastActivityAt: expiredAt,
      } as unknown as SessionAcpMeta;
      vi.mocked(readAcpSessionMetaAsync).mockResolvedValue(meta);
      vi.mocked(rebindDurableAcpSessionMetaAfterReset).mockClear();

      const result = await persistAgentSessionPhase(params);

      expect(result?.sessionEntry?.lifecycleRevision).not.toBe("before-expiry");
      expect(rebindDurableAcpSessionMetaAfterReset).toHaveBeenCalledOnce();
      expect(rebindDurableAcpSessionMetaAfterReset).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "main",
          sessionKey: params.canonicalSessionKey,
          entry: expect.objectContaining({
            lifecycleRevision: result?.sessionEntry?.lifecycleRevision,
          }),
          meta,
        }),
      );
    },
  ));
