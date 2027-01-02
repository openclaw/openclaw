import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { BindingTargetKind } from "../../infra/outbound/session-binding.types.js";
import { isPluginOwnedBindingMetadata } from "../../plugins/conversation-binding-metadata.js";
import { isAcpSessionKey } from "../../routing/session-key.js";

export async function resolveThreadBindingTargetKind(params: {
  cfg: OpenClawConfig;
  targetSessionKey: string;
  targetKind: BindingTargetKind;
  agentId?: string;
  metadata?: Record<string, unknown>;
  channel: string;
  assertCurrent: () => void;
}): Promise<BindingTargetKind | "acp"> {
  params.assertCurrent();
  if (params.targetKind !== "session") {
    return params.targetKind;
  }
  if (isAcpSessionKey(params.targetSessionKey)) {
    return "acp";
  }
  if (isPluginOwnedBindingMetadata(params.metadata)) {
    return "session";
  }
  const { readAcpSessionEntryAsync } = await import("../../acp/runtime/session-meta-read.js");
  const session = await readAcpSessionEntryAsync({
    cfg: params.cfg,
    sessionKey: params.targetSessionKey,
    agentId: params.agentId,
    assertCurrent: params.assertCurrent,
  });
  params.assertCurrent();
  if (session?.storeReadFailed) {
    throw new Error(
      `${params.channel} binding target could not be classified; retry when session storage is available.`,
    );
  }
  return session?.acp ? "acp" : "session";
}
