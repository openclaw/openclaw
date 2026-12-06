import { createHash } from "node:crypto";
import { WebAPIPlatformError, type WebClient } from "@slack/web-api";
import type { PluginJsonValue } from "openclaw/plugin-sdk/plugin-entry";
import { parseSlackTarget } from "../target-parsing.js";
import { resolveSlackChannelConfig } from "./channel-config.js";
import type { SlackMonitorContext } from "./context.js";
import type { createSlackDurableIngress } from "./ingress.js";

// The queue can recover a received event, but Slack does not replay everything
// sent while our Socket Mode client was absent. Never turn a new installation,
// a permission change or a long-disabled account into a bulk history import.
export const SLACK_HISTORY_MAX_GAP_MS = 4 * 60 * 60 * 1000;
type Ingress = ReturnType<typeof createSlackDurableIngress>;
type Target = {
  scope: string;
  team: string;
  enterprise?: string;
  channel: string;
  requireMention: boolean;
};
type TargetContext = Pick<
  SlackMonitorContext,
  | "accountId"
  | "installationIdentity"
  | "botUserId"
  | "channelsConfig"
  | "defaultRequireMention"
  | "groupPolicy"
>;

export function slackHistoryTargets(ctx: TargetContext): Target[] {
  const identity = ctx.installationIdentity;
  if (identity.kind === "degraded" || !ctx.botUserId || ctx.groupPolicy === "disabled") {
    return [];
  }
  const result = new Map<string, Target>();
  for (const key of Object.keys(ctx.channelsConfig ?? {})) {
    // Only explicit room IDs. Do not enumerate memberships, follow names,
    // inspect DMs, or infer a workspace from a bare ID on a Grid install.
    if (!/^(?:team:T[A-Z0-9]+:channel:)?C[A-Z0-9]{8,}$/.test(key)) {
      continue;
    }
    const target = parseSlackTarget(key);
    if (!target || target.kind !== "channel") {
      continue;
    }
    const channel = target.id;
    const team = identity.kind === "workspace" ? identity.teamId : target.teamId;
    if (!team || (target.teamId && team !== target.teamId)) {
      continue;
    }
    const channelConfig = resolveSlackChannelConfig({
      channelId: channel,
      teamId: team,
      allowUnscoped: identity.kind !== "enterprise",
      channels: ctx.channelsConfig,
      defaultRequireMention: ctx.defaultRequireMention,
    });
    if (!channelConfig?.allowed || channelConfig.matchKey !== key) {
      continue;
    }
    const requireMention = channelConfig.requireMention;
    // The key is also an ingress ID. Keep it bounded and do not put user lists in logs.
    const scope = createHash("sha256")
      .update(
        JSON.stringify([
          ctx.accountId,
          identity.kind,
          identity.enterpriseId,
          identity.apiAppId,
          ctx.botUserId,
          team,
          channel,
          requireMention,
          ctx.groupPolicy,
          channelConfig.users,
        ]),
      )
      .digest("hex");
    result.set(scope, { scope, team, enterprise: identity.enterpriseId, channel, requireMention });
  }
  return [...result.values()].toSorted(
    (a, b) => Number(a.requireMention) - Number(b.requireMention),
  );
}

function stamp(ms: number) {
  return Math.floor(ms / 1000) + "." + String(ms % 1000).padStart(3, "0") + "000";
}

