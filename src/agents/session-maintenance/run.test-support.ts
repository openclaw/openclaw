import { beforeEach, expect, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTestFollowupRun } from "../../auto-reply/reply/agent-runner.test-fixtures.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import { prepareSessionStoreCandidatesInWorker } from "../../config/sessions/session-transcript-worker-resources.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { scheduleSessionMaintenance, type SessionMaintenanceRequest } from "./run.js";

export const memory = {
  runMemoryFlushIfNeeded: vi.fn(async (_params: { replyOperation?: ReplyOperation }) => ({})),
};

beforeEach(() => {
  memory.runMemoryFlushIfNeeded.mockReset();
});

export async function setup(env: NodeJS.ProcessEnv, sessionId: string) {
  const database = openOpenClawAgentDatabase({ agentId: "main", env });
  const sessionKey = `agent:main:${sessionId}`;
  const entry = { sessionId, lifecycleRevision: "initial", updatedAt: 1 };
  writeSessionEntry(database, sessionKey, entry);
  await closeOpenClawAgentDatabaseByPathAsync(database.path);
  const scope = { agentId: "main", sessionKey, sessionId, storePath: database.path };
  const input = {
    prepared: { cfg: {}, sessionKey, storePath: database.path, timeoutMs: 60_000 },
    followupRun: createTestFollowupRun({ sessionKey, sessionId }),
    sessionId,
    lifecycleRevision: entry.lifecycleRevision,
    lifecycleGeneration: getAgentEventLifecycleGeneration(),
    startedAt: Date.now(),
  };
  const prepare = async () => {
    const sourceTarget = captureSessionTranscriptTargetBinding({ ...scope, env });
    const { write } = await prepareSessionStoreCandidatesInWorker({
      write: { storePath: sourceTarget.storePath },
    });
    if (!write) {
      throw new Error("Maintenance fixture source inventory is unavailable");
    }
    const request: SessionMaintenanceRequest = {
      ...input,
      sourceTarget,
      sourceIdentities: write.identities,
    };
    const schedule = (
      afterOwnerSettles?: Promise<boolean>,
      resolveGatewayContext?: () => GatewayRequestContext | undefined,
    ) =>
      withPluginRuntimeGatewayRequestScope(
        {
          pluginRegistry: createEmptyPluginRegistry(),
          resolveGatewayContext,
          isWebchatConnect: () => false,
        },
        () => scheduleSessionMaintenance(request, afterOwnerSettles),
      );
    return { schedule, request };
  };
  return { scope, entry, ...(await prepare()), prepare };
}

export function createOwedNotesAttempt(
  scope: Awaited<ReturnType<typeof setup>>["scope"],
  { followupRun: { run }, prepared }: SessionMaintenanceRequest,
) {
  const attempt: Partial<EmbeddedRunAttemptParams> = {
    sessionId: scope.sessionId,
    sessionKey: scope.sessionKey,
    sessionTarget: scope,
    workspaceDir: run.workspaceDir,
    config: prepared.cfg,
    provider: run.provider,
    modelId: run.model,
    timeoutMs: prepared.timeoutMs,
  };
  // SAFETY: Scheduling owed notes reads only the turn facts set above.
  return attempt as EmbeddedRunAttemptParams;
}

export function blockFlush(onStart = () => {}) {
  const started = createDeferred();
  const release = createDeferred();
  memory.runMemoryFlushIfNeeded.mockImplementationOnce(async () => {
    onStart();
    started.resolve();
    await release.promise;
    return {};
  });
  return { started: started.promise, release: release.resolve };
}

export function expectEffects(flush: number) {
  expect(memory.runMemoryFlushIfNeeded).toHaveBeenCalledTimes(flush);
}
