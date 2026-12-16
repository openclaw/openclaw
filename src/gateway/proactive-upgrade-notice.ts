import { createDefaultDeps } from "../cli/deps.js";
import { getRuntimeConfig } from "../config/io.js";
import { resolveDeliveryTarget } from "../cron/isolated-agent/delivery-target.js";
import { postSessionNotice } from "../sessions/session-notice.js";
import { sendGatewayLifecycleNotice } from "./server-restart-sentinel-notice.js";
import {
  authorizeUpdateRunNoticeTarget,
  resolveUpdateRunNoticeTarget,
} from "./update-run-notice-target.js";

export async function postProactiveUpgradeNotice(params: {
  agentId: string;
  sessionKey: string;
  text: string;
  key: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { agentId, sessionKey, text, key, env } = params;
  const cfg = getRuntimeConfig();
  const pending = {
    ok: false as const,
    error: "No verified owner destination for the Proactive check question.",
  };
  const target = await resolveUpdateRunNoticeTarget({ cfg, sessionKey, env });
  if (target.kind === "internal") {
    const { session } = target;
    if (session.agentId !== agentId) {
      return pending;
    }
    const posted = await postSessionNotice({
      config: cfg,
      pluginId: "cron",
      generation: {
        agentId,
        sessionKey: session.canonicalKey,
        storePath: session.storePath,
        sessionId: session.entry.sessionId,
        lifecycleRevision: session.entry.lifecycleRevision ?? null,
      },
      notice: { type: "system-notice", text, data: {} },
      idempotencyKey: key,
    });
    return posted.status === "posted" ? { ok: true } : pending;
  }
  const owner = await resolveDeliveryTarget(cfg, agentId, {
    target: "owner",
    channel: "last",
    sessionKey,
  });
  if (!owner.ok) {
    return pending;
  }
  const selected = await resolveUpdateRunNoticeTarget({
    cfg,
    env,
    explicitDeliveryContext: {
      channel: owner.channel,
      to: owner.to,
      accountId: owner.accountId,
      threadId: owner.threadId,
    },
  });
  const current = authorizeUpdateRunNoticeTarget(getRuntimeConfig(), selected);
  if (current.kind !== "route") {
    return pending;
  }
  const delivered = await sendGatewayLifecycleNotice({
    ...current.route,
    cfg,
    deps: createDefaultDeps(),
    message: text,
    deliveryIntentId: key,
  });
  return delivered ? { ok: true } : pending;
}
