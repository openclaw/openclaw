import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  canonicalizeSlackApiTargetId,
  formatSlackTarget,
  parseSlackTarget,
  type SlackTarget,
} from "./src/target-parsing.js";

export type SlackPreparedRoute = Readonly<{
  requestedTo: string;
  recipientKind: "user" | "channel";
  recipientId: string;
  channelId: string;
  teamId?: string;
  threadTs?: string;
}>;

const SLACK_CONVERSATION_ID_RE = /^[CDG][A-Z0-9]+$/i;

function normalizeTeam(teamId?: string): string {
  return (teamId ?? "").trim().toUpperCase();
}

function sameSlackTarget(left: SlackTarget, right: SlackTarget): boolean {
  return (
    left.kind === right.kind &&
    canonicalizeSlackApiTargetId(left.kind, left.id).toUpperCase() ===
      canonicalizeSlackApiTargetId(right.kind, right.id).toUpperCase() &&
    normalizeTeam(left.teamId) === normalizeTeam(right.teamId)
  );
}

function parseSlackTargetSafe(raw: string): SlackTarget | undefined {
  try {
    return parseSlackTarget(raw, { defaultKind: "channel" });
  } catch {
    return undefined;
  }
}

export function captureTransportContext(result: {
  meta?: Record<string, unknown>;
}): SlackPreparedRoute | undefined {
  const route = asOptionalRecord(result.meta?.slackPreparedRoute);
  if (
    !route ||
    typeof route.requestedTo !== "string" ||
    !route.requestedTo.trim() ||
    (route.recipientKind !== "user" && route.recipientKind !== "channel") ||
    typeof route.recipientId !== "string" ||
    !route.recipientId.trim() ||
    typeof route.channelId !== "string" ||
    !route.channelId.trim() ||
    (route.teamId !== undefined && typeof route.teamId !== "string") ||
    (route.threadTs !== undefined && typeof route.threadTs !== "string")
  ) {
    return undefined;
  }
  return Object.freeze({
    requestedTo: route.requestedTo,
    recipientKind: route.recipientKind,
    recipientId: route.recipientId,
    channelId: route.channelId,
    ...(route.teamId !== undefined ? { teamId: route.teamId } : {}),
    ...(route.threadTs !== undefined ? { threadTs: route.threadTs } : {}),
  });
}

export function resolveDeliveryPlacement(params: {
  intended: { to: string; threadId?: string | number | null };
  reported: { targets: readonly string[]; threads: readonly string[] };
  contexts: readonly SlackPreparedRoute[];
}): { canonicalTo?: string } | undefined {
  const intendedTarget = parseSlackTargetSafe(params.intended.to);
  if (!intendedTarget) {
    return undefined;
  }
  const intendedThread = String(params.intended.threadId ?? "").trim();
  if (params.reported.threads.some((thread) => String(thread ?? "").trim() !== intendedThread)) {
    return undefined;
  }

  const facts = params.contexts;
  if (facts.length === 0) {
    return params.reported.targets.every((to) => {
      const reportedTarget = parseSlackTargetSafe(to);
      return Boolean(reportedTarget && sameSlackTarget(reportedTarget, intendedTarget));
    })
      ? {}
      : undefined;
  }

  const first = facts[0];
  const expectedChannelId = first.channelId.trim().toUpperCase();
  const expectedTeamNorm = normalizeTeam(first.teamId);
  const intendedTeamNorm = normalizeTeam(intendedTarget.teamId);
  if (
    facts.some((fact) => {
      const requestedTarget = parseSlackTargetSafe(fact.requestedTo);
      if (!requestedTarget || !sameSlackTarget(requestedTarget, intendedTarget)) {
        return true;
      }
      if (
        fact.recipientKind !== intendedTarget.kind ||
        canonicalizeSlackApiTargetId(fact.recipientKind, fact.recipientId).toUpperCase() !==
          canonicalizeSlackApiTargetId(intendedTarget.kind, intendedTarget.id).toUpperCase()
      ) {
        return true;
      }
      if (fact.channelId.trim().toUpperCase() !== expectedChannelId) {
        return true;
      }
      if (normalizeTeam(fact.teamId) !== expectedTeamNorm) {
        return true;
      }
      if (intendedTeamNorm && normalizeTeam(fact.teamId) !== intendedTeamNorm) {
        return true;
      }
      if (
        intendedTarget.kind === "channel" &&
        fact.channelId.trim().toUpperCase() !==
          canonicalizeSlackApiTargetId("channel", intendedTarget.id).toUpperCase()
      ) {
        return true;
      }
      if (
        intendedTarget.kind === "user" &&
        !SLACK_CONVERSATION_ID_RE.test(fact.channelId.trim()) &&
        fact.channelId.trim().toUpperCase() !== intendedTarget.id.trim().toUpperCase()
      ) {
        return true;
      }
      return false;
    })
  ) {
    return undefined;
  }

  const expectedTeamId = intendedTarget.teamId ?? first.teamId;
  const matchesTarget = (to: string): boolean => {
    const reportedTarget = parseSlackTargetSafe(to);
    if (!reportedTarget) {
      return false;
    }
    if (sameSlackTarget(reportedTarget, intendedTarget)) {
      return true;
    }
    if (reportedTarget.kind !== "channel") {
      return false;
    }
    if (
      reportedTarget.teamId &&
      normalizeTeam(reportedTarget.teamId) !== normalizeTeam(expectedTeamId)
    ) {
      return false;
    }
    return reportedTarget.id.trim().toUpperCase() === expectedChannelId;
  };

  if (!params.reported.targets.every(matchesTarget)) {
    return undefined;
  }

  if (intendedTarget.kind === "user" && SLACK_CONVERSATION_ID_RE.test(first.channelId.trim())) {
    return {
      canonicalTo: formatSlackTarget({
        teamId: expectedTeamId,
        kind: "channel",
        id: first.channelId.trim(),
        explicitKind: true,
      }),
    };
  }
  return {};
}
