import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import { resolveSessionKey } from "../../config/sessions/session-key.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeMainKey } from "../../routing/session-key.js";
import type { MsgContext } from "../templating.js";

export function selectStoredSession(cfg: OpenClawConfig, ctx: MsgContext, sessionKey: string) {
  return cfg.session?.scope === "global"
    ? selectReplySession(cfg, { ...ctx, SessionKey: sessionKey })
    : {
        agentId: resolveSessionAgentId({
          sessionKey,
          config: cfg,
          fallbackAgentId: ctx.AgentId,
        }),
        sessionKey,
      };
}

export function selectReplySession(cfg: OpenClawConfig, ctx: MsgContext) {
  const agentId = resolveSessionAgentId({
    sessionKey: ctx.SessionKey,
    config: cfg,
    fallbackAgentId: ctx.AgentId,
  });
  return {
    agentId,
    sessionKey: canonicalizeMainSessionAlias({
      cfg,
      agentId,
      sessionKey: resolveSessionKey(
        cfg.session?.scope ?? "per-sender",
        ctx,
        normalizeMainKey(cfg.session?.mainKey),
        agentId,
      ),
    }),
  };
}
