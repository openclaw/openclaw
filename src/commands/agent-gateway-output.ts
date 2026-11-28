import type { RuntimeEnv } from "../runtime.js";

export async function logAgentGatewayPayloads(
  runtime: RuntimeEnv,
  payloads: ReadonlyArray<{ text?: string; mediaUrl?: string | null; mediaUrls?: string[] }>,
): Promise<void> {
  for (const payload of payloads) {
    const { resolveSendableOutboundReplyParts } = await import("openclaw/plugin-sdk/reply-payload");
    const { formatOutboundPayloadLog } = await import("../infra/outbound/payloads.js");
    const parts = resolveSendableOutboundReplyParts({
      text: payload.text,
      mediaUrls: payload.mediaUrls,
      mediaUrl: typeof payload.mediaUrl === "string" ? payload.mediaUrl : undefined,
    });
    const out = formatOutboundPayloadLog(parts).trimEnd();
    if (out) {
      runtime.log(out);
    }
  }
}
