import { randomUUID } from "node:crypto";
import type { DiscordAccountConfig, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveRealtimeVoiceAgentContextInstructions } from "openclaw/plugin-sdk/realtime-bootstrap-context";
import type { RealtimeVoiceSelectionHandle } from "openclaw/plugin-sdk/realtime-voice";
import { createSubsystemLogger, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withTimeout } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveDiscordPolicyScope } from "../group-policy.js";
import type { Client } from "../internal/discord.js";
import {
  normalizeDiscordSlug,
  resolveDiscordChannelConfigWithFallback,
  resolveDiscordGuildEntry,
  resolveDiscordMemberAccessState,
} from "../monitor/allow-list.js";
import { resolveDiscordDmCommandAccess } from "../monitor/dm-command-auth.js";
import { buildDiscordGroupSystemPrompt } from "../monitor/inbound-context.js";
import type { DiscordLivePolicyReader } from "../monitor/live-policy.js";
import { getDiscordRuntime } from "../runtime.js";
import { canReadDiscordChannelHistory } from "../send.permissions.js";
import { formatMention } from "../target-parsing.js";
import { authorizeDiscordVoiceIngress } from "./access.js";
import type { VoiceRealtimeSpeakerContext, VoiceSessionEntry } from "./session.js";
import type { DiscordVoiceSpeakerContextResolver } from "./speaker-context.js";

const DISCORD_VOICE_MESSAGE_PROVIDER = "discord-voice";
const TARGET_ACCESS_WAIT_MS = 2_000;

const logger = createSubsystemLogger("discord/voice");

export type DiscordVoiceIngressContext = VoiceRealtimeSpeakerContext & {
  isCurrent?: () => boolean;
};

type DiscordVoiceAgentTurnResult = Awaited<
  ReturnType<ReturnType<typeof getDiscordRuntime>["agent"]["runCommandFromIngress"]>
>;

function summarizeAgentTurnPayloads(
  payloads: NonNullable<DiscordVoiceAgentTurnResult["payloads"]>,
): string {
  const nonEmptyTextPayloads = payloads.filter((payload) => payload.text.trim()).length;
  const errorPayloads = payloads.filter((payload) => payload.isError === true).length;
  const mediaPayloads = payloads.filter(
    (payload) => payload.mediaUrl != null || payload.mediaUrls?.length,
  ).length;

  return `payloadCount=${payloads.length} textPayloads=${payloads.length} nonEmptyTextPayloads=${nonEmptyTextPayloads} reasoningPayloads=0 errorPayloads=${errorPayloads} mediaPayloads=${mediaPayloads}`;
}

export async function loadVoiceChannelName(client: Client, id?: string) {
  const channel = id ? await client.fetchChannel(id).catch(() => null) : null;
  return channel?.name ?? undefined;
}

async function canReadTarget(
  client: Client,
  { groupId = "", groupParentId, groupSpace = "" }: VoiceSessionEntry["agentSessionContext"],
  userId: string,
): Promise<boolean> {
  const [source, parent, guild, member] = await Promise.all([
    client.fetchChannel(groupId),
    groupParentId ? client.fetchChannel(groupParentId) : undefined,
    client.fetchGuild(groupSpace),
    client.fetchMember(groupSpace, userId),
  ]);
  const channel = groupParentId === undefined ? source : parent;
  if (!channel || !guild.rawData) {
    return false;
  }
  return await canReadDiscordChannelHistory(
    { guildId: groupSpace, userId, guild: guild.rawData, member, channel, source },
    () => client.fetchThreadMember(groupId, userId),
  );
}

