import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  publishTranscriptUpdate,
  resolveSessionTranscriptRuntimeTarget,
  type SessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.js";
import { withSessionTranscriptHydrationCaller } from "../../config/sessions/session-transcript-hydration-caller.js";
import {
  resolveContextEngineOwnerPluginId,
  runScheduledContextEngineMaintenance,
} from "../../context-engine/registry.js";
import type {
  ContextEngine,
  ContextEngineMaintenanceResult,
  ContextEngineRuntimeContext,
} from "../../context-engine/types.js";
import { withSessionManagerWrite } from "../sessions/session-manager-write-admission.js";
import { SessionManager } from "../sessions/session-manager.js";
import { resolveContextEngineCapabilities } from "./context-engine-capabilities.js";
import type { ContextEngineMaintenanceParams } from "./context-engine-maintenance.types.js";
import { log } from "./logger.js";
import {
  attachCompactionAccountingRecorder,
  readCompactionAccountingRecorder,
} from "./run/compaction-accounting-bridge.js";
import { rewriteTranscriptEntriesInSessionManager } from "./transcript-rewrite.js";

function buildContextEngineMaintenanceRuntimeContext(
  params: ContextEngineMaintenanceParams & {
    allowDeferredCompactionExecution?: boolean;
  },
): ContextEngineRuntimeContext {
  const { abortSignal, assertActive } = params;
  const runtimeContext = {
    ...params.runtimeContext,
    ...resolveContextEngineCapabilities({
      config: params.config,
      sessionKey: params.sessionKey,
      explicitAgentId: params.contextEngineAgentId,
      authProfileId: normalizeOptionalString(params.runtimeContext?.authProfileId),
      requiredAuthProfileId: normalizeOptionalString(params.runtimeContext?.requiredAuthProfileId),
      provider: normalizeOptionalString(params.runtimeContext?.provider),
      model: normalizeOptionalString(params.runtimeContext?.model),
      contextEnginePluginId: resolveContextEngineOwnerPluginId(params.contextEngine),
      purpose: `context-engine.${params.reason}.maintenance`,
      abortSignal: params.abortSignal,
    }),
    ...(params.sessionTarget ? { sessionTarget: params.sessionTarget } : {}),
    ...(params.allowDeferredCompactionExecution ? { allowDeferredCompactionExecution: true } : {}),
    rewriteTranscriptEntries: async (request) => {
      assertActive?.();
      const runtimeAgentId = params.sessionTarget?.agentId ?? params.agentId;
      const runtimeSessionKey = normalizeOptionalString(
        params.sessionTarget?.sessionKey ?? params.sessionKey,
      );
      if (!runtimeSessionKey) {
        throw new Error("Context-engine transcript rewrite requires a session key");
      }
      const runtimeStorePath =
        params.sessionTarget?.storePath ??
        (runtimeAgentId
          ? resolveSessionStorePathCore(params.config?.session?.store, { agentId: runtimeAgentId })
          : undefined);
      let runtimeTarget: SessionTranscriptRuntimeTarget | undefined;
      const rewriteSessionManagerEntries = async () => {
        let sessionManager = params.sessionManager;
        runtimeTarget = sessionManager?.getSessionTarget();
        if (!sessionManager) {
          runtimeTarget = await resolveSessionTranscriptRuntimeTarget({
            sessionId: params.sessionTarget?.sessionId ?? params.sessionId,
            sessionKey: runtimeSessionKey,
            sessionFile: params.sessionFile,
            ...(runtimeAgentId ? { agentId: runtimeAgentId } : {}),
            ...(runtimeStorePath ? { storePath: runtimeStorePath } : {}),
          });
          const { restoreSessionColdTranscript } =
            await import("../../config/sessions/session-cold-storage.js");
          await restoreSessionColdTranscript(
            runtimeTarget,
            assertActive,
            undefined,
            undefined,
            abortSignal,
          );
          const target = runtimeTarget;
          sessionManager = await withSessionTranscriptHydrationCaller("maintenance", () =>
            SessionManager.openAsync(target, undefined, undefined, abortSignal),
          );
        }
        const manager = sessionManager;
        return await withSessionManagerWrite(manager, () => {
          abortSignal?.throwIfAborted();
          assertActive?.();
          return rewriteTranscriptEntriesInSessionManager({
            sessionManager: manager,
            replacements: request.replacements,
          });
        });
      };
      const result = await (params.withSessionManagerRewriteLock
        ? params.withSessionManagerRewriteLock(rewriteSessionManagerEntries)
        : rewriteSessionManagerEntries());
      if (result.changed && runtimeTarget) {
        await publishTranscriptUpdate(runtimeTarget);
      }
      return result;
    },
  } satisfies ContextEngineRuntimeContext;
  const source = readCompactionAccountingRecorder(params.runtimeContext);
  if (source) {
    attachCompactionAccountingRecorder(runtimeContext, source);
  }
  return runtimeContext;
}

export async function executeContextEngineMaintenance(
  params: ContextEngineMaintenanceParams & {
    contextEngine: ContextEngine;
    executionMode: "foreground" | "background";
  },
): Promise<ContextEngineMaintenanceResult | undefined> {
  if (typeof params.contextEngine.maintain !== "function") {
    return undefined;
  }
  params.abortSignal?.throwIfAborted();
  params.assertActive?.();
  const input = {
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    sessionTarget: params.sessionTarget,
    sessionFile: params.sessionFile,
    runtimeSettings: params.runtimeSettings,
    runtimeContext: buildContextEngineMaintenanceRuntimeContext({
      ...params,
      sessionManager: params.executionMode === "background" ? undefined : params.sessionManager,
      withSessionManagerRewriteLock:
        params.executionMode === "background" ? undefined : params.withSessionManagerRewriteLock,
      allowDeferredCompactionExecution: params.executionMode === "background",
    }),
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
  };
  const result = await (params.executionMode === "background"
    ? runScheduledContextEngineMaintenance(params.contextEngine, input)
    : params.contextEngine.maintain(input));
  if (result?.changed) {
    log.info(
      `[context-engine] maintenance(${params.reason}) changed transcript ` +
        `rewrittenEntries=${result.rewrittenEntries} bytesFreed=${result.bytesFreed} ` +
        `sessionKey=${params.sessionKey ?? params.sessionId ?? "unknown"}`,
    );
  }
  return result;
}
