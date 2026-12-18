import { z } from "zod";
import { listAgentEntries } from "../agents/agent-roster.js";
import { tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import {
  buildAgentMainSessionKey,
  DEFAULT_AGENT_ID,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import type { OpenClawConfig } from "./types.openclaw.js";
import { OpenClawSchemaShape } from "./zod-schema.root-shape.js";

export const OpenClawSchema = z.strictObject(OpenClawSchemaShape).superRefine((cfg, ctx) => {
  const config = cfg as OpenClawConfig;
  const agents = listAgentEntries(config);
  const agentIds = new Set(agents.map((agent) => agent.id));
  const effectiveAgentIds = new Set(agents.map((agent) => normalizeAgentId(agent.id)));
  if (agents.length === 0) {
    effectiveAgentIds.add("main");
  }

  const explicitTargets = [
    {
      path: ["agents", "defaults", "systemAgent", "agentId"],
      agentId: cfg.agents?.defaults?.systemAgent?.agentId,
    },
    { path: ["talk", "agentId"], agentId: cfg.talk?.agentId },
  ] as const;
  for (const target of explicitTargets) {
    if (
      typeof target.agentId === "string" &&
      !effectiveAgentIds.has(normalizeAgentId(target.agentId))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...target.path],
        message: `Unknown agent id "${target.agentId}" (not in agents.entries).`,
      });
    }
  }

  const notificationSessionKey = cfg.gateway?.nodes?.notifications?.sessionKey;
  if (typeof notificationSessionKey === "string") {
    const issuePath = ["gateway", "nodes", "notifications", "sessionKey"];
    const parsed = parseAgentSessionKey(notificationSessionKey);
    if (!parsed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issuePath,
        message: `"${notificationSessionKey}" is not an agent session key (agent:<id>:<session>).`,
      });
    } else if (!effectiveAgentIds.has(normalizeAgentId(parsed.agentId))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: issuePath,
        message: `Unknown agent id "${parsed.agentId}" (not in agents.entries).`,
      });
    } else if (cfg.session?.scope === "global") {
      const owner = tryResolveAmbientOwnerAgentId(config);
      const globalTarget = owner
        ? buildAgentMainSessionKey({ agentId: owner, mainKey: cfg.session?.mainKey })
        : undefined;
      if (`agent:${normalizeAgentId(parsed.agentId)}:${parsed.rest}` !== globalTarget) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: issuePath,
          message:
            'With session.scope "global" every notification goes to the one global session, owned by the system agent. Set the system agent\'s main session key, or unset it.',
        });
      }
    }
  }

  if (agents.length > 0) {
    for (const [idx, { agentId }] of (cfg.bindings ?? []).entries()) {
      if (agentId !== DEFAULT_AGENT_ID && !effectiveAgentIds.has(normalizeAgentId(agentId))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bindings", idx, "agentId"],
          message: `Unknown agent id "${agentId}" (not in agents.entries).`,
        });
      }
    }
  }

  const broadcast = cfg.broadcast;
  if (!broadcast) {
    return;
  }

  for (const [peerId, entry] of Object.entries(broadcast)) {
    if (
      peerId === "strategy" ||
      typeof entry !== "object" ||
      (agents.length === 0 && !/^[a-z][a-z0-9_-]*:.+$/i.test(peerId))
    ) {
      continue;
    }
    const ids = Array.isArray(entry) ? entry : entry.agents;
    for (const [idx, agentId] of ids.entries()) {
      if (!agentIds.has(agentId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["broadcast", peerId, ...(Array.isArray(entry) ? [] : ["agents"]), idx],
          message: `Unknown agent id "${agentId}" (not in agents.entries).`,
        });
      }
    }
  }
});
