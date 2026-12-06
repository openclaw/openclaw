import { createHash } from "node:crypto";
import type { WebClient } from "@slack/web-api";
import type { PluginJsonValue, PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { getSlackListenerWriteClient } from "../client.js";
import { parseSlackTarget } from "../target-parsing.js";
import { parseSlackMessageEvent } from "../types.js";
import { resolveSlackChannelConfig } from "./channel-config.js";
import type { SlackMonitorContext } from "./context.js";
import type { createSlackDurableIngress } from "./ingress.js";
import type { SlackMessageHandler } from "./message-handler.js";

// The queue can recover a received event, but Slack does not replay everything
// sent while our Socket Mode client was absent. Never turn a new installation,
// a permission change or a long-disabled account into a bulk history import.
export const SLACK_HISTORY_MAX_GAP_MS = 4 * 60 * 60 * 1000;
const CHECKPOINT_MS = 60_000;
type Ingress = ReturnType<typeof createSlackDurableIngress>;
type Target = { scope: string; team: string; channel: string; requireMention: boolean };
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
    result.set(scope, { scope, team, channel, requireMention });
  }
  return [...result.values()].sort((a, b) => Number(a.requireMention) - Number(b.requireMention));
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
    ("context_team_id" in info && info.context_team_id && info.context_team_id !== target.team)
  ) {
    return 0;
  }

  const oldest = stamp(from);
  const latest = stamp(until);
  const messages: PluginJsonValue[] = [];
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
        ("app_id" in item && item.app_id) ||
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
      // Never copy event/assistant metadata into the trusted transport envelope.
      // Native and recovered copies meet at the same (account, team, channel, ts)
      // claim in the ordinary message handler, including when both arrive at once.
      const row = {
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
  for (const message of messages.reverse()) {
    signal.throwIfAborted();
    await params.accept(target.scope, message);
  }
  return messages.length;
}

export function attachSlackHistoryDispatch(params: {
  ctx: SlackMonitorContext;
  ingress: Ingress;
  resolveClient: (team: string) => WebClient;
  handle: SlackMessageHandler;
}) {
  params.ingress.attachHistoryDispatch(async ({ scope, message }, turnAdoptionLifecycle) => {
    const ctx = await params.ctx.readRuntimeContext();
    if (ctx.installationIdentity.kind === "degraded") {
      throw new Error("Waiting for Slack identity before history dispatch");
    }
    const target = slackHistoryTargets(ctx).find((entry) => entry.scope === scope);
    const event = parseSlackMessageEvent(message);
    if (!target || event?.channel !== target.channel) {
      return; // Account or room policy changed while the row was queued.
    }
    const teamId = target.team;
    const client = params.resolveClient(teamId);
    const clientOptions = ctx.app.webClientOptions;
    const eventScope =
      ctx.installationIdentity.kind === "enterprise"
        ? {
            teamId,
            client,
            clientOptions,
            writeClient: getSlackListenerWriteClient({
              listenerClient: client,
              teamId,
              clientOptions,
            }),
          }
        : undefined;
    // In particular, do NOT set wasMentioned or mark a history row as signed.
    await params.handle(event, {
      source: "message",
      senderAuthentication: "asserted",
      awaitDispatch: true,
      eventScope,
      turnAdoptionLifecycle,
    });
  });
}

export function startSlackHistoryRecovery(params: {
  scheduler: PluginServiceSchedulerV1;
  ctx: TargetContext;
  checkpoint: Pick<PluginStateKeyedStore<number>, "lookup" | "register">;
  resolveClient: (team: string) => WebClient;
  accept: Ingress["acceptHistoryEvent"];
  log: (message: string) => void;
}) {
  const { scheduler, ctx, checkpoint } = params;
  const until = scheduler.now();
  const targets = slackHistoryTargets(ctx);
  if (targets.length === 0) {
    return;
  }
  const caughtUp = new Set<string>();
  let firstPass = true;
  // Only checkpoint while this connection is live. If a process dies after
  // enqueuing some messages, the next pass safely overlaps the same gap.
  scheduler.schedule({
    id: "socket-history",
    delayMs: 0,
    everyMs: CHECKPOINT_MS,
    async run() {
      const observedAt = scheduler.now();
      let saved = 0;
      for (const target of targets) {
        if (scheduler.signal.aborted) {
          return;
        }
        try {
          if (!caughtUp.has(target.scope)) {
            const from = await checkpoint.lookup(target.scope);
            if (from !== undefined) {
              const count = await recoverSlackHistoryWindow({
                target,
                bot: ctx.botUserId,
                client: params.resolveClient(target.team),
                from,
                until,
                signal: scheduler.signal,
                accept: params.accept,
              });
              if (count) {
                params.log(
                  "slack: queued " + count + " socket-gap message(s) for normal admission",
                );
              }
            }
            caughtUp.add(target.scope);
          }
          scheduler.signal.throwIfAborted();
          await checkpoint.register(target.scope, observedAt);
          saved++;
        } catch {
          if (!scheduler.signal.aborted) {
            params.log("slack: socket history recovery incomplete; retaining checkpoint for retry");
          }
        }
      }
      if (firstPass) {
        params.log(
          `slack: saved socket checkpoints for ${saved} of ${targets.length} configured channels`,
        );
        firstPass = false;
      }
    },
  });
}
