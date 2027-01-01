import {
  isCronSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "openclaw/plugin-sdk/routing";

export function resolveSkillWorkshopToolConstructionBlock(context: {
  sandboxed?: boolean;
}): { detail: string; fix: string } | undefined {
  if (context.sandboxed) {
    return {
      detail: '"skill_workshop" is unavailable in sandboxed runs.',
      fix: "Use a non-sandboxed session for this agent, or manage its learned skills with the openclaw skills workshop CLI.",
    };
  }
  return undefined;
}

export function resolveSkillWorkshopWriteSessionBlock(sessionKey?: string): string | undefined {
  const raw = sessionKey?.trim();
  if (!raw) {
    return undefined;
  }
  const rest = (parseAgentSessionKey(raw)?.rest ?? raw).toLowerCase();
  const blocked =
    isSubagentSessionKey(raw) || rest.includes(":subagent:")
      ? "subagent"
      : isCronSessionKey(raw) || rest.startsWith("cron:")
        ? "cron"
        : rest.startsWith("hook:")
          ? "hook"
          : undefined;
  if (!blocked) {
    return undefined;
  }
  return `Learned skills can only be edited from a live primary or ACP session, not ${blocked} runs. Use action=list or action=view here, and let a primary session save reusable lessons.`;
}
