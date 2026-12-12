import type { DiscordAccountConfig, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";
import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { createSubsystemLogger, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { formatErrorMessage } from "openclaw/plugin-sdk/ssrf-runtime";
import type { APIVoiceState, Client } from "../internal/discord.js";
import type { DiscordLivePolicyReader } from "../monitor/live-policy.js";
import { formatMention } from "../target-parsing.js";
import { resolveDiscordVoiceEnabled } from "./config.js";
import { DiscordVoiceMembershipTracker } from "./membership.js";
import { resolveDiscordVoiceAccess, resolveDiscordVoiceAccessTarget } from "./owner-access.js";
import {
  countDiscordVoiceHumanParticipants,
  createDiscordVoiceOccupancyWatcher,
  listDiscordVoiceParticipantStates,
} from "./participant-context.js";
import {
  logVoiceVerbose,
  type VoiceGuildLifecycle,
  type VoiceJoinOptions,
  type VoiceOperationResult,
  type VoiceSessionEntry,
} from "./session.js";
import { DiscordVoiceSpeakerContextResolver } from "./speaker-context.js";
import {
  bindDiscordCaptureReceipts,
  resolveDiscordTranscriptsCapture,
} from "./transcripts-source.js";
import {
  DiscordVoiceFollowing,
  normalizeVoiceChannelResidencies,
  type VoiceChannelResidency,
} from "./voice-following.js";
import { DiscordVoiceReceive } from "./voice-receive.js";
import { DiscordVoiceSessions } from "./voice-session.js";

const logger = createSubsystemLogger("discord/voice");
const VOICE_JOIN_CANCELLED = "Discord voice join was cancelled.";
// Credential and Discord access failures cannot clear without operator action.
const DISCORD_VOICE_FATAL_AUTOJOIN_ERROR_PATTERNS = [
  "api key missing",
  "incorrect api key",
  "invalid api key",
  "unauthorized",
  "authentication",
  "permission denied",
  "forbidden",
  "missing access",
  "missing permissions",
];
// Other failures retry with bounded backoff. Voice-state events (including the bot's
// own leave after a failed start) otherwise re-enqueue a join about once a second.
const AUTOJOIN_RETRY_BASE_MS = 5_000;
const AUTOJOIN_RETRY_MAX_MS = 10 * 60_000;

function isFatalAutoJoinFailure(message: string): boolean {
  const normalized = message.toLowerCase();
  return DISCORD_VOICE_FATAL_AUTOJOIN_ERROR_PATTERNS.some((pattern) =>
    normalized.includes(pattern),
  );
}

type AutoJoinFailure = { message: string; failures: number; retryAtMs: number };

type CaptureJoinOrigin = {
  isCurrent: () => boolean;
  isResidencyUnchanged: () => boolean;
};

export class DiscordVoiceManager {
  private readonly sessions = new Map<string, VoiceSessionEntry>();
  private readonly guildLifecycles = new Map<string, VoiceGuildLifecycle>();
  private nextGuildGeneration = 0;
  private readonly joinTasks = new Map<string, Promise<void>>();
  private readonly botUserId?: string;
  private readonly client: Client;
  private readonly voiceEnabled: boolean;
  private readonly autoJoinTasks = new Map<string, Promise<void>>();
  // Cleared by any successful join (including /vc join) and by manager rebuild on config reload.
  private readonly autoJoinFailures = new Map<string, AutoJoinFailure>();
  private readonly autoJoinRetries: PluginServiceSchedulerV1;
  readonly readPolicy?: DiscordLivePolicyReader;
  private readonly membership: DiscordVoiceMembershipTracker;
  private readonly allowedChannels: VoiceChannelResidency[] | null;
  private readonly autoJoinChannels: VoiceChannelResidency[];
  private readonly following: DiscordVoiceFollowing;
  private readonly receive: DiscordVoiceReceive;
  private readonly voiceSessions: DiscordVoiceSessions;
  private readonly getTranscripts: (target: {
    guildId: string;
    channelId: string;
  }) => ReturnType<typeof resolveDiscordTranscriptsCapture>;
  // Room watchers outlive individual bot sessions; only unsubscribe/destroy retires them.
  private readonly occupancyWatchers = new Set<{ guildId: string; refresh: () => void }>();
  private destroyed = false;
  private readonly abort = new AbortController();

  constructor(params: {
    scheduler: PluginServiceSchedulerV1;
    readPolicy?: DiscordLivePolicyReader;
    client: Client;
    /** Reads the current runtime config, so hot-reloaded media, model and TTS settings apply. */
    readConfig: () => OpenClawConfig;
    discordConfig: DiscordAccountConfig;
    accountId: string;
    runtime: RuntimeEnv;
    botUserId?: string;
  }) {
    this.client = params.client;
    this.readPolicy = params.readPolicy;
    this.botUserId = params.botUserId;
    this.autoJoinRetries = params.scheduler.scope();
    this.voiceEnabled = resolveDiscordVoiceEnabled(params.discordConfig.voice);
    this.getTranscripts = ({ guildId, channelId }) =>
      this.destroyed
        ? undefined
        : resolveDiscordTranscriptsCapture(
            { guildId, channelId, accountId: params.accountId },
            this,
          );
    const { admissionAllowFrom, ownerAllowFrom } = resolveDiscordVoiceAccess({
      ...params,
      cfg: params.readConfig(),
    });
    this.allowedChannels =
      params.discordConfig.voice?.allowedChannels === undefined
        ? null
        : normalizeVoiceChannelResidencies(params.discordConfig.voice.allowedChannels);
    this.autoJoinChannels = normalizeVoiceChannelResidencies(params.discordConfig.voice?.autoJoin);
    const speakerContext = new DiscordVoiceSpeakerContextResolver({
      client: params.client,
      ownerAllowFrom,
    });
    this.membership = new DiscordVoiceMembershipTracker(
      params.client,
      speakerContext,
      params.accountId,
    );
    this.receive = new DiscordVoiceReceive({
      ...params,
      bindCaptureReceipts: ({ guildId, channelId }) =>
        bindDiscordCaptureReceipts({ accountId: params.accountId, guildId, channelId }, this),
      readPolicy: this.readPolicy,
      admissionAllowFrom,
      sessions: this.sessions,
      isEntryCurrent: (entry) => this.isEntryCurrent(entry),
      isFollowOwnedGuild: (guildId) => this.following.isFollowOwnedGuild(guildId),
      join: (entry, options) => this.join(entry, options),
      leave: (entry, options) => this.leave(entry, options),
      membership: this.membership,
      speakerContext,
    });
    this.following = new DiscordVoiceFollowing({
      ...params,
      allowedChannels: this.allowedChannels,
      autoJoinChannels: this.autoJoinChannels,
      daveRecoveryAttempts: this.receive.daveRecoveryAttempts,
      stopTransport: (guildId) => this.voiceSessions.stopTransport(guildId),
      sessions: this.sessions,
      hasVoiceLifecycle: (guildId) => {
        const lifecycle = this.guildLifecycles.get(guildId);
        return lifecycle?.status === "starting" || lifecycle?.status === "active";
      },
      isAllowedVoiceChannel: (entry) => this.isAllowedVoiceChannel(entry),
      join: (entry, options) => this.join(entry, options),
      leave: (entry, options) => this.leave(entry, options),
      voiceEnabled: this.voiceEnabled,
    });
    this.voiceSessions = new DiscordVoiceSessions({
      ...params,
      signal: this.abort.signal,
      isSessionGenerationCurrent: (entry) =>
        this.guildLifecycles.get(entry.guildId)?.generation === entry.generation,
      destroyed: () => this.destroyed,
      getTranscripts: this.getTranscripts,
      membership: this.membership,
      onLeaveFollowState: (guildId) => this.following.clearFollowedGuild(guildId),
      onSessionStopped: (entry, reason) => {
        const lifecycle = this.guildLifecycles.get(entry.guildId);
        if (lifecycle?.status === "active" && lifecycle.instance === entry) {
          this.guildLifecycles.set(entry.guildId, {
            status: "stopped",
            generation: lifecycle.generation,
            reason,
          });
        }
      },
      receive: this.receive,
      sessions: this.sessions,
    });
  }

  refreshGuildRoster(guildId: string): void {
    this.voiceSessions.refreshGuildRoster(guildId);
  }

  watchChannelOccupancy(
    params: { guildId: string; channelId: string },
    listener: (state: { occupied: boolean }) => void,
  ): () => void {
    if (this.destroyed) {
      return () => undefined;
    }
    const watcher = createDiscordVoiceOccupancyWatcher(
      { ...params, client: this.client, botUserId: this.botUserId },
      listener,
    );
    this.occupancyWatchers.add(watcher);
    watcher.refresh();
    return () => {
      this.occupancyWatchers.delete(watcher);
    };
  }

  private reconcileChannelOccupancy(guildId?: string): void {
    for (const watcher of this.occupancyWatchers) {
      if (!guildId || watcher.guildId === guildId) {
        watcher.refresh();
      }
    }
  }

  async autoJoin(): Promise<void> {
    if (!this.voiceEnabled || this.destroyed) {
      return;
    }
    this.reconcileChannelOccupancy();
    const entriesByGuild = new Map<string, VoiceChannelResidency>();
    const duplicateGuilds = new Set<string>();
    for (const entry of this.autoJoinChannels) {
      if (entriesByGuild.has(entry.guildId)) {
        duplicateGuilds.add(entry.guildId);
      }
      entriesByGuild.set(entry.guildId, entry);
    }

    logVoiceVerbose(
      `autoJoin: ${this.autoJoinChannels.length} entries, ${entriesByGuild.size} guilds`,
    );
    for (const guildId of duplicateGuilds) {
      const selected = entriesByGuild.get(guildId);
      if (selected) {
        logger.warn(
          `discord voice: autoJoin has multiple entries for guild ${guildId}; using channel ${selected.channelId}`,
        );
      }
    }

    for (const entry of entriesByGuild.values()) {
      await this.enqueueAutoJoin(entry);
    }
    await this.following.startReconciliation();
  }

  async reconcileAutoJoinGuild(guildId: string): Promise<void> {
    this.reconcileChannelOccupancy(guildId);
    const entry = this.resolveAutoJoinTarget(guildId);
    if (!entry?.whenOccupied || !this.voiceEnabled || this.destroyed) {
      return;
    }
    await this.enqueueAutoJoin(entry);
  }

  status(): VoiceOperationResult[] {
    return Array.from(this.guildLifecycles.values())
      .filter((lifecycle) => lifecycle.status === "active")
      .filter(({ instance }) => this.isEntryCurrent(instance))
      .map(({ instance: session }) => ({
        ok: true,
        message: `connected: guild ${session.guildId} channel ${session.channelId}`,
        warning: session.transcripts?.warning,
        guildId: session.guildId,
        channelId: session.channelId,
      }));
  }

  isAllowedVoiceChannel(params: { guildId: string; channelId: string }): boolean {
    const guildId = params.guildId.trim();
    const channelId = params.channelId.trim();
    return (
      this.allowedChannels === null ||
      this.allowedChannels.some(
        (entry) => entry.guildId === guildId && entry.channelId === channelId,
      )
    );
  }

  async resolveAccessTarget(params: { guildId: string; channelId: string }) {
    return await resolveDiscordVoiceAccessTarget({ ...params, client: this.client });
  }

  hasRealtimeCapture(target: { guildId: string; channelId: string }): boolean {
    const entry = this.sessions.get(target.guildId);
    return (
      entry?.channelId === target.channelId &&
      this.isEntryCurrent(entry) &&
      entry.realtimeLifecycle.status === "active"
    );
  }

  startTranscriptsCapture(target: { guildId: string; channelId: string }) {
    return this.join(target, { captureOnly: true });
  }

  async stopTranscriptsCapture(target: { guildId: string; channelId: string }): Promise<void> {
    const lifecycle = this.guildLifecycles.get(target.guildId);
    if (lifecycle?.status !== "starting" && lifecycle?.status !== "active") {
      return;
    }
    if (lifecycle.instance.channelId === target.channelId && lifecycle.instance.captureOnly) {
      await this.leave(target, { captureRetirement: true });
    }
  }

  join(
    params: { guildId: string; channelId: string },
    options?: VoiceJoinOptions,
  ): Promise<VoiceOperationResult> {
    const target = { guildId: params.guildId.trim(), channelId: params.channelId.trim() };
    const capture = options?.captureOnly ? this.getTranscripts(target) : undefined;
    const residency = this.guildLifecycles.get(target.guildId);
    // Configured conversation handoffs retain this source subscription and residency,
    // rather than borrowing a fresh subscription or a newer join's transport ownership.
    return this.joinOwned(
      params,
      options,
      options?.captureOnly
        ? {
            isCurrent: () =>
              capture !== undefined &&
              // A recording handoff retains pending transport work for this admitted source.
              this.getTranscripts(target)?.subscriptionToken === capture.subscriptionToken &&
              (capture.started || residency?.status !== "starting" || !residency.cancelled),
            isResidencyUnchanged: () => this.guildLifecycles.get(target.guildId) === residency,
          }
        : undefined,
    );
  }

  private async joinOwned(
    params: { guildId: string; channelId: string },
    options?: VoiceJoinOptions,
    captureOrigin?: CaptureJoinOrigin,
  ): Promise<VoiceOperationResult> {
    if (this.destroyed) {
      return { ok: false, message: "Discord voice manager is stopped." };
    }
    if (!this.voiceEnabled) {
      return {
        ok: false,
        message: "Discord voice is disabled (channels.discord.voice.enabled).",
      };
    }
    const guildId = params.guildId.trim();
    const channelId = params.channelId.trim();
    if (!guildId || !channelId) {
      return { ok: false, message: "Missing guildId or channelId." };
    }
    if (!this.isAllowedVoiceChannel({ guildId, channelId })) {
      logger.warn(
        `discord voice: join rejected for non-allowed channel guild=${guildId} channel=${channelId}`,
      );
      return {
        ok: false,
        message: `${formatMention({ channelId })} is not allowed by channels.discord.voice.allowedChannels.`,
        guildId,
        channelId,
      };
    }
    logVoiceVerbose(`join requested: guild ${guildId} channel ${channelId}`);
    const captureIsCurrent = () => captureOrigin?.isCurrent() ?? true;
    let deferredTargetValidated = false;
    while (true) {
      const activeJoinTask = this.joinTasks.get(guildId);
      if (activeJoinTask) {
        logVoiceVerbose(
          `join: waiting for active guild join guild ${guildId} channel ${channelId}`,
        );
        await activeJoinTask;
        continue;
      }
      if (this.destroyed) {
        return { ok: false, message: "Discord voice manager is stopped.", guildId, channelId };
      }
      // A queued recovery must not invalidate the manual join it just waited behind.
      if (!captureIsCurrent()) {
        return { ok: false, message: VOICE_JOIN_CANCELLED, guildId, channelId };
      }
      if (options?.captureOnly && !deferredTargetValidated) {
        const entry = this.sessions.get(guildId);
        const liveTarget = entry?.channelId === channelId && this.isEntryCurrent(entry);
        if (!liveTarget && (entry || this.resolveAutoJoinTarget(guildId))) {
          const resolved = await this.voiceSessions.resolveChannel({ guildId, channelId });
          if (this.destroyed || !captureIsCurrent()) {
            return { ok: false, message: VOICE_JOIN_CANCELLED, guildId, channelId };
          }
          if (!resolved.ok) {
            return resolved.error;
          }
          // Validation claims no residency. Reread joins and entries after the lookup;
          // never scan an old entry or displace a newer transport with this capture.
          deferredTargetValidated = true;
          continue;
        }
      }
      break;
    }
    if (captureOrigin) {
      const entry = this.sessions.get(guildId);
      const autoJoin = this.resolveAutoJoinTarget(guildId);
      // Recheck after queued joins, before claiming a generation: a valid capture
      // never displaces existing or configured residency, including during recovery.
      // A transport left during validation does not turn a dormant start into a join.
      if (
        entry ||
        (autoJoin && (autoJoin.channelId !== channelId || !captureOrigin.isResidencyUnchanged())) ||
        (deferredTargetValidated && !autoJoin)
      ) {
        if (entry?.channelId === channelId) {
          this.receive.captureCurrentSpeakers(entry);
        }
        return {
          ok: true,
          message: "Capture registered for the selected voice channel.",
          guildId,
          channelId,
          ...(entry?.channelId === channelId && entry.channelName
            ? { channelName: entry.channelName }
            : {}),
        };
      }
      if (options?.captureOnly && autoJoin?.channelId === channelId) {
        return (
          (await this.enqueueAutoJoin(autoJoin, captureOrigin)) ?? {
            ok: true,
            message: "Capture waiting for the configured voice channel.",
            guildId,
            channelId,
          }
        );
      }
    }
    const waitingForOccupancy = () => {
      if (!options?.autoJoinWhenOccupied) {
        return false;
      }
      const count = this.countHumanParticipants({ guildId, channelId });
      return count === null || count === 0;
    };
    const waitingResult = {
      ok: true,
      message: "Waiting for an occupied voice channel.",
      guildId,
      channelId,
    };
    if (waitingForOccupancy()) {
      return waitingResult;
    }
    const generation = ++this.nextGuildGeneration;
    const starting: VoiceGuildLifecycle = {
      status: "starting",
      generation,
      cancelled: false,
      instance: { guildId, channelId, captureOnly: options?.captureOnly === true },
    };
    this.guildLifecycles.set(guildId, starting);
    const isCurrent = () => {
      const lifecycle = this.guildLifecycles.get(guildId);
      return (
        lifecycle?.status === "starting" &&
        lifecycle.generation === generation &&
        captureIsCurrent()
      );
    };
    // Reserve before provider callbacks, and hold through the owner's physical cleanup.
    const joinCompletion = createDeferred<void>();
    this.joinTasks.set(guildId, joinCompletion.promise);
    try {
      const result = await this.voiceSessions.joinUnlocked({ guildId, channelId }, options, {
        generation,
        isCurrent,
      });
      const entry = this.sessions.get(guildId);
      if (
        !entry ||
        entry.generation !== generation ||
        !isCurrent() ||
        (!result.ok && entry.captureOnly && !entry.transcripts)
      ) {
        // Stop only this attempt's transport; cancellation or failed promotion can leave no owner.
        if (entry?.generation === generation) {
          await entry.stop("voice join ended without an owner");
        }
        if (this.guildLifecycles.get(guildId) === starting) {
          this.guildLifecycles.set(guildId, { status: "inactive", generation });
        }
        return result.ok ? { ...result, ok: false, message: VOICE_JOIN_CANCELLED } : result;
      }
      // Starting owns a pending normal join. Commit residency only on success; a failed
      // promotion keeps the previous owner active so capture, stop, and occupancy still work.
      if (result.ok && !options?.captureOnly) {
        entry.captureOnly = false;
        entry.autoJoinWhenOccupied = options?.autoJoinWhenOccupied === true;
      }
      this.guildLifecycles.set(guildId, { status: "active", generation, instance: entry });
      if (result.ok) {
        this.autoJoinFailures.delete(`${guildId}:${channelId}`);
        // Recovery can finish after the last human leaves. Keep capture registered, not presence.
        if (waitingForOccupancy()) {
          await this.leave({ guildId, channelId });
          return waitingResult;
        }
        // Speech can begin before readiness installs listeners; continuous packets emit no new start.
        if (entry.transcripts) {
          this.receive.captureCurrentSpeakers(entry);
        }
        return { ...result, ...(entry.channelName ? { channelName: entry.channelName } : {}) };
      }
      return result;
    } finally {
      this.joinTasks.delete(guildId);
      joinCompletion.resolve();
    }
  }

  async leave(
    params: { guildId: string; channelId?: string },
    options?: { preserveFollowState?: boolean; captureRetirement?: true },
  ): Promise<VoiceOperationResult> {
    const guildId = params.guildId.trim();
    const lifecycle = this.guildLifecycles.get(guildId);
    if (lifecycle?.status === "starting") {
      // Queued initial captures retain this join owner after cleanup. Explicit
      // leave cancels that intent; retiring another capture does not cancel it.
      lifecycle.cancelled = !options?.captureRetirement;
      this.guildLifecycles.set(guildId, {
        status: "stopped",
        generation: lifecycle.generation,
        reason: "leave requested during join",
      });
      if (this.sessions.has(guildId)) {
        return await this.voiceSessions.leave(params, options);
      }
      if (!options?.preserveFollowState) {
        this.following.clearFollowedGuild(guildId);
      }
      return {
        ok: true,
        message: `Cancelled pending voice join${params.channelId ? ` for ${formatMention({ channelId: params.channelId })}` : ""}.`,
        guildId,
        channelId: params.channelId,
      };
    }
    const result = await this.voiceSessions.leave(params, options);
    if (result.ok) {
      const currentLifecycle = this.guildLifecycles.get(guildId);
      if (lifecycle && currentLifecycle && currentLifecycle.generation !== lifecycle.generation) {
        return result;
      }
      const generation = lifecycle?.generation ?? ++this.nextGuildGeneration;
      this.guildLifecycles.set(guildId, {
        status: "stopped",
        generation,
        reason: "leave completed",
      });
    }
    return result;
  }

  async handleVoiceStateUpdate(
    data: APIVoiceState,
    previousVoiceState?: APIVoiceState | null,
  ): Promise<void> {
    const guildId = data.guild_id?.trim();
    const userId = data.user_id?.trim();
    const channelId = data.channel_id?.trim();
    if (!guildId || !userId) {
      return;
    }
    if (this.botUserId && userId === this.botUserId) {
      await this.following.handleBotVoiceStateUpdate({ guildId, channelId });
      await this.reconcileAutoJoinGuild(guildId);
      return;
    }
    this.membership.track(this.sessions.get(guildId), data, previousVoiceState);
    this.reconcileChannelOccupancy(guildId);
    if (this.following.isFollowedUser(userId)) {
      await this.following.handleFollowedUserVoiceStateUpdate({ guildId, channelId, userId });
    }
    const autoJoinTarget = this.resolveAutoJoinTarget(guildId);
    if (autoJoinTarget?.whenOccupied) {
      await this.enqueueAutoJoin(autoJoinTarget);
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.abort.abort(new Error("Discord voice manager stopped"));
    this.occupancyWatchers.clear();
    const retriesStopped = this.autoJoinRetries.stop();
    const followingStopped = this.following.destroy();
    for (const entry of this.sessions.values()) {
      void entry.stop();
    }
    for (const [guildId, lifecycle] of this.guildLifecycles) {
      this.guildLifecycles.set(guildId, {
        status: "stopped",
        generation: lifecycle.generation,
        reason: "manager destroyed",
      });
    }
    this.receive.daveRecoveryAttempts.clear();
    await Promise.all([retriesStopped, followingStopped, this.voiceSessions.waitForStops()]);
  }

  private isEntryCurrent(entry: VoiceSessionEntry): boolean {
    const lifecycle = this.guildLifecycles.get(entry.guildId);
    if (
      !lifecycle ||
      lifecycle.generation !== entry.generation ||
      entry.sessionLifecycle.status !== "active"
    ) {
      return false;
    }
    // Conversation promotion must not pause an already-ready recorder. A starting
    // generation may receive only through its exact existing same-channel transport.
    return lifecycle.status === "active"
      ? lifecycle.instance === entry
      : lifecycle.status === "starting" &&
          lifecycle.instance.channelId === entry.channelId &&
          (this.sessions.get(entry.guildId) === entry || entry.pendingRealtime !== undefined);
  }

  private resolveAutoJoinTarget(guildId: string): VoiceChannelResidency | undefined {
    return this.autoJoinChannels.findLast((entry) => entry.guildId === guildId.trim());
  }

  private countHumanParticipants(target: { guildId: string; channelId: string }): number | null {
    const states = listDiscordVoiceParticipantStates({ client: this.client, ...target });
    return states === null
      ? null
      : countDiscordVoiceHumanParticipants({ states, botUserId: this.botUserId });
  }

  private enqueueAutoJoin(
    entry: VoiceChannelResidency,
    captureOrigin?: CaptureJoinOrigin,
  ): Promise<VoiceOperationResult | undefined> {
    return enqueueKeyedTask({
      tails: this.autoJoinTasks,
      key: entry.guildId,
      task: () => this.reconcileAutoJoinEntry(entry, captureOrigin),
    });
  }

  private async reconcileAutoJoinEntry(
    entry: VoiceChannelResidency,
    captureOrigin?: CaptureJoinOrigin,
  ): Promise<VoiceOperationResult | undefined> {
    if (this.destroyed) {
      return { ok: false, message: "Discord voice manager is stopped." };
    }
    if (captureOrigin && !captureOrigin.isCurrent()) {
      return { ok: false, message: VOICE_JOIN_CANCELLED };
    }
    const failureKey = `${entry.guildId}:${entry.channelId}`;
    const failure = this.autoJoinFailures.get(failureKey);
    if (failure && this.autoJoinRetries.now() < failure.retryAtMs) {
      return { ok: false, message: failure.message };
    }

    // Capture-triggered work keeps its original source/residency guards through
    // joinOwned. Ordinary reconciliation alone owns leaving an empty channel.
    if (entry.whenOccupied && !captureOrigin) {
      const humanCount = this.countHumanParticipants(entry);
      if (humanCount === null) {
        logVoiceVerbose(
          `autoJoin waiting for guild voice snapshot guild=${entry.guildId} channel=${entry.channelId}`,
        );
        return undefined;
      }
      const existing = this.sessions.get(entry.guildId);
      if (humanCount === 0) {
        if (!existing?.autoJoinWhenOccupied || existing.channelId !== entry.channelId) {
          return undefined;
        }
        logger.info(
          `discord voice: occupied autoJoin leaving empty channel guild=${entry.guildId} channel=${entry.channelId}`,
        );
        const result = await this.leave({ guildId: entry.guildId, channelId: entry.channelId });
        if (!result.ok) {
          logger.warn(
            `discord voice: occupied autoJoin failed to leave guild=${entry.guildId} channel=${entry.channelId}: ${result.message}`,
          );
        }
        return undefined;
      }
      const lifecycle = this.guildLifecycles.get(entry.guildId);
      if (existing || lifecycle?.status === "starting" || lifecycle?.status === "active") {
        return undefined;
      }
      logger.info(
        `discord voice: occupied autoJoin joining guild=${entry.guildId} channel=${entry.channelId} humans=${humanCount}`,
      );
    } else {
      logVoiceVerbose(`autoJoin: joining guild ${entry.guildId} channel ${entry.channelId}`);
    }

    const result = await this.joinOwned(
      entry,
      { autoJoinWhenOccupied: entry.whenOccupied === true },
      captureOrigin,
    );
    // A retired capture's late provider failure must not suppress ordinary autoJoin.
    if (captureOrigin && !captureOrigin.isCurrent()) {
      return { ok: false, message: VOICE_JOIN_CANCELLED };
    }
    if (!result.ok && result.message !== VOICE_JOIN_CANCELLED && !this.destroyed) {
      this.recordAutoJoinFailure(entry, failureKey, result.message);
    }
    return result;
  }

  private recordAutoJoinFailure(
    entry: VoiceChannelResidency,
    failureKey: string,
    message: string,
  ): void {
    const target = `guild=${entry.guildId} channel=${entry.channelId}`;
    if (isFatalAutoJoinFailure(message)) {
      this.autoJoinFailures.set(failureKey, { message, failures: 1, retryAtMs: Infinity });
      logger.warn(
        `discord voice: autoJoin suppressed ${target} after fatal startup failure; fix the credentials or restore the bot's View Channel and Connect permissions, then run /vc join or reload config: ${message}`,
      );
      return;
    }
    const failures = (this.autoJoinFailures.get(failureKey)?.failures ?? 0) + 1;
    const delayMs = Math.min(AUTOJOIN_RETRY_BASE_MS * 2 ** (failures - 1), AUTOJOIN_RETRY_MAX_MS);
    const retryAtMs = this.autoJoinRetries.now() + delayMs;
    this.autoJoinFailures.set(failureKey, { message, failures, retryAtMs });
    logger.warn(
      `discord voice: autoJoin failed ${target} (attempt ${failures}); retrying in ${Math.round(delayMs / 1000)}s or on /vc join: ${message}`,
    );
    // Voice-state events may not arrive while the room is idle; recheck once the backoff expires.
    if (entry.whenOccupied) {
      this.autoJoinRetries.schedule({
        id: `autojoin-retry:${entry.guildId}`,
        atMs: retryAtMs,
        run: () =>
          this.reconcileAutoJoinGuild(entry.guildId).catch((err: unknown) => {
            logger.warn(
              `discord voice: autoJoin retry failed ${target}: ${formatErrorMessage(err)}`,
            );
          }),
      });
    }
  }
}
