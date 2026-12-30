import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import * as dispatch from "../auto-reply/dispatch.js";
import { createDefaultDeps } from "../cli/deps.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { stageSessionPendingInput } from "../config/sessions/session-accessor.pending-inputs.js";
import { captureSessionQueuedInputsForRestart } from "../config/sessions/session-pending-input-history.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hashSavedLoginJob } from "../cron/store/row-codec.js";
import { rotateAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { buildGatewayCronService } from "./server-cron.js";
import stableRows from "./standing-approval-upgrade-kinds.fixture.json" with { type: "json" };

const SESSION_KEY = "agent:main:script-followup";

it.each(Object.entries(stableRows))(
  "computes the revision the released version stored: %s",
  (_kind, row) => {
    expect(hashSavedLoginJob(row.job.id, row.job)).toBe(row.config);
  },
);

it.each([
  { name: "unchanged automation", delivered: true },
  { name: "edited automation", edited: true, delivered: false },
  { name: "different automation revision", revision: "sha256:other", delivered: false },
  { name: "owner who can no longer sign in", allowed: "bob@example.test", delivered: false },
  { name: "access plugin that still admits the owner", plugin: "admits", delivered: true },
  { name: "access plugin that refuses the owner", plugin: "refuses", delivered: false },
  { name: "access plugin whose recorded grant ended", plugin: "ended", delivered: false },
])("continues a follow-up queued before the update: $name", async (scenario) => {
  const previous = captureActivePluginRegistrySnapshot();
  using turns = vi
    .spyOn(dispatch, "dispatchInboundMessageWithRoutedChannelDispatcher")
    .mockImplementation(async ({ replyOptions }) => {
      await replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    });
  await withOpenClawTestState(
    { scenario: "minimal", prepareProfileCatalog: true },
    async (state) => {
      const alice = ensureProfileForEmail("alice@example.test");
      const configFor = (user: string): OpenClawConfig => ({
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        gateway: {
          auth: {
            mode: "trusted-proxy",
            trustedProxy: { userHeader: "x-forwarded-user", allowUsers: [user] },
          },
          ...(scenario.plugin
            ? {
                roles: {
                  default: "host",
                  definitions: {
                    host: {
                      scopes: ["operator.admin"],
                      agents: "*",
                      sessions: { others: "none" },
                      accessPolicyPlugin: "followup-access",
                    },
                  },
                },
              }
            : {}),
        },
      });
      let cfg = configFor("alice@example.test");
      setRuntimeConfigSnapshot(cfg);
      const authorize = vi.fn(({ grantId }: { grantId?: string }) => {
        if (scenario.plugin === "refuses" || (scenario.plugin === "ended" && grantId === "old-grant")) {
          return undefined;
        }
        const { signal } = new AbortController();
        return { grantId: grantId ?? "new-grant", signal, assertCurrent: () => signal.throwIfAborted() };
      });
      if (scenario.plugin) {
        const registry = createEmptyPluginRegistry();
        registry.plugins.push(createPluginRecord({ id: "followup-access" }));
        registry.gatewayAccessPolicies.push({
          pluginId: "followup-access",
          source: "fixture",
          policy: { authorize },
        });
        stageActivePluginRegistry(registry, null, "default");
      }
      await replaceSessionEntry(
        { sessionKey: SESSION_KEY },
        { sessionId: "script-followup", updatedAt: 1 },
      );
      const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
      context.resolveGatewayContext = () => context;
      const storePath = state.path("cron", "jobs.json");
      context.cronStorePath = storePath;
      const { cron } = buildGatewayCronService({
        cfg,
        storePath,
        scheduler: createTestGatewayScheduler(),
        deps: createDefaultDeps(),
        broadcast: vi.fn(),
        resolveGatewayContext: () => context,
      });
      context.cron = cron;
      try {
        const saver = { saver: { profileId: alice.id } };
        const { id } = await cron.add(
          {
            name: "Script follow-up",
            enabled: true,
            agentId: "main",
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            delivery: { mode: "none" },
            payload: { kind: "script", script: "return {};", toolsAllow: ["read"] },
          },
          saver,
        );
        const { db } = openOpenClawStateDatabase();
        const row = db.prepare("SELECT job_json FROM cron_jobs WHERE job_id = ?").get(id) as {
          job_json: string;
        };
        const { accessSource: _accessSource, ...stored } = JSON.parse(row.job_json);
        const { operatorSource } = stableRows.script.job;
        const released = {
          ...stored,
          operatorSource: {
            ...operatorSource,
            source: {
              ...operatorSource.source,
              snapshot: { ...operatorSource.source.snapshot, profileId: alice.id },
            },
          },
        };
        db.prepare("UPDATE cron_jobs SET job_json = ? WHERE job_id = ?").run(
          JSON.stringify(released),
          id,
        );
        const job = await cron.readJob(id);
        const { storePath: sessionStore } = await captureCronJobTurnTarget({
          job: expectDefined(job, "released automation"),
          context,
          agentId: "main",
          sessionKey: SESSION_KEY,
          purpose: "followup",
        });
        const target = {
          agentId: "main",
          sessionKey: SESSION_KEY,
          sessionId: "script-followup",
          storePath: expectDefined(sessionStore, "session store"),
        };
        const input = await stageSessionPendingInput(target, {
          runId: "queued-followup",
          scriptWakeOrigin: {
            kind: "script-wake",
            jobId: id,
            jobRevision: scenario.revision ?? hashSavedLoginJob(id, released)!,
            policy: "written-by-the-released-version",
            ...(scenario.plugin
              ? { gatewayAccessGrant: { pluginId: "followup-access", grantId: "old-grant" } }
              : {}),
          },
          message: buildPersistedUserTurnMessage({
            text: "Review the result.",
            idempotencyKey: "queued-followup",
            provenance: { kind: "internal_system", sourceTool: "cron" },
          }),
          assertCurrent() {},
          trackCompletion: false,
        });
        (await captureSessionQueuedInputsForRestart(target, [target])).preserve();
        rotateAgentEventLifecycleGeneration();
        input?.finish("interrupted", "failed");
        await input?.settled?.();
        if (scenario.edited) {
          await cron.update(
            id,
            { payload: { kind: "script", script: "return { changed: true };" } },
            saver,
          );
        }
        if (scenario.allowed) {
          cfg = configFor(scenario.allowed);
          setRuntimeConfigSnapshot(cfg);
        }
        authorize.mockClear();
        await continueSessionQueuedInputs(context, target, {
          signal: new AbortController().signal,
          assertCurrent() {},
        });
        expect(turns).toHaveBeenCalledTimes(scenario.delivered ? 1 : 0);
        if (scenario.delivered) {
          expect(turns.mock.calls[0]?.[0].ctx.Body).toContain("Review the result.");
        }
        if (scenario.plugin) {
          expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ grantId: "old-grant" }));
        }
      } finally {
        await cron.stopAndDrain?.();
        cron.stop();
        restoreActivePluginRegistrySnapshot(previous);
        clearRuntimeConfigSnapshot();
      }
    },
  );
});
