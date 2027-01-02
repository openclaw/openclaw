import type { OpenClawConfig, DiscordAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import { isDiscordThreadChannelType } from "../channel-type.js";
import { ChannelType, type Client } from "../internal/discord.js";
import { buildDiscordRoutePeer } from "../monitor/route-resolution.js";
import { formatMention, parseDiscordTarget } from "../target-parsing.js";
import { DiscordAudioTransport } from "./audio-transport.js";
import { stopVoiceCaptureState } from "./capture-state.js";
import { loadVoiceChannelName, resolveDiscordVoiceRealtimeAgentContext } from "./ingress.js";
import type { DiscordVoiceMembershipTracker } from "./membership.js";
import { DAVE_RECEIVE_PASSTHROUGH_INITIAL_EXPIRY_SECONDS } from "./receive-recovery.js";
import {
  CAPTURE_FINALIZE_GRACE_MS,
  isDiscordRealtimeVoiceMode,
  isVoiceChannel,
  logVoiceVerbose,
  resolveDiscordVoiceMode,
  VOICE_CONNECT_READY_TIMEOUT_MS,
  VOICE_RECONNECT_GRACE_MS,
  type DiscordVoiceMode,
  type VoiceJoinOptions,
  type VoiceAgentSessionContext,
  type VoiceOperationResult,
  type VoiceRealtimeSession,
  type VoiceSessionGeneration,
  type VoiceSessionEntry,
} from "./session.js";
import { DiscordVoiceConversationQueue } from "./voice-conversation-input.js";
import type { DiscordVoiceReceive } from "./voice-receive.js";

const logger = createSubsystemLogger("discord/voice");

function isVoiceSessionStopped(entry: VoiceSessionEntry): boolean {
  return entry.sessionLifecycle.status === "stopped";
}

export class DiscordVoiceSessions {
  private readonly pendingStops = new Set<Promise<void>>();
  private readonly transports = new Map<string, DiscordAudioTransport>();

  async stopTransport(guildId: string, audio = this.transports.get(guildId)): Promise<void> {
    if (!audio) {
      return;
    }
    await audio.stop();
    if (this.transports.get(guildId) === audio) {
      this.transports.delete(guildId);
    }
  }

  constructor(
    private readonly params: {
      accountId: string;
      botUserId?: string;
      readConfig: () => OpenClawConfig;
      client: Client;
      destroyed: () => boolean;
      signal: AbortSignal;
      isSessionGenerationCurrent: (entry: VoiceSessionEntry) => boolean;
      getTranscripts: (entry: {
        guildId: string;
        channelId: string;
      }) => VoiceSessionEntry["transcripts"];
      discordConfig: DiscordAccountConfig;
      membership: DiscordVoiceMembershipTracker;
      onLeaveFollowState: (guildId: string) => void;
      updateChannelNames: (channels: Array<{ id: string; name: string }>) => void;
      onSessionStopped: (entry: VoiceSessionEntry, reason: string, selfStopped: boolean) => void;
      receive: DiscordVoiceReceive;
      sessions: Map<string, VoiceSessionEntry>;
    },
  ) {}

  async waitForStops(): Promise<void> {
    await Promise.allSettled(
      [...this.transports.keys()].map((guildId) => this.stopTransport(guildId)),
    );
    await Promise.allSettled(this.pendingStops);
  }

  refreshGuildRoster(guildId: string): void {
    const entry = this.params.sessions.get(guildId.trim());
    if (!entry || entry.sessionLifecycle.status === "stopped") {
      return;
    }
    this.params.membership.activate(entry, this.params.botUserId);
  }

  async resolveChannel({
    guildId,
    channelId,
  }: {
    guildId: string;
    channelId: string;
  }): Promise<
    | { ok: true; value: Awaited<ReturnType<Client["fetchChannel"]>> }
    | { ok: false; error: VoiceOperationResult }
  > {
    let channelInfo: Awaited<ReturnType<Client["fetchChannel"]>>;
    try {
      channelInfo = await this.params.client.fetchChannel(channelId);
    } catch (err) {
      return {
        ok: false,
        error: {
          ok: false,
          message: `Failed to resolve Discord channel ${channelId}: ${formatErrorMessage(err)}`,
          guildId,
          channelId,
        },
      };
    }
    if (!isVoiceChannel(channelInfo.type)) {
      return {
        ok: false,
        error: { ok: false, message: `Channel ${channelId} is not a voice channel.` },
      };
    }
    const channelGuildId = "guildId" in channelInfo ? channelInfo.guildId : undefined;
    if (channelGuildId && channelGuildId !== guildId) {
      return { ok: false, error: { ok: false, message: "Voice channel is not in this guild." } };
    }
    return { ok: true, value: channelInfo };
  }

  async joinUnlocked(
    params: { guildId: string; channelId: string },
    options?: VoiceJoinOptions,
    authority?: VoiceSessionGeneration,
  ): Promise<VoiceOperationResult> {
    const { guildId, channelId } = params;
    const voiceConfig = this.params.discordConfig.voice;
    const voiceMode = resolveDiscordVoiceMode(voiceConfig);
    const failedJoinResult = (message: string): VoiceOperationResult => ({
      ok: false,
      message,
      guildId,
      channelId,
    });

    const existing = this.params.sessions.get(guildId);
    if (existing && existing.channelId === channelId) {
      if (authority) {
        existing.generation = authority.generation;
      }
      if (
        (!options?.captureOnly || !existing.captureOnly) &&
        isDiscordRealtimeVoiceMode(voiceMode) &&
        existing.realtimeLifecycle.status !== "active" &&
        existing.realtimeLifecycle.status !== "starting"
      ) {
        const realtimeError = await this.attachRealtimeSession(existing, voiceMode, {
          requireLiveEntry: true,
          isCurrent: authority?.isCurrent,
        });
        if (realtimeError) {
          return failedJoinResult(realtimeError);
        }
      }
      logVoiceVerbose(`join: already connected to guild ${guildId} channel ${channelId}`);
      return {
        ok: true,
        message: `Already connected to ${formatMention({ channelId })}.`,
        guildId,
        channelId,
      };
    }
    if (existing) {
      logVoiceVerbose(`join: replacing existing session for guild ${guildId}`);
      await this.leave(
        { guildId },
        { preserveFollowState: options?.preserveFollowState, disposition: "abort" },
      );
    }

    const resolved = await this.resolveChannel(params);
    if (authority && !authority.isCurrent()) {
      return failedJoinResult("Discord voice join was cancelled.");
    }
    if (!resolved.ok) {
      return resolved.error;
    }
    const channelInfo = resolved.value;

    const voicePlugin = this.params.client.getPlugin("voice");
    if (!voicePlugin) {
      return { ok: false, message: "Discord voice plugin is not available." };
    }

    const { createAudioInputBudgetReader } =
      await import("openclaw/plugin-sdk/media-understanding-runtime");
    if (authority && !authority.isCurrent()) {
      return failedJoinResult("Discord voice join was cancelled.");
    }
    const readAudioInputBudget = createAudioInputBudgetReader(this.params.readConfig);
    const adapterCreator = voicePlugin.getGatewayAdapterCreator(guildId);
    const daveEncryption = voiceConfig?.daveEncryption;
    const decryptionFailureTolerance = voiceConfig?.decryptionFailureTolerance;
    const connectReadyTimeoutMs = voiceConfig?.connectTimeoutMs ?? VOICE_CONNECT_READY_TIMEOUT_MS;
    const reconnectGraceMs = voiceConfig?.reconnectGraceMs ?? VOICE_RECONNECT_GRACE_MS;
    logVoiceVerbose(
      `join: DAVE settings encryption=${daveEncryption === false ? "off" : "on"} tolerance=${
        decryptionFailureTolerance ?? "default"
      } connectTimeout=${connectReadyTimeoutMs}ms reconnectGrace=${reconnectGraceMs}ms`,
    );
    await this.stopTransport(guildId);
    if (this.params.destroyed() || authority?.isCurrent() === false) {
      return failedJoinResult("Discord voice join was cancelled.");
    }
    const audio = new DiscordAudioTransport(
      {
        guildId,
        channelId,
        group: "openclaw:" + this.params.accountId,
        selfDeaf: false,
        selfMute: false,
        daveEncryption,
        decryptionFailureTolerance,
        connectTimeoutMs: connectReadyTimeoutMs,
        reconnectGraceMs,
        captureSilenceGraceMs: voiceConfig?.captureSilenceGraceMs ?? CAPTURE_FINALIZE_GRACE_MS,
        realtime: isDiscordRealtimeVoiceMode(voiceMode),
      },
      adapterCreator,
    );
    this.transports.set(guildId, audio);
    try {
      await audio.ready;
    } catch (error) {
      await this.stopTransport(guildId);
      return failedJoinResult("Failed to join voice channel: " + formatErrorMessage(error));
    }
    if (this.params.destroyed() || authority?.isCurrent() === false) {
      await this.stopTransport(guildId);
      return failedJoinResult("Discord voice join was cancelled.");
    }

    const sessionChannelId = channelInfo.id;
    if (sessionChannelId !== channelId) {
      logVoiceVerbose(
        `join: using session channel ${sessionChannelId} for voice channel ${channelId}`,
      );
    }
    let route: ReturnType<typeof resolveAgentRoute>;
    let voiceRoute: ReturnType<typeof resolveAgentRoute>;
    let agentSessionContext: VoiceAgentSessionContext = {
      groupId: sessionChannelId,
      groupSpace: guildId,
      groupChannel: channelInfo.name ?? undefined,
    };
    let agentSessionMode: "voice" | "target" = "voice";
    let agentSessionTarget: string | undefined;
    let voiceSession: VoiceSessionEntry["voiceSession"];
    let targetUserId: string | undefined;
    try {
      const routeParams = {
        ...this.params,
        cfg: this.params.readConfig(),
        guildId,
        sessionChannelId,
        voiceConfig,
      };
      voiceRoute = resolveAgentRoute({
        ...routeParams,
        channel: "discord",
        peer: { kind: "channel", id: sessionChannelId },
      });
      route = voiceRoute;
      const ownSession = { route, agentSessionContext, retryAt: new Map<string, number>() };
      const agentSession = routeParams.voiceConfig?.agentSession;
      if (agentSession?.mode === "target") {
        const target = agentSession.target?.trim();
        if (!target) {
          throw new Error(
            'channels.discord.voice.agentSession.target is required when mode is "target"',
          );
        }
        const parsed = parseDiscordTarget(target, { defaultKind: "channel" });
        if (!parsed) {
          throw new Error(`Invalid Discord voice agent session target "${target}"`);
        }
        let peer = buildDiscordRoutePeer({
          isDirectMessage: parsed.kind === "user",
          isGroupDm: false,
          directUserId: parsed.id,
          conversationId: parsed.id,
        });
        if (parsed.kind === "user") {
          agentSessionContext = {};
          targetUserId = parsed.id;
        } else {
          const targetChannel =
            parsed.id === channelInfo.id
              ? channelInfo
              : await this.params.client.fetchChannel(parsed.id);
          const isDirectMessage = targetChannel.type === ChannelType.DM;
          const isGroupDm = targetChannel.type === ChannelType.GroupDM;
          const directUserId = isDirectMessage ? targetChannel.recipients?.[0]?.id : undefined;
          if (isDirectMessage && !directUserId) {
            throw new Error(
              `Cannot resolve DM recipient for channel ${parsed.id}; use a user: target`,
            );
          }
          peer = buildDiscordRoutePeer({
            isDirectMessage,
            isGroupDm,
            directUserId,
            conversationId: targetChannel.id,
          });
          targetUserId = directUserId;
          const { client } = this.params;
          const isThread = isDiscordThreadChannelType(targetChannel.type);
          const groupParentId = isThread ? (targetChannel.parentId ?? "") : undefined;
          agentSessionContext = isDirectMessage
            ? {}
            : {
                groupId: targetChannel.id,
                groupParentId,
                groupSpace: targetChannel.guildId,
                groupChannel: isThread
                  ? await loadVoiceChannelName(client, groupParentId)
                  : (targetChannel.name ?? undefined),
              };
        }
        route = resolveAgentRoute({
          ...routeParams,
          guildId: agentSessionContext.groupSpace,
          channel: "discord",
          peer,
        });
        agentSessionMode = "target";
        voiceSession = ownSession;
        agentSessionTarget = parsed.normalized;
      }
    } catch (err) {
      await this.stopTransport(guildId);
      return failedJoinResult(
        `Failed to resolve Discord voice agent session: ${formatErrorMessage(err)}`,
      );
    }
    logger.info(
      `discord voice: joining guild=${guildId} channel=${channelId} mode=${voiceMode} agent=${route.agentId} voiceSession=${voiceRoute.sessionKey} supervisorSession=${route.sessionKey} agentSessionMode=${agentSessionMode}${agentSessionTarget ? ` agentSessionTarget=${agentSessionTarget}` : ""} voiceModel=${voiceConfig?.model ?? "route-default"} realtimeProvider=${voiceConfig?.realtime?.provider ?? "auto"} realtimeModel=${voiceConfig?.realtime?.model ?? "provider-default"} realtimeVoice=${voiceConfig?.realtime?.speakerVoice ?? voiceConfig?.realtime?.speakerVoiceId ?? "provider-default"}`,
    );

    let stopCompletion: Promise<void> | undefined;
    let resolveRealtimeStartup: ((session: VoiceRealtimeSession | null) => void) | undefined;
    const stopEntry = (
      reason: string,
      disposition: "abort" | "text-fallback" = "abort",
      selfStopped = false,
    ): void | Promise<void> => {
      if (entry.sessionLifecycle.status === "stopped") {
        return stopCompletion;
      }
      entry.sessionLifecycle = { status: "stopped", reason };
      if (this.params.sessions.get(guildId) === entry) {
        this.params.sessions.delete(guildId);
      }
      this.params.membership.deactivate(entry);
      entry.pendingRealtime = undefined;
      resolveRealtimeStartup?.(null);
      resolveRealtimeStartup = undefined;
      audio.off("speaking", speakingHandler);
      stopVoiceCaptureState(entry.capture);
      audio.off("stopped", destroyedHandler);
      const realtimeLifecycle = entry.realtimeLifecycle;
      entry.realtimeLifecycle = {
        status: "stopped",
        reason,
      };
      let realtimeCompletion: void | Promise<void> = undefined;
      try {
        if (realtimeLifecycle.status === "starting" || realtimeLifecycle.status === "active") {
          realtimeCompletion = realtimeLifecycle.instance.close(disposition);
        }
      } catch (error) {
        logger.warn(`discord voice: realtime close failed: ${formatErrorMessage(error)}`);
      }
      const audioCompletion = this.stopTransport(guildId, audio);
      stopCompletion = Promise.allSettled([realtimeCompletion, audioCompletion]).then(() => {
        entry.conversations.close();
        this.params.onSessionStopped(entry, reason, selfStopped);
      });
      const completion = stopCompletion;
      this.pendingStops.add(completion);
      const forget = () => {
        this.pendingStops.delete(completion);
      };
      void completion.then(forget, (error: unknown) => {
        forget();
        logger.warn(`discord voice: session stop failed: ${formatErrorMessage(error)}`);
      });
      return stopCompletion;
    };

    const getTranscripts = this.params.getTranscripts;
    const entry: VoiceSessionEntry = {
      generation: authority?.generation ?? 0,
      captureOnly: options?.captureOnly === true,
      autoJoinWhenOccupied: options?.autoJoinWhenOccupied === true,
      sessionLifecycle: { status: "active" },
      guildId,
      guildName: channelInfo.guild?.name,
      channelId,
      channelName: channelInfo.name ?? undefined,
      renamedChannelIds: new Set(),
      voiceSessionKey: voiceRoute.sessionKey,
      agentSessionContext,
      route,
      voiceSession,
      targetUserId,
      audio,
      processingQueue: Promise.resolve(),
      conversations: new DiscordVoiceConversationQueue(),
      readAudioInputBudget,
      ttsStreamFallbackWarned: false,
      capture: new Map(),
      get transcripts(): VoiceSessionEntry["transcripts"] {
        return getTranscripts(entry);
      },
      receiveRecovery: {
        decryptFailureCount: 0,
        lastDecryptFailureAt: 0,
        decryptRecoveryInFlight: false,
      },
      realtimeLifecycle: { status: "inactive" },
      stop(reason, disposition) {
        return stopEntry(reason ?? `stop guild ${guildId} channel ${channelId}`, disposition);
      },
    };

    const speakingHandler = (userId: string, speaking: boolean) => {
      if (speaking) {
        void this.params.receive.handleSpeakingStart(entry, userId).catch((error: unknown) => {
          logger.warn("discord voice: capture failed: " + formatErrorMessage(error));
        });
      } else {
        this.params.receive.scheduleCaptureFinalize(entry, userId);
      }
    };
    const destroyedHandler = () => {
      void stopEntry("voice connection or audio worker stopped", "text-fallback", true);
    };
    audio.on("stopped", destroyedHandler);
    entry.audio.enablePassthrough(
      "post-join warmup",
      DAVE_RECEIVE_PASSTHROUGH_INITIAL_EXPIRY_SECONDS,
    );
    audio.on("speaking", speakingHandler);
    if (!entry.captureOnly && isDiscordRealtimeVoiceMode(voiceMode)) {
      const realtimeStartup = createDeferred<VoiceRealtimeSession | null>();
      resolveRealtimeStartup = realtimeStartup.resolve;
      entry.pendingRealtime = realtimeStartup.promise;
      let realtimeError: string | undefined;
      try {
        realtimeError = await this.attachRealtimeSession(entry, voiceMode, {
          isCurrent: authority?.isCurrent,
        });
      } catch (error) {
        await entry.stop(`realtime setup failed guild ${guildId} channel ${channelId}`);
        throw error;
      }
      if (realtimeError) {
        await entry.stop(`realtime setup failed guild ${guildId} channel ${channelId}`);
        return failedJoinResult(realtimeError);
      }
    }
    if (
      isVoiceSessionStopped(entry) ||
      this.params.destroyed() ||
      (authority && !authority.isCurrent())
    ) {
      await entry.stop(
        `${this.params.destroyed() ? "manager stopped" : "join cancelled"} during setup guild ${guildId} channel ${channelId}`,
      );
      return failedJoinResult(
        this.params.destroyed()
          ? "Discord voice manager is stopped."
          : "Discord voice join was cancelled.",
      );
    }

    this.params.sessions.set(guildId, entry);
    this.params.membership.activate(entry, this.params.botUserId);
    const sessionNameId = agentSessionContext.groupParentId ?? agentSessionContext.groupId;
    for (const id of new Set([channelId, sessionNameId ?? channelId])) {
      void loadVoiceChannelName(this.params.client, id).then((name) => {
        const isCurrent = this.params.sessions.get(guildId) === entry;
        if (name && isCurrent && !entry.renamedChannelIds.has(id)) {
          this.params.updateChannelNames([{ id, name }]);
        }
      });
    }
    entry.pendingRealtime = undefined;
    resolveRealtimeStartup?.(
      entry.realtimeLifecycle.status === "active" ? entry.realtimeLifecycle.instance : null,
    );
    resolveRealtimeStartup = undefined;
    logger.info(
      `discord voice: joined guild=${guildId} channel=${channelId} mode=${voiceMode} agent=${route.agentId} voiceSession=${voiceRoute.sessionKey} supervisorSession=${route.sessionKey} voiceModel=${voiceConfig?.model ?? "route-default"}`,
    );
    return {
      ok: true,
      message: `Joined ${formatMention({ channelId })}.`,
      guildId,
      channelId,
    };
  }

  async leave(
    params: { guildId: string; channelId?: string },
    options?: { preserveFollowState?: boolean; disposition?: "abort" | "text-fallback" },
  ): Promise<VoiceOperationResult> {
    const guildId = params.guildId.trim();
    logVoiceVerbose(`leave requested: guild ${guildId} channel ${params.channelId ?? "current"}`);
    const entry = this.params.sessions.get(guildId);
    if (!entry) {
      return { ok: false, message: "Not connected to a voice channel." };
    }
    if (params.channelId && params.channelId !== entry.channelId) {
      return { ok: false, message: "Not connected to that voice channel." };
    }
    const stopped = entry.stop(undefined, options?.disposition ?? "text-fallback");
    if (!entry.receiveRecovery.decryptRecoveryInFlight) {
      this.params.receive.daveRecoveryAttempts.delete(guildId);
    }
    if (!options?.preserveFollowState) {
      this.params.onLeaveFollowState(guildId);
    }
    await stopped;
    logVoiceVerbose(`leave: disconnected from guild ${guildId} channel ${entry.channelId}`);
    return {
      ok: true,
      message: `Left ${formatMention({ channelId: entry.channelId })}.`,
      guildId,
      channelId: entry.channelId,
    };
  }

  private async attachRealtimeSession(
    entry: VoiceSessionEntry,
    voiceMode: Exclude<DiscordVoiceMode, "stt-tts">,
    options?: { requireLiveEntry?: boolean; isCurrent?: () => boolean },
  ): Promise<string | undefined> {
    const cfg = this.params.readConfig();
    const agentContexts = new Map(
      await Promise.all(
        [...new Set([entry, entry.voiceSession ?? entry])].map(async (chat) => {
          const params = { ...this.params, cfg, entry: chat };
          return [chat, await resolveDiscordVoiceRealtimeAgentContext(params)] as const;
        }),
      ),
    );
    const isCurrent = () =>
      !isVoiceSessionStopped(entry) &&
      options?.isCurrent?.() !== false &&
      (options?.requireLiveEntry !== true || this.params.sessions.get(entry.guildId) === entry);
    if (!isCurrent()) {
      return "Discord realtime voice session stopped before startup completed.";
    }
    const { DiscordRealtimeVoiceSession } = await import("./realtime-session.runtime.js");
    const realtime = new DiscordRealtimeVoiceSession({
      ...this.params,
      cfg: this.params.readConfig(),
      agentContexts,
      entry,
      getHumanParticipantCount: () =>
        this.params.membership.countHumanParticipants(entry, this.params.botUserId),
      mode: voiceMode,
      onTerminalError: (error) => {
        logger.error(
          `discord voice: realtime session failed terminally guild=${entry.guildId} channel=${entry.channelId}: ${formatErrorMessage(error)}`,
        );
        const lifecycle = entry.realtimeLifecycle;
        if (
          options?.requireLiveEntry &&
          lifecycle.status === "starting" &&
          lifecycle.instance === realtime
        ) {
          entry.realtimeLifecycle = {
            status: "stopped",
            reason: "realtime terminal error",
          };
          void realtime.close();
        } else {
          void entry.stop("realtime terminal error");
        }
      },
      runAgentTurn: (turn) => this.params.receive.runDiscordRealtimeAgentTurn({ ...turn, entry }),
      deliverText: async (turn, text, signal) => {
        try {
          const context = await this.params.receive.resolveDiscordVoiceIngressContext(
            entry,
            turn.userId,
          );
          const assertCurrent = () => {
            signal.throwIfAborted();
            if (
              !this.params.isSessionGenerationCurrent(entry) ||
              !context ||
              context.isCurrent?.() === false ||
              context.senderIsOwner !== turn.context.senderIsOwner
            ) {
              throw new Error("Discord voice reply authorization is no longer current");
            }
          };
          assertCurrent();
          const { sendMessageDiscord } = await import("../send.outbound.js");
          await sendMessageDiscord(`channel:${entry.channelId}`, text, {
            cfg: this.params.readConfig(),
            accountId: this.params.accountId,
            assertPlatformSendAuthorized: assertCurrent,
          });
        } catch (error) {
          logger.warn(
            `discord voice: text fallback dropped guild=${entry.guildId} channel=${entry.channelId}: ${formatErrorMessage(error)}`,
          );
        }
      },
      resolveSpeakerContext: (userId) =>
        this.params.receive.resolveDiscordVoiceIngressContext(entry, userId),
    });
    entry.realtimeLifecycle = { status: "starting", instance: realtime };
    try {
      await realtime.connect();
      if (
        entry.realtimeLifecycle.status !== "starting" ||
        entry.realtimeLifecycle.instance !== realtime ||
        !isCurrent()
      ) {
        await realtime.close();
        return "Discord realtime voice session stopped before startup completed.";
      }
      entry.realtimeLifecycle = { status: "active", instance: realtime };
      return undefined;
    } catch (err) {
      await realtime.close();
      if (
        entry.realtimeLifecycle.status === "starting" &&
        entry.realtimeLifecycle.instance === realtime
      ) {
        entry.realtimeLifecycle = {
          status: "stopped",
          reason: "connect failed",
        };
      }
      return `Failed to start Discord realtime voice: ${formatErrorMessage(err)}`;
    }
  }
}
