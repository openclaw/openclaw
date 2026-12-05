import { EventEmitter } from "node:events";
import {
  GatewayCloseCodes,
  GatewayDispatchEvents,
  GatewayIntentBits,
  GatewayOpcodes,
  type APIGatewayBotInfo,
  type APIVoiceState,
  type GatewayDispatchPayload,
  type GatewayReceivePayload,
  type GatewaySendPayload,
  type GatewayVoiceStateUpdateData,
} from "discord-api-types/v10";
import { asSafeIntegerInRange, MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import type * as ws from "ws";
import type { Client } from "./client.js";
import { canResumeAfterGatewayClose, isFatalGatewayCloseCode } from "./gateway-close-codes.js";
import { mapGatewayDispatchData } from "./gateway-dispatch.js";
import { sharedGatewayIdentifyLimiter } from "./gateway-identify-limiter.js";
import { decodeGatewayMessage, ensureGatewayParams } from "./gateway-payload.js";
import { GatewaySendLimiter } from "./gateway-rate-limit.js";
import { DiscordGatewayVoiceStateCache } from "./gateway-voice-state-cache.js";
import type {
  DiscordGatewayVoiceStateTransition,
  GatewayPluginContract,
  GatewayPluginOptions,
  UpdatePresenceData,
} from "./plugin-contract.js";

export { GatewayCloseCodes };
export const GatewayIntents = GatewayIntentBits;
type GatewayReconnectReason =
  | "close"
  | "identify"
  | "invalid-session"
  | "reconnect-opcode"
  | "zombie";
type GatewayReconnectOptions = {
  reason: GatewayReconnectReason;
  preferResume: boolean;
  closeCode?: number;
  minDelayMs?: number;
};

const READY_STATE_OPEN = 1;
const DEFAULT_GATEWAY_URL = "wss://gateway.discord.gg/";
const DISCORD_GATEWAY_PAYLOAD_LIMIT_BYTES = 4096;
// Discord can send multi-megabyte member chunks. Keep generous headroom while
// bounding ws's 100 MiB default before an inbound payload reaches JSON parsing.
export const DISCORD_GATEWAY_WS_CLIENT_OPTIONS = Object.freeze({
  maxPayload: 16 * 1024 * 1024,
  // A silent opening handshake must close so the existing reconnect lifecycle can run.
  handshakeTimeout: 30_000,
}) satisfies ws.ClientOptions;
const INVALID_SESSION_MIN_DELAY_MS = 1_000;
const INVALID_SESSION_JITTER_MS = 4_000;
const RESUME_FAILURE_THRESHOLD = 3;
const MAX_RECONNECT_ATTEMPTS = 50;
// A sequence gap normally clears within the durable append it waits on. Bound the
// tracker anyway so a stuck append cannot grow memory for the rest of the session.
const MAX_PENDING_SEQUENCE_COMPLETIONS = 1_024;

type SequencedDispatchCompletion = {
  sequence: number;
  settled: boolean;
  ok: boolean;
};

export class GatewayPlugin implements GatewayPluginContract {
  readonly id = "gateway";
  protected client?: Client;
  readonly options: GatewayPluginContract["options"];
  public ws: ws.WebSocket | null = null;
  /** Latest sequence received, sent with heartbeats per the Gateway protocol. */
  public sequence: number | null = null;
  public lastHeartbeatAck = true;
  public emitter = new EventEmitter();
  protected gatewayInfo?: APIGatewayBotInfo;
  public isConnected = false;
  // Highest contiguous sequence whose events reached custody. RESUME starts here,
  // so a failed durable message append is replayed instead of skipped.
  private committedSequence: number | null = null;
  private pendingSequenceCompletions = new Map<number, SequencedDispatchCompletion>();
  private resumeCheckpointBlocked = false;
  private sessionId: string | null = null;
  private selfUserId: string | null = null;
  private resumeGatewayUrl: string | null = null;
  private reconnectAttempts = 0;
  private consecutiveResumeFailures = 0;
  private shouldReconnect = false;
  protected isConnecting = false;
  private heartbeatInterval?: NodeJS.Timeout;
  private firstHeartbeatTimeout?: NodeJS.Timeout;
  private reconnectTimeout?: NodeJS.Timeout;
  private readonly voiceStateCache = new DiscordGatewayVoiceStateCache();
  private outboundLimiter = new GatewaySendLimiter(
    (payload) => {
      if (!this.ws || this.ws.readyState !== READY_STATE_OPEN) {
        throw new Error("Discord gateway socket is not open");
      }
      this.ws.send(payload);
    },
    (error) => this.emitter.emit("error", error),
    (warning) =>
      this.emitter.emit(
        "warning",
        `Gateway outbound queue overflow policy=${warning.policy} droppedEvents=${warning.droppedEvents} queuedEvents=${warning.queuedEvents} maxQueuedEvents=${warning.maxQueuedEvents}`,
      ),
  );

  constructor(options: GatewayPluginOptions, gatewayInfo?: APIGatewayBotInfo) {
    this.options = {
      ...options,
      intents: options.intents ?? 0,
    };
    this.gatewayInfo = gatewayInfo;
  }

  listVoiceChannelStates(guildId: string, channelId: string): APIVoiceState[] | null {
    return this.voiceStateCache.listVoiceChannelStates(guildId, channelId);
  }

  async fetchGuildEmojis<T>(guildId: string, fetcher: () => Promise<T>): Promise<T> {
    return this.client ? await this.client.fetchGuildEmojis(guildId, fetcher) : await fetcher();
  }

  takeVoiceStateTransition(state: APIVoiceState): DiscordGatewayVoiceStateTransition | null {
    return this.voiceStateCache.takeTransition(state);
  }

  async registerClient(client: Client): Promise<void> {
    this.client = client;
    this.shouldReconnect = true;
    this.connect(false);
  }

  connect(resume = false): void {
    this.stopReconnectTimer();
    this.stopHeartbeat();
    if (this.isConnecting) {
      return;
    }
    // Old-connection completions are abandoned: anything not committed is
    // re-delivered by the replay this connection is about to request.
    this.pendingSequenceCompletions.clear();
    this.resumeCheckpointBlocked = false;
    this.shouldReconnect = true;
    this.lastHeartbeatAck = true;
    this.ws?.close(1000, "Reconnecting");
    const baseUrl =
      resume && this.resumeGatewayUrl
        ? this.resumeGatewayUrl
        : (this.gatewayInfo?.url ?? this.options.url ?? DEFAULT_GATEWAY_URL);
    this.ws = this.createWebSocket(ensureGatewayParams(baseUrl));
    this.isConnecting = true;
    this.isConnected = false;
    const socket = this.ws;
    if (!socket) {
      return;
    }
    socket.on("open", () => {
      if (socket !== this.ws) {
        return;
      }
      this.isConnecting = false;
      this.emitter.emit("debug", "Gateway websocket opened");
    });
    socket.on("message", (incoming) => {
      if (socket !== this.ws) {
        return;
      }
      const payload = decodeGatewayMessage(incoming);
      if (!payload) {
        this.emitter.emit("error", new Error("Invalid gateway payload"));
        return;
      }
      if (payload.s !== null && payload.s !== undefined) {
        this.sequence = payload.s;
      }
      switch (payload.op) {
        case GatewayOpcodes.Hello: {
          const intervalMs =
            asSafeIntegerInRange(asOptionalRecord(payload.d)?.heartbeat_interval, {
              min: 1,
              max: MAX_TIMER_TIMEOUT_MS,
            }) ?? 45_000;
          this.stopHeartbeat();
          const scheduleHeartbeatCycle = () => {
            this.heartbeatInterval = setTimeout(() => {
              this.heartbeatInterval = undefined;
              if (!this.lastHeartbeatAck) {
                this.emitter.emit("error", new Error("Gateway heartbeat ACK timeout"));
                this.scheduleReconnect({ reason: "zombie", preferResume: true });
                return;
              }
              this.sendHeartbeat();
              scheduleHeartbeatCycle();
            }, intervalMs);
            this.heartbeatInterval.unref();
          };
          this.firstHeartbeatTimeout = setTimeout(
            () => {
              this.firstHeartbeatTimeout = undefined;
              this.sendHeartbeat();
              scheduleHeartbeatCycle();
            },
            Math.max(0, intervalMs * Math.random()),
          );
          this.firstHeartbeatTimeout.unref();
          const resumeState = resume ? this.getResumeState() : null;
          if (resumeState) {
            this.send(
              {
                op: GatewayOpcodes.Resume,
                d: {
                  token: this.client?.options.token ?? "",
                  session_id: resumeState.sessionId,
                  seq: resumeState.sequence,
                },
              },
              true,
            );
          } else {
            void this.identifyWithConcurrency(socket).catch(this.emitAsyncError);
          }
          break;
        }
        case GatewayOpcodes.HeartbeatAck:
          this.lastHeartbeatAck = true;
          break;
        case GatewayOpcodes.Heartbeat:
          this.sendHeartbeat();
          break;
        case GatewayOpcodes.Dispatch:
          void this.handleDispatch(payload).catch(this.emitAsyncError);
          break;
        case GatewayOpcodes.InvalidSession:
          if (!payload.d) {
            this.resetSessionState();
          }
          this.scheduleReconnect({
            reason: "invalid-session",
            preferResume: payload.d,
            minDelayMs:
              INVALID_SESSION_MIN_DELAY_MS + Math.floor(Math.random() * INVALID_SESSION_JITTER_MS),
          });
          break;
        case GatewayOpcodes.Reconnect:
          this.scheduleReconnect({ reason: "reconnect-opcode", preferResume: true });
          break;
      }
    });
    socket.on("close", (code) => {
      if (socket !== this.ws) {
        return;
      }
      const closeCode = code as GatewayCloseCodes;
      this.stopHeartbeat();
      this.outboundLimiter.clear();
      this.isConnecting = false;
      this.isConnected = false;
      this.emitter.emit("debug", `Gateway websocket closed: ${code}`);
      if (!this.shouldReconnect) {
        return;
      }
      if (isFatalGatewayCloseCode(closeCode)) {
        this.shouldReconnect = false;
        this.emitter.emit("error", new Error(`Fatal gateway close code: ${code}`));
        return;
      }
      const canResume = canResumeAfterGatewayClose(closeCode);
      if (!canResume) {
        this.resetSessionState();
      }
      this.scheduleReconnect({
        reason: "close",
        preferResume: canResume,
        closeCode,
      });
    });
    socket.on("error", (error) => {
      if (socket !== this.ws) {
        return;
      }
      this.emitter.emit("error", error);
    });
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.stopReconnectTimer();
    this.stopHeartbeat();
    this.outboundLimiter.clear();
    this.ws?.close(1000, "Client disconnect");
    this.ws = null;
    this.isConnecting = false;
    this.isConnected = false;
    this.reconnectAttempts = 0;
    this.consecutiveResumeFailures = 0;
    this.voiceStateCache.clear();
    this.selfUserId = null;
  }

  protected createWebSocket(url: string): ws.WebSocket {
    return new WebSocket(url, DISCORD_GATEWAY_WS_CLIENT_OPTIONS);
  }

  private emitAsyncError = (error: unknown): void => {
    this.emitter.emit(
      "error",
      error instanceof Error ? error : new Error(String(error), { cause: error }),
    );
  };

  private stopHeartbeat(): void {
    for (const key of ["heartbeatInterval", "firstHeartbeatTimeout"] as const) {
      clearTimeout(this[key]);
      this[key] = undefined;
    }
  }

  private stopReconnectTimer(): void {
    clearTimeout(this.reconnectTimeout);
    this.reconnectTimeout = undefined;
  }

  private sendHeartbeat(): void {
    if (!this.ws || this.ws.readyState !== READY_STATE_OPEN) {
      return;
    }
    this.lastHeartbeatAck = false;
    // Discord expects the latest sequence received; custody-pending frames still
    // count here. Only RESUME is held back to the committed checkpoint.
    this.send({ op: GatewayOpcodes.Heartbeat, d: this.sequence }, true);
  }

  private identifyWithConcurrency(socket: ws.WebSocket): Promise<void> {
    return sharedGatewayIdentifyLimiter.schedule(() => {
      if (socket !== this.ws) {
        return false;
      }
      if (socket.readyState !== READY_STATE_OPEN) {
        this.scheduleReconnect({ reason: "identify", preferResume: false });
        return false;
      }
      this.send(
        {
          op: GatewayOpcodes.Identify,
          d: {
            token: this.client?.options.token ?? "",
            intents: this.options.intents ?? 0,
            properties: { os: process.platform, browser: "openclaw", device: "openclaw" },
          },
        },
        true,
      );
      return true;
    });
  }

  send(payload: GatewaySendPayload | GatewayReceivePayload, skipRateLimit = false): void {
    if (!this.ws || this.ws.readyState !== READY_STATE_OPEN) {
      throw new Error("Discord gateway socket is not open");
    }
    const serialized = JSON.stringify(payload);
    const payloadSize = Buffer.byteLength(serialized, "utf8");
    if (payloadSize > DISCORD_GATEWAY_PAYLOAD_LIMIT_BYTES) {
      throw new Error(
        `Discord gateway payload exceeds ${DISCORD_GATEWAY_PAYLOAD_LIMIT_BYTES}-byte limit`,
      );
    }
    this.outboundLimiter.send(serialized, { critical: skipRateLimit });
  }

  private async handleDispatch(payload: GatewayDispatchPayload): Promise<void> {
    if (!this.client || !payload.t) {
      return;
    }
    if (payload.t === GatewayDispatchEvents.Ready) {
      const ready = payload.d;
      this.selfUserId = ready.user.id;
      this.sessionId = ready.session_id ?? null;
      this.resumeGatewayUrl = ready.resume_gateway_url ?? null;
      // READY starts a new session; nothing from the previous one is resumable.
      this.resetSequenceCheckpoint();
    }
    if (payload.t === GatewayDispatchEvents.Ready || payload.t === GatewayDispatchEvents.Resumed) {
      this.reconnectAttempts = 0;
      this.consecutiveResumeFailures = 0;
      this.isConnected = true;
    }
    // Reserve the sequence before any handler work so non-message dispatch keeps
    // its receipt-time checkpoint semantics even if later mapping or voice work fails.
    const completion = this.trackSequenceCompletion(payload);
    try {
      this.voiceStateCache.apply(payload);
      if (
        payload.t === GatewayDispatchEvents.VoiceServerUpdate ||
        (payload.t === GatewayDispatchEvents.VoiceStateUpdate &&
          payload.d.user_id === this.selfUserId)
      ) {
        const adapter = payload.d.guild_id
          ? this.client.getPlugin("voice")?.adapters.get(payload.d.guild_id)
          : undefined;
        if (payload.t === GatewayDispatchEvents.VoiceServerUpdate) {
          adapter?.onVoiceServerUpdate(payload.d);
        } else {
          adapter?.onVoiceStateUpdate(payload.d);
        }
      }
      // MESSAGE_CREATE is the durable-ingress raw-envelope boundary. Its listener
      // maps structures only after the queue claim; other events retain eager mapping.
      const data =
        payload.t === GatewayDispatchEvents.MessageCreate
          ? payload.d
          : mapGatewayDispatchData(this.client, payload.t, payload.d);
      await this.client.dispatchGatewayEvent(payload.t, data);
    } catch (error) {
      this.settleSequenceCompletion(completion, false);
      throw error;
    }
    this.settleSequenceCompletion(completion, true);
  }

  /**
   * Reserves a slot for a sequenced dispatch before it runs. MESSAGE_CREATE only
   * completes after durable admission; other dispatch types keep their existing
   * receipt-time semantics and complete immediately.
   */
  private trackSequenceCompletion(
    payload: GatewayDispatchPayload,
  ): SequencedDispatchCompletion | undefined {
    const sequence = payload.s;
    if (sequence === null || sequence === undefined || !payload.t) {
      return undefined;
    }
    if (this.resumeCheckpointBlocked) {
      return undefined;
    }
    if (this.committedSequence !== null && sequence <= this.committedSequence) {
      return undefined;
    }
    if (this.pendingSequenceCompletions.has(sequence)) {
      // Duplicate receipt (replay overlap): the existing completion owns this
      // sequence, so a later frame cannot complete it early.
      return undefined;
    }
    if (this.pendingSequenceCompletions.size >= MAX_PENDING_SEQUENCE_COMPLETIONS) {
      // The gap is not resolving. Keep the last safe checkpoint and stop
      // retaining per-sequence state; a resumable reconnect replays from it.
      this.resumeCheckpointBlocked = true;
      this.pendingSequenceCompletions.clear();
      return undefined;
    }
    const completesOnReceipt = payload.t !== GatewayDispatchEvents.MessageCreate;
    const completion: SequencedDispatchCompletion = {
      sequence,
      settled: completesOnReceipt,
      ok: completesOnReceipt,
    };
    this.pendingSequenceCompletions.set(sequence, completion);
    if (completion.settled) {
      this.advanceCommittedSequence();
      return undefined;
    }
    return completion;
  }

  private settleSequenceCompletion(
    completion: SequencedDispatchCompletion | undefined,
    ok: boolean,
  ): void {
    if (!completion || this.pendingSequenceCompletions.get(completion.sequence) !== completion) {
      // A newer connection abandoned this dispatch; replay owns the sequence now.
      return;
    }
    completion.settled = true;
    completion.ok = ok;
    if (!ok) {
      // Custody was not committed. Hold the checkpoint behind this sequence so a
      // resumable reconnect replays it; later completions cannot leapfrog it.
      this.resumeCheckpointBlocked = true;
      this.pendingSequenceCompletions.clear();
      return;
    }
    this.advanceCommittedSequence();
  }

  private advanceCommittedSequence(): void {
    if (this.resumeCheckpointBlocked) {
      return;
    }
    for (;;) {
      const nextSequence =
        this.committedSequence === null ? this.lowestPendingSequence() : this.committedSequence + 1;
      if (nextSequence === undefined) {
        return;
      }
      const completion = this.pendingSequenceCompletions.get(nextSequence);
      if (!completion?.settled || !completion.ok) {
        return;
      }
      this.committedSequence = nextSequence;
      this.pendingSequenceCompletions.delete(nextSequence);
    }
  }

  private lowestPendingSequence(): number | undefined {
    let lowest: number | undefined;
    for (const sequence of this.pendingSequenceCompletions.keys()) {
      if (lowest === undefined || sequence < lowest) {
        lowest = sequence;
      }
    }
    return lowest;
  }

  private resetSequenceCheckpoint(): void {
    this.committedSequence = null;
    this.pendingSequenceCompletions.clear();
    this.resumeCheckpointBlocked = false;
  }

  private resetSessionState(): void {
    this.sessionId = null;
    this.selfUserId = null;
    this.resumeGatewayUrl = null;
    this.sequence = null;
    this.consecutiveResumeFailures = 0;
    this.resetSequenceCheckpoint();
    this.voiceStateCache.clear();
  }

  private getResumeState(): { sessionId: string; sequence: number } | null {
    return this.sessionId && this.committedSequence !== null
      ? { sessionId: this.sessionId, sequence: this.committedSequence }
      : null;
  }

  private scheduleReconnect(options: GatewayReconnectOptions): void {
    if (!this.shouldReconnect) {
      return;
    }
    this.stopHeartbeat();
    this.stopReconnectTimer();
    this.ws?.close();
    this.ws = null;
    this.isConnecting = false;
    this.isConnected = false;
    this.outboundLimiter.clear();
    this.reconnectAttempts += 1;
    if (this.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
      this.emitter.emit(
        "error",
        new Error(
          `Max reconnect attempts (${MAX_RECONNECT_ATTEMPTS}) reached${options.closeCode !== undefined ? ` after close code ${options.closeCode}` : ""}`,
        ),
      );
      return;
    }
    let shouldResume = options.preferResume && this.getResumeState() !== null;
    // Abnormal closes can leave a cached session permanently rejected. READY or RESUMED
    // resets this streak; after the threshold, discard the poisoned session and IDENTIFY.
    if (shouldResume && this.consecutiveResumeFailures >= RESUME_FAILURE_THRESHOLD) {
      this.resetSessionState();
      shouldResume = false;
      this.emitter.emit(
        "debug",
        `Gateway forcing fresh IDENTIFY after ${RESUME_FAILURE_THRESHOLD} failed resume attempts`,
      );
    }
    if (shouldResume) {
      this.consecutiveResumeFailures += 1;
    } else {
      this.consecutiveResumeFailures = 0;
    }
    const delay = Math.max(
      options.minDelayMs ?? 0,
      Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempts, 5)),
    );
    this.emitter.emit(
      "debug",
      `Gateway reconnect scheduled in ${delay}ms (${options.reason}, resume=${String(shouldResume)})`,
    );
    this.stopReconnectTimer();
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = undefined;
      this.connect(shouldResume);
    }, delay);
    this.reconnectTimeout.unref();
  }

  updatePresence(data: UpdatePresenceData): void {
    this.send({ op: GatewayOpcodes.PresenceUpdate, d: data } as GatewaySendPayload);
  }

  updateVoiceState(data: GatewayVoiceStateUpdateData): void {
    this.send({ op: GatewayOpcodes.VoiceStateUpdate, d: data }, true);
  }
}
