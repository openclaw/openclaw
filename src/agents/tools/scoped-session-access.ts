import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { isPerAgentSessionStoreConfig } from "../../config/sessions/session-store-config.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  captureSessionTarget,
  beginSessionEffect,
} from "../../sessions/session-controller.lifecycle.js";
import { resolveSessionAgentIds } from "../agent-scope.js";

/** Resolves a target key without letting requester scope override a durable fixed-store owner. */
export function resolveSessionToolTargetAgentId(params: {
  cfg: OpenClawConfig;
  targetSessionKey: string;
  resolvedAgentId?: string;
  requesterAgentId?: string;
}): string {
  const persistedOwner = resolvePersistedSessionStoreOwnerForKey(
    params.cfg,
    params.targetSessionKey,
  );
  const canUseRequesterScope =
    !params.resolvedAgentId &&
    !parseAgentSessionKey(params.targetSessionKey)?.agentId &&
    persistedOwner.kind === "none" &&
    isPerAgentSessionStoreConfig(params.cfg.session?.store);
  return resolveSessionAgentIds({
    config: params.cfg,
    sessionKey: params.targetSessionKey,
    agentId: params.resolvedAgentId ?? (canUseRequesterScope ? params.requesterAgentId : undefined),
  }).sessionAgentId;
}

/** Linearizes a host-scoped grant against reset/delete of its expected incarnation. */
export async function runWithScopedSessionAccess<T>(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  storePath?: string;
  expectedSessionId?: string;
  revalidateCurrent?: () => Promise<void>;
  admissionIdentities?: Iterable<string | undefined>;
  signal?: AbortSignal;
  targetSessionKey: string;
  run: () => Promise<T>;
}): Promise<T> {
  const expectedSessionId = params.expectedSessionId?.trim();
  if (!expectedSessionId && !params.revalidateCurrent) {
    return await params.run();
  }
  const { sessionAgentId: agentId } = resolveSessionAgentIds({
    config: params.cfg,
    sessionKey: params.targetSessionKey,
    agentId: params.agentId,
  });
  const storePath =
    params.storePath ?? resolveSessionStorePathCore(params.cfg.session?.store, { agentId });
  const assertExpectedIncarnation = async (signal = params.signal) => {
    if (expectedSessionId) {
      await withSessionEntryReadOnlyInWorker(
        { agentId, storePath, sessionKey: params.targetSessionKey },
        () => signal?.throwIfAborted(),
        async (read) => {
          if (!read.ok) {
            throw read.error;
          }
          if (read.value?.sessionId !== expectedSessionId || read.value.archivedAt !== undefined) {
            throw new Error(
              `Session "${params.targetSessionKey}" changed after access was granted.`,
            );
          }
        },
      );
    }
  };
  const assertAdmission = async (signal = params.signal) => {
    await assertExpectedIncarnation(signal);
    await params.revalidateCurrent?.();
  };
  const admission = await beginSessionEffect({
    producer: "session-tool",
    target: captureSessionTarget({
      storeScope: storePath,
      sessionKey: params.targetSessionKey,
      aliases: params.admissionIdentities,
      incarnation: expectedSessionId,
      agentId,
    }),
    assertAllowed: (signal) => assertAdmission(signal),
    revalidateAllowed: assertExpectedIncarnation,
    ...(params.signal ? { signal: params.signal } : {}),
  });
  try {
    return await admission.run(params.run);
  } finally {
    admission.release();
  }
}
