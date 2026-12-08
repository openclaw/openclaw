import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { sanitizeForLog } from "../../../../packages/terminal-core/src/ansi.js";
import { resolveThreadBindingSpawnPolicy } from "../../../channels/thread-bindings-policy.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { ContextEngine, SubagentSpawnPreparation } from "../../../context-engine/types.js";
import { rememberCliForkRequester } from "../../cli-fork-requester.js";
import { summarizeSpawnError } from "../../spawn-pipeline.js";
import { captureGatewayForkRequester } from "../../tools/gateway-caller-context.js";
import {
  ensureContextEnginesInitialized,
  forkSessionEntryFromParent,
  resolveContextEngine,
  resolveGatewaySessionStoreTargetInWorker,
} from "./subagent-spawn.runtime.js";
import type { SpawnSubagentContextMode } from "./subagent-spawn.types.js";

type PreparedSpawnContext =
  | {
      status: "ok";
      mode: "isolated";
      parentEntry?: SessionEntry;
      childEntry?: SessionEntry;
      forkFallbackNote?: string;
    }
  | {
      status: "ok";
      mode: "fork";
      parentEntry: SessionEntry;
      childEntry: SessionEntry;
      forked: { sessionId: string; sessionFile: string };
      forkFallbackNote?: never;
    }
  | { status: "error"; error: string };

export async function prepareSubagentSessionContext(params: {
  assertActive?: () => void;
  cfg: OpenClawConfig;
  contextMode: SpawnSubagentContextMode;
  requesterAgentId: string;
  targetAgentId: string;
  requesterInternalKey: string;
  childSessionKey: string;
}): Promise<PreparedSpawnContext> {
  if (params.contextMode === "isolated") {
    return { status: "ok", mode: "isolated" };
  }
  try {
    const childTarget = await resolveGatewaySessionStoreTargetInWorker({
      cfg: params.cfg,
      key: params.childSessionKey,
      agentId: params.targetAgentId,
      assertActive: params.assertActive,
    });
    const parentTarget = await resolveGatewaySessionStoreTargetInWorker({
      cfg: params.cfg,
      key: params.requesterInternalKey,
      agentId: params.requesterAgentId,
      assertActive: params.assertActive,
    });

    if (params.targetAgentId !== params.requesterAgentId) {
      throw new Error(
        'context="fork" currently requires the same target agent as the requester; use context="isolated" for cross-agent spawns.',
      );
    }

    params.assertActive?.();
    const requester = captureGatewayForkRequester(
      parentTarget.canonicalKey,
      params.requesterAgentId,
    );
    const forkedResult = await forkSessionEntryFromParent({
      commitGuard: params.assertActive,
      storePath: childTarget.readSource?.path ?? childTarget.storePath,
      parentSessionKey: parentTarget.canonicalKey,
      parentStoreKeys: parentTarget.storeKeys,
      sessionKey: childTarget.canonicalKey,
      sessionStoreKeys: childTarget.storeKeys,
      agentId: params.requesterAgentId,
      // This child already owns its audience; the fork only installs its initial context.
      entryPatch: {
        preserveVisibility: true,
        forked: {
          forkRequesterUserEntryId: requester?.userEntryId,
        },
      },
    });
    if (forkedResult.status === "missing-parent") {
      throw new Error(
        'context="fork" requested but the requester session transcript is not available.',
      );
    }
    if (forkedResult.status === "failed" || forkedResult.status === "missing-entry") {
      throw new Error(
        'context="fork" requested but OpenClaw could not fork the requester transcript.',
      );
    }
    if (forkedResult.status === "skipped") {
      const forkFallbackNote =
        forkedResult.decision?.status === "skip" ? forkedResult.decision.message : undefined;
      if (!forkFallbackNote) {
        throw new Error('context="fork" requested but OpenClaw could not prepare forked context.');
      }
      return {
        status: "ok",
        mode: "isolated",
        parentEntry: forkedResult.parentEntry,
        childEntry: forkedResult.sessionEntry,
        forkFallbackNote,
      };
    }
    rememberCliForkRequester(childTarget, forkedResult.sessionEntry, requester);
    return {
      status: "ok",
      mode: "fork",
      parentEntry: forkedResult.parentEntry,
      childEntry: forkedResult.sessionEntry,
      forked: forkedResult.fork,
    };
  } catch (err) {
    return { status: "error", error: summarizeSpawnError(err) };
  }
}