async function canUseTarget(
  params: Parameters<typeof resolveDiscordVoiceIngressContext>[0],
  speaker: Awaited<ReturnType<DiscordVoiceSpeakerContextResolver["resolveIdentity"]>>,
): Promise<boolean> {
  const { entry, userId } = params;
  const session = entry.agentSessionContext;
  const { groupId = "", groupSpace, groupParentId } = session;
  const policy = await params.readPolicy?.();
  if (!groupSpace) {
    return (
      policy?.dmEnabled === true &&
      entry.targetUserId === userId &&
      (
        await resolveDiscordDmCommandAccess({
          ...policy,
          sender: speaker,
          configuredAllowFrom: policy.allowFrom,
          rest: params.client.rest,
          eventKind: "message",
        })
      ).senderAccess.allowed
    );
  }
  const access = canReadTarget(params.client, session, userId);
  const readable = await withTimeout(access, TARGET_ACCESS_WAIT_MS, "access check").catch(
    (error: unknown) => {
      logger.warn(`discord voice: target access unavailable: ${formatErrorMessage(error)}`);
      return false;
    },
  );
  if (!readable) {
    return false;
  }
  if (!session.groupChannel && resolveDiscordPolicyScope({ ...params, ...session }).hasNameRules) {
    const name = await loadVoiceChannelName(params.client, groupParentId ?? groupId);
    session.groupChannel ??= name;
    if (!session.groupChannel) {
      return false;
    }
  }
  const { groupChannel } = session;
  const sender =
    groupSpace === entry.guildId
      ? speaker
      : await params.speakerContext.resolveIdentity(groupSpace, userId);
  const guildInfo = resolveDiscordGuildEntry({
    guild: { id: groupSpace, name: "" },
    guildEntries: (policy ?? params).discordConfig.guilds,
  });
  const isThread = groupParentId !== undefined;
  const channelConfig = resolveDiscordChannelConfigWithFallback({
    guildInfo,
    channelId: groupId,
    channelName: groupChannel,
    channelSlug: normalizeDiscordSlug(groupChannel ?? ""),
    parentId: groupParentId,
    parentName: isThread ? groupChannel : undefined,
    scope: isThread ? "thread" : "channel",
  });
  const { memberRoleIds } = sender;
  const { allowNameMatching } = policy ?? {};
  const facts = { channelConfig, guildInfo, memberRoleIds, sender, allowNameMatching };
  return resolveDiscordMemberAccessState(facts).memberAllowed;
}

export async function resolveDiscordVoiceIngressContext(params: {
  readPolicy?: DiscordLivePolicyReader;
  accountId: string;
  entry: VoiceSessionEntry;
  userId: string;
  cfg: OpenClawConfig;
  discordConfig: DiscordAccountConfig;
  admissionAllowFrom?: string[];
  client: Client;
  speakerContext: DiscordVoiceSpeakerContextResolver;
}): Promise<DiscordVoiceIngressContext | null> {
  const { entry, userId } = params;
  if (!entry.guildName) {
    const guild = await params.client.fetchGuild(entry.guildId).catch(() => null);
    entry.guildName = guild?.name.trim() ? guild.name : undefined;
  }
  const speaker = await params.speakerContext.resolveContext(entry.guildId, userId);
  const access = await authorizeDiscordVoiceIngress({
    readPolicy: params.readPolicy,
    cfg: params.cfg,
    discordConfig: params.discordConfig,
    guildName: entry.guildName,
    guildId: entry.guildId,
    channelId: entry.channelId,
    channelName: entry.channelName,
    channelSlug: entry.channelName ? normalizeDiscordSlug(entry.channelName) : "",
    channelLabel: formatMention({ channelId: entry.channelId }),
    memberRoleIds: speaker.memberRoleIds,
    admissionAllowFrom: params.admissionAllowFrom,
    sender: {
      id: speaker.id,
      name: speaker.name,
      tag: speaker.tag,
    },
  });
  if (!access.ok) {
    return null;
  }
  const turn =
    entry.voiceSession && !(await canUseTarget(params, speaker)) ? entry.voiceSession : entry;
  const session = turn.agentSessionContext;
  const scope = resolveDiscordPolicyScope({ ...params, ...session });
  const needsName = session.groupSpace && scope.needsName;
  if (needsName && !session.groupChannel) {
    const id = session.groupParentId ?? session.groupId;
    const name = await loadVoiceChannelName(params.client, id);
    session.groupChannel ??= name;
  }
  const unnamed = needsName && !session.groupChannel;
  const identity = unnamed
    ? Promise.reject(new Error("channel name unavailable"))
    : params.speakerContext.resolvePolicyIdentity(session.groupSpace, userId);
  const policySpeaker = await identity.catch(async (error: unknown) => {
    logger.warn(`discord voice: policy lookup failed: ${formatErrorMessage(error)}`);
    try {
      const { sendMessageDiscord } = await import("../send.outbound.js");
      await sendMessageDiscord(
        `channel:${entry.channelId}`,
        `${formatMention({ userId })}, ${unnamed ? "I can’t reach Discord right now. Please try again in a moment." : "I couldn’t verify your Discord identity for this conversation, so I didn’t process your voice request. Try again. If it keeps happening, ask an admin to check the bot’s access to the destination."}`,
        {
          cfg: params.cfg,
          accountId: params.accountId,
          assertPlatformSendAuthorized: () => {
            if (entry.sessionLifecycle.status !== "active") {
              throw new Error("Discord voice session ended before identity notice");
            }
          },
        },
      );
    } catch (noticeError) {
      logger.warn(`discord voice: identity notice failed: ${formatErrorMessage(noticeError)}`);
    }
    return null;
  });
  if (!policySpeaker) {
    return null;
  }
  return {
    extraSystemPrompt: buildDiscordGroupSystemPrompt(access.channelConfig),
    isCurrent: access.isCurrent,
    senderIsOwner: speaker.senderIsOwner,
    ...policySpeaker,
    speakerLabel: speaker.label,
    session: turn,
  };
}

