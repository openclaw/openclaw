import {
  isCronSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "openclaw/plugin-sdk/routing";

const UNATTENDED_WRITE_BLOCKED_TRIGGERS = new Set(["cron", "heartbeat", "memory", "overflow"]);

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

export function resolveSkillWorkshopWriteSessionBlock(context: {
  sessionKey?: string;
  runTrigger?: string;
  scheduledRun?: boolean;
}): string | undefined {
  const raw = context.sessionKey?.trim();
  const rest = raw ? (parseAgentSessionKey(raw)?.rest ?? raw).toLowerCase() : "";
  const trigger = context.runTrigger?.trim().toLowerCase();
  const blocked =
    raw && isSubagentSessionKey(raw)
      ? "subagent"
      : context.scheduledRun === true
        ? trigger === "event" || rest.startsWith("hook:")
          ? "hook"
          : "cron"
        : trigger && UNATTENDED_WRITE_BLOCKED_TRIGGERS.has(trigger)
          ? trigger
          : raw && (isCronSessionKey(raw) || rest.startsWith("cron:"))
            ? "cron"
            : rest.startsWith("hook:")
              ? "hook"
              : undefined;
  if (!blocked) {
    return undefined;
  }
  return `Learned skills can only be edited from a live primary or ACP session, not ${blocked} runs. Use action=list or action=view here, and let a primary session save reusable lessons.`;
}
