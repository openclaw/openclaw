import { randomUUID } from "node:crypto";
import type { DiscordAccountConfig, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveRealtimeVoiceAgentContextInstructions } from "openclaw/plugin-sdk/realtime-bootstrap-context";
import type { RealtimeVoiceSelectionHandle } from "openclaw/plugin-sdk/realtime-voice";
import { createSubsystemLogger, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isDiscordThreadChannelType } from "../channel-type.js";
import { resolveDiscordPolicyScope } from "../group-policy.js";
import type { Client } from "../internal/discord.js";
import { normalizeDiscordSlug } from "../monitor/allow-list.js";
import { buildDiscordGroupSystemPrompt } from "../monitor/inbound-context.js";
import type { DiscordLivePolicyReader } from "../monitor/live-policy.js";
import { buildDiscordChannelInfo } from "../monitor/message-channel-info.js";
import { getDiscordRuntime } from "../runtime.js";
import { formatMention } from "../target-parsing.js";
import { authorizeDiscordVoiceIngress } from "./access.js";
import type {
  VoiceAgentSessionContext,
  VoiceRealtimeSpeakerContext,
  VoiceSessionEntry,
} from "./session.js";
import type { DiscordVoiceSpeakerContextResolver } from "./speaker-context.js";

const DISCORD_VOICE_MESSAGE_PROVIDER = "discord-voice";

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

export async function loadVoiceSessionChannel(
  client: Client,
  known: VoiceAgentSessionContext,
): Promise<VoiceAgentSessionContext> {
  const load = async (id?: string) =>
    id ? buildDiscordChannelInfo(await client.fetchChannel(id).catch(() => null)) : null;
  const channel = await load(known.groupId);
  if (!channel) {
    return known;
  }
  const isThread = isDiscordThreadChannelType(channel.type);
  const groupParentId = isThread ? channel.parentId : undefined;
  const named = isThread ? await load(groupParentId) : channel;
  return { ...known, groupParentId, groupChannel: named?.name ?? known.groupChannel };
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
  const load = loadVoiceSessionChannel.bind(null, params.client);
  const source = { groupId: entry.channelId, groupChannel: entry.channelName };
  const { groupChannel } = await load(source);
  entry.channelName = groupChannel;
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
  let notice =
    "I couldn’t verify your Discord identity for this conversation, so I didn’t process your voice request. Try again. If it keeps happening, ask an admin to check the bot’s access to the destination.";
  const loadPolicySpeaker = async () => {
    const saved = entry.agentSessionContext;
    const own = saved.groupId === entry.channelId;
    const known = own ? { ...saved, groupChannel } : await load(saved);
    const session = known.groupChannel ? known : await load(known);
    entry.agentSessionContext = session;
    const scope = resolveDiscordPolicyScope({ ...params, ...session });
    if (session.groupSpace && !session.groupChannel && scope.needsName) {
      notice = "I can’t reach Discord right now. Please try again in a moment.";
      throw new Error("channel name unavailable");
    }
    return await params.speakerContext.resolvePolicyIdentity(session.groupSpace, userId);
  };
  const policySpeaker = await loadPolicySpeaker().catch(async (error: unknown) => {
    logger.warn(`discord voice: policy lookup failed: ${formatErrorMessage(error)}`);
    try {
      const { sendMessageDiscord } = await import("../send.outbound.js");
      await sendMessageDiscord(
        `channel:${entry.channelId}`,
        `${formatMention({ userId })}, ${notice}`,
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
        sessionKey: params.entry.route.sessionKey,
        agentId: params.entry.route.agentId,
        messageChannel: "discord",
        messageProvider: DISCORD_VOICE_MESSAGE_PROVIDER,
        accountId: params.accountId,
        extraSystemPrompt: context.extraSystemPrompt,
        runContext: {
          ...params.entry.agentSessionContext,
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
      `discord voice: agent turn produced no speakable payloads guild=${params.entry.guildId} channel=${params.entry.channelId} voiceSession=${params.entry.voiceSessionKey} supervisorSession=${params.entry.route.sessionKey} agent=${params.entry.route.agentId} user=${params.userId} ${summarizeAgentTurnPayloads(payloads)}`,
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