export async function runDiscordVoiceAgentTurn(params: {
  entry: VoiceSessionEntry;
  accountId: string;
  userId: string;
  message: string;
  discordConfig: DiscordAccountConfig;
  runtime: RuntimeEnv;
  context: DiscordVoiceIngressContext;
  toolsAllow?: string[];
  voiceSelection?: RealtimeVoiceSelectionHandle;
  signal?: AbortSignal;
}): Promise<string | null> {
  const { context } = params;
  if (
    params.entry.captureOnly ||
    params.entry.sessionLifecycle.status !== "active" ||
    context.isCurrent?.() === false
  ) {
    return null;
  }
  params.signal?.throwIfAborted();
  const voiceModel = normalizeOptionalString(params.discordConfig.voice?.model);
  const runId = params.voiceSelection ? randomUUID() : undefined;
  const unbind = runId
    ? params.voiceSelection?.bindRun({
        runId,
        assertCurrent: () => {
          params.signal?.throwIfAborted();
          if (
            params.entry.sessionLifecycle.status !== "active" ||
            context.isCurrent?.() === false
          ) {
            throw new Error("Discord voice access is no longer valid for this call");
          }
        },
      })
    : undefined;
  let result: DiscordVoiceAgentTurnResult;
  try {
    result = await getDiscordRuntime().agent.runCommandFromIngress(
      {
        message: params.message,
        sessionKey: context.session.route.sessionKey,
        agentId: context.session.route.agentId,
        messageChannel: "discord",
        messageProvider: DISCORD_VOICE_MESSAGE_PROVIDER,
        accountId: params.accountId,
        extraSystemPrompt: context.extraSystemPrompt,
        runContext: {
          ...context.session.agentSessionContext,
          channelContext: { chat: { voiceChannelId: params.entry.channelId } },
          senderId: params.userId,
          senderName: context.senderName,
          senderUsername: context.senderUsername,
        },
        allowModelOverride: Boolean(voiceModel),
        model: voiceModel,
        toolsAllow: params.toolsAllow,
        deliver: false,
        ...(runId ? { runId } : {}),
        ...(params.signal ? { abortSignal: params.signal } : {}),
      },
      params.runtime,
    );
  } finally {
    unbind?.();
  }
  const payloads = result.payloads ?? [];
  const text = payloads
    .map((payload) => payload.text)
    .filter((entry) => entry?.trim())
    .join("\n")
    .trim();
  if (!text) {
    logger.info(
      `discord voice: agent turn produced no speakable payloads guild=${params.entry.guildId} channel=${params.entry.channelId} voiceSession=${params.entry.voiceSessionKey} supervisorSession=${context.session.route.sessionKey} agent=${context.session.route.agentId} user=${params.userId} ${summarizeAgentTurnPayloads(payloads)}`,
    );
  }
  return text;
}

export async function resolveDiscordVoiceRealtimeAgentContext(params: {
  entry: { route: Pick<VoiceSessionEntry["route"], "agentId" | "sessionKey"> };
  cfg: OpenClawConfig;
  discordConfig: DiscordAccountConfig;
}): Promise<string | undefined> {
  const contextParams = {
    config: params.cfg,
    agentId: params.entry.route.agentId,
    sessionKey: params.entry.route.sessionKey,
    files: params.discordConfig.voice?.realtime?.bootstrapContextFiles,
    warn: (message: string) => logger.warn(`discord voice: realtime agent context: ${message}`),
  };
  return await resolveRealtimeVoiceAgentContextInstructions(contextParams);
}