export async function recoverSlackHistoryWindow(params: {
  target: Target;
  bot: string;
  client: WebClient;
  from: number;
  until: number;
  signal: AbortSignal;
  accept: Ingress["acceptHistoryEvent"];
}) {
  const { target, bot, client, from, until, signal } = params;
  if (
    !Number.isSafeInteger(from) ||
    from <= 0 ||
    from >= until ||
    until - from > SLACK_HISTORY_MAX_GAP_MS
  ) {
    return 0;
  }
  signal.throwIfAborted();
  const { channel: info } = await client.conversations.info({ channel: target.channel });
  if (
    info?.id !== target.channel ||
    !info.is_member ||
    info.is_im ||
    info.is_mpim ||
    info.is_archived ||
    info.is_ext_shared ||
    ("is_pending_ext_shared" in info && info.is_pending_ext_shared)
  ) {
    return 0;
  }
  // Grid returns the enterprise as the context of an org-shared channel even
  // for a workspace installation. Verify BOTH the org and the exact workspace.
  // A matching org alone does not grant access to any of its other workspaces.
  const context = "context_team_id" in info ? info.context_team_id : undefined;
  if (context && context !== target.team) {
    const teams = "shared_team_ids" in info ? info.shared_team_ids : undefined;
    if (
      !target.enterprise ||
      context !== target.enterprise ||
      !("is_org_shared" in info && info.is_org_shared === true) ||
      !Array.isArray(teams) ||
      !teams.includes(target.team)
    ) {
      return 0;
    }
  }

  const oldest = stamp(from);
  const latest = stamp(until);
  const messages: PluginJsonValue[] = [];
  const humanSenders = new Map<string, boolean>();
  let cursor: string | undefined;
  // Never feed truncated history in reverse order or advance past an unscanned page.
  for (let page = 0; page < 3; page++) {
    signal.throwIfAborted();
    const response = await client.conversations.history({
      channel: target.channel,
      oldest,
      latest,
      limit: 100,
      inclusive: true,
      cursor,
    });
    for (const item of response.messages ?? []) {
      if (
        item.type !== "message" ||
        !item.ts ||
        !/^\d{10}\.\d{6}$/.test(item.ts) ||
        item.ts < oldest ||
        item.ts > latest ||
        (item.thread_ts && item.thread_ts !== item.ts) ||
        ("parent_user_id" in item && item.parent_user_id) ||
        (item.subtype && item.subtype !== "file_share") ||
        item.bot_id ||
        item.bot_profile ||
        item.edited ||
        !item.user ||
        !/^[UW][A-Z0-9]+$/.test(item.user) ||
        item.user === bot ||
        (item.team && item.team !== target.team) ||
        item.reply_users?.includes(bot) ||
        (!item.text?.trim() && !item.files?.length) ||
        item.text?.trimStart().startsWith("/") ||
        (target.requireMention && !item.text?.includes("<@" + bot + ">"))
      ) {
        continue;
      }
      // Slack also sets app_id on a post sent on behalf of a human. Never
      // replay an unsolicited integration post. For an explicitly addressed
      // request, confirm the real user via this installation before admission.
      if ("app_id" in item && item.app_id) {
        if (!item.text?.includes("<@" + bot + ">") || item.team !== target.team) {
          continue;
        }
        if (!humanSenders.has(item.user) && humanSenders.size < 10) {
          signal.throwIfAborted();
          const { user } = await client.users.info({ user: item.user }).catch((error: unknown) => {
            // Missing access to one profile must not strand unrelated channel
            // posts. A transient error should still retry the checkpoint.
            if (
              error instanceof WebAPIPlatformError &&
              (error.data.error === "missing_scope" || error.data.error === "user_not_found")
            ) {
              return { user: undefined };
            }
            throw error;
          });
          humanSenders.set(
            item.user,
            user?.id === item.user &&
              user.is_bot === false &&
              !user.is_app_user &&
              !user.deleted &&
              !user.is_stranger &&
              (user.team_id === target.team ||
                (Boolean(target.enterprise) &&
                  user.enterprise_user?.enterprise_id === target.enterprise)),
          );
        }
        if (!humanSenders.get(item.user)) {
          continue;
        }
      }
      // Never copy event/assistant metadata into the trusted transport envelope.
      // Native and recovered copies meet at the same (account, team, channel, ts)
      // claim in the ordinary message handler, including when both arrive at once.
      const row: Record<string, unknown> = {
        type: "message",
        channel: target.channel,
        team: target.team,
        ts: item.ts,
        user: item.user,
        text: item.text ?? "",
        channel_type: info.is_private ? "group" : "channel",
        ...(item.files?.length ? { files: item.files } : {}),
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      };
      // SAFETY: only scalars and the Web API's decoded JSON file and attachment arrays.
      messages.push(row as PluginJsonValue);
    }
    cursor = response.response_metadata?.next_cursor?.trim();
    if (!cursor && !response.has_more) {
      break;
    }
    if (!cursor || page === 2) {
      throw new Error("Slack socket gap exceeds the history recovery bound");
    }
  }
  for (const message of messages.toReversed()) {
    signal.throwIfAborted();
    await params.accept(target.scope, message);
  }
  return messages.length;
}
