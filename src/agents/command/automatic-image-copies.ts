import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { OutboundPayloadJson } from "../../infra/outbound/payloads.js";
import { resolveGeneratedMediaMaxBytes } from "../../media/configured-max-bytes.js";
import { buildOutboundMediaLoadOptions } from "../../media/load-options.js";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { loadWebMediaRaw } from "../../media/web-media.js";
import { resolvePreparedSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import type { AgentCommandOpts } from "./types.js";

// Raw agent results bypass WebChat attachment preparation. Only compare automatic
// copies here. Explicit attachments win only once delivery actually prepares them.
export async function settleAutomaticImageCopies(params: {
  payload: OutboundPayloadJson | ReplyPayload;
  sent?: readonly string[];
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  sessionEntry?: SessionEntry;
  opts: AgentCommandOpts;
  assertCurrent?: () => void;
}) {
  const { payload, cfg, agentId, opts, sessionKey } = params;
  const comparison = getReplyPayloadMetadata(payload)?.imageComparison;
  const urls = payload.mediaUrls;
  if (!comparison?.generated.size || !comparison.inspected.size || !urls) {
    return;
  }
  const policyKey = opts.runtimePolicySessionKey ?? sessionKey;
  if (
    resolvePreparedSandboxRuntimeStatus({
      cfg,
      agentId,
      sessionKey,
      classificationSessionKey: policyKey,
      preparedSessionEntry: params.sessionEntry ?? null,
    }).sandboxed
  ) {
    return;
  }
  // Never infer an allowed parent directory from an untrusted image URL.
  const mediaAccess = resolveAgentScopedOutboundMediaAccess({
    cfg,
    agentId,
    sessionKey: policyKey,
    messageProvider: opts.runContext?.messageChannel ?? opts.messageChannel ?? opts.messageProvider,
    accountId: opts.runContext?.accountId ?? opts.accountId,
    requesterOrigin: opts.requesterOrigin,
    groupChannel: opts.groupChannel,
    groupSpace: opts.groupSpace,
    workspaceOnly: true,
  });
  const options = buildOutboundMediaLoadOptions({
    mediaAccess,
    maxBytes: resolveGeneratedMediaMaxBytes(cfg, "image"),
  });
  const digest = async (url: string) => {
    const local = resolveLocalMediaPath(url);
    if (!local) {
      return;
    }
    params.assertCurrent?.();
    try {
      const media = await loadWebMediaRaw(local, options);
      return media.kind === "image" ? sha256Hex(media.buffer) : undefined;
    } catch {
      // Missing, oversized or unauthorized media is not evidence of a match.
      return undefined;
    }
  };
  const sentHashes = new Set<string>();
  for (const url of params.sent ?? []) {
    const hash = await digest(url);
    if (hash) {
      sentHashes.add(hash);
    }
  }
  if (params.sent && !sentHashes.size) {
    return;
  }
  const duplicates = new Set<string>();
  const generated = new Set<string>();
  for (const url of urls) {
    if (comparison.generated.has(url)) {
      const hash = await digest(url);
      if (hash && (!params.sent || sentHashes.has(hash))) {
        generated.add(hash);
        if (params.sent) {
          duplicates.add(url);
        }
      }
    }
  }
  if (!generated.size) {
    return;
  }
  for (const url of urls) {
    if (comparison.inspected.has(url) && !comparison.generated.has(url)) {
      const hash = await digest(url);
      if (hash && generated.has(hash)) {
        duplicates.add(url);
      }
    }
  }
  if (!duplicates.size) {
    return;
  }
  if (params.sent) {
    return duplicates;
  }
  payload.mediaUrls = urls.filter((url) => !duplicates.has(url));
  if (payload.mediaUrl && duplicates.has(payload.mediaUrl)) {
    payload.mediaUrl = payload.mediaUrls[0] ?? null;
  }
  return undefined;
}
