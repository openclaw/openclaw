import { resolveSessionStorePathForScope } from "../../../config/sessions/session-store-path.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { readScheduledMemoryParent } from "../../../cron/execution-context-registry.js";
import {
  assertMemoryAudienceSession,
  isHostMemoryAudience,
  resolveMemoryAudienceFromEntry,
} from "../../../plugins/memory-audience.js";
import type { MemoryAudience } from "../../../plugins/memory-provider-types.js";
import { resolveLoadedMemoryProviderKind } from "../../../plugins/memory-state.js";
import {
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../../admitted-run-context.js";
import { log } from "../logger.js";

const retainedAudience = () => {};

type AttemptMemoryRun = {
  memoryAudience?: MemoryAudience;
  config?: OpenClawConfig;
  senderIsOwner?: boolean;
  admittedRunContext?: AdmittedRunContext;
};

export async function resolveEmbeddedAttemptMemoryAudience(params: {
  run: AttemptMemoryRun;
  agentId: string;
  sessionKey: string;
  sessionId: string;
  admission?: { entry: SessionEntry; storePath: string };
  assertCallerCurrent?: () => void;
}): Promise<{ memoryAudience?: MemoryAudience; release: () => void }> {
  const { run } = params;
  if (run.memoryAudience) {
    if (!isHostMemoryAudience(run.memoryAudience)) {
      throw new Error("Embedded run memory audience must be host-minted.");
    }
    assertMemoryAudienceSession(run.memoryAudience, params.sessionKey);
    return { memoryAudience: run.memoryAudience, release: retainedAudience };
  }
  if (!params.admission || resolveLoadedMemoryProviderKind(run.config ?? {}) !== "native") {
    return { release: retainedAudience };
  }
  const resolution = await resolveMemoryAudienceFromEntry(
    {
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      senderIsOwner: run.senderIsOwner,
      storePath: params.admission.storePath,
      resolveAgentStorePath: (hopAgentId) =>
        resolveSessionStorePathForScope({ agentId: hopAgentId }, run.config),
      requester: readAdmittedRunOperatorAuthority(run.admittedRunContext),
      scheduledParent: readScheduledMemoryParent(run.admittedRunContext?.operationalRunInstance),
      assertCallerCurrent: params.assertCallerCurrent,
    },
    params.admission.entry,
  );
  if (resolution.status === "granted") {
    return { memoryAudience: resolution.audience, release: resolution.release };
  }
  const message = `memory audience unavailable: ${resolution.reason}`;
  const meta = {
    event: "memory_audience_denied",
    kind: resolution.kind,
    sessionKey: params.sessionKey,
  };
  log[resolution.kind === "stale-lineage" ? "warn" : "info"](message, meta);
  return { release: retainedAudience };
}