export type PreparedContextEngineSubagentSpawn = SubagentSpawnPreparation & {
  dispose(): Promise<void>;
};

export async function prepareContextEngineSubagentSpawn(params: {
  assertActive?: () => void;
  cfg: OpenClawConfig;
  context: PreparedSpawnContext & { status: "ok" };
  requesterInternalKey: string;
  childSessionKey: string;
  runTimeoutSeconds: number;
}): Promise<PreparedContextEngineSubagentSpawn> {
  let engine: ContextEngine | undefined;
  let disposal: Promise<void> | undefined;
  const dispose = () =>
    (disposal ??= (async () => {
      try {
        await engine?.dispose?.();
      } catch (error) {
        console.warn(
          `[context-engine] Failed subagent preparation cleanup: ${sanitizeForLog(String(error))}`,
        );
        throw error;
      }
    })());
  try {
    engine = await resolveContextEngine(params.cfg, {
      initialize: ensureContextEnginesInitialized,
    });
    // Resolution may outlive the caller. Returned preparation must still reach
    // the pipeline rollback owner before its next authority check.
    params.assertActive?.();
    const preparation = await engine.prepareSubagentSpawn?.({
      parentSessionKey: params.requesterInternalKey,
      childSessionKey: params.childSessionKey,
      contextMode: params.context.mode,
      parentSessionId: params.context.parentEntry?.sessionId,
      parentSessionFile: params.requesterInternalKey,
      childSessionId: params.context.childEntry?.sessionId,
      childSessionFile:
        params.context.mode === "fork" ? params.context.forked.sessionFile : params.childSessionKey,
      ttlMs: finiteSecondsToTimerSafeMilliseconds(params.runTimeoutSeconds, {
        floorSeconds: true,
      }),
    });
    let rollback: Promise<void> | undefined;
    return {
      rollback: () =>
        (rollback ??= (async () => {
          try {
            await preparation?.rollback();
          } finally {
            await dispose();
          }
        })()),
      async dispose() {
        // Cancellation may already be rolling back while its caller unwinds.
        await rollback?.catch(() => {});
        await dispose();
      },
    };
  } catch (err) {
    await dispose().catch(() => {});
    throw new Error(`Context engine subagent preparation failed: ${summarizeSpawnError(err)}`, {
      cause: err,
    });
  }
}

export async function rollbackPreparedContextEngine(
  preparation?: SubagentSpawnPreparation,
): Promise<boolean> {
  try {
    await preparation?.rollback();
    return true;
  } catch {
    // Best-effort cleanup only.
    return false;
  }
}

/** Rolls back a prepared context this spawn still owns; otherwise only releases its hold. */
export async function settlePreparedContextEngine(
  preparation: PreparedContextEngineSubagentSpawn | undefined,
  rollback: boolean,
): Promise<void> {
  if (rollback) {
    await rollbackPreparedContextEngine(preparation);
  } else {
    await preparation?.dispose().catch(() => {});
  }
}

export function resolveSubagentContextMode(params: {
  requestedContext?: SpawnSubagentContextMode;
  threadRequested: boolean;
  cfg: OpenClawConfig;
  requester: {
    channel?: string;
    accountId?: string;
  };
}): SpawnSubagentContextMode {
  if (params.requestedContext === "fork" || params.requestedContext === "isolated") {
    return params.requestedContext;
  }
  if (!params.threadRequested || !params.requester.channel) {
    return "isolated";
  }
  return resolveThreadBindingSpawnPolicy({
    cfg: params.cfg,
    channel: params.requester.channel,
    accountId: params.requester.accountId,
    kind: "subagent",
  }).defaultSpawnContext;
}
