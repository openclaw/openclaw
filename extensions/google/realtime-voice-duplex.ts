import { setTimeout as delay } from "node:timers/promises";
import type { InteractionWebSocketConnection } from "@google/genai";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceBrowserSession,
  RealtimeVoiceRole,
  RealtimeVoiceToolResultOptions,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  createRealtimeVoiceAudioQueue,
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { asRecord, asSafeIntegerInRange } from "openclaw/plugin-sdk/string-coerce-runtime";
import { canonicalizeGoogleProviderBase64 } from "./base64.js";
import { createGoogleGenAI, type GoogleGenAIClient } from "./google-genai-runtime.js";
import {
  GoogleDuplexError as DuplexError,
  parseGoogleDuplexEvent,
  type GoogleDuplexEvent,
} from "./realtime-voice-duplex-events.js";
import {
  GOOGLE_REALTIME_INPUT_SAMPLE_RATE,
  GoogleLiveInputAudio,
} from "./realtime-voice-input-audio.js";
import { buildGoogleRealtimeSystemInstruction } from "./realtime-voice-language.js";
import {
  GOOGLE_DUPLEX_WEBRTC_PROTOCOL,
  GOOGLE_LIVE_DUPLEX_MODEL,
} from "./realtime-voice-metadata.js";
import { GoogleLiveOutputAudio } from "./realtime-voice-output-audio.js";

const API_VERSION = "v1beta";
const CONNECT_MS = 10_000;
const COMPLETE_MS = 5_000;
const FRAME_MS = 100;
const FRAME_BYTES = (GOOGLE_REALTIME_INPUT_SAMPLE_RATE * 2 * FRAME_MS) / 1000;

type DuplexConfig = RealtimeVoiceBridgeCreateRequest & {
  apiKey: string;
  voice?: string;
  thinkingLevel?: "minimal" | "low" | "medium" | "high";
  automaticActivityDetectionDisabled?: boolean;
};

function safeDuplexError(cause: unknown): Error {
  if (cause instanceof DuplexError) {
    return cause;
  }
  // REST errors use status; a refused WebSocket upgrade exposes only httpStatus.
  // Carry the HTTP code to Talk's presenter without copying the upstream message or headers.
  const record = asRecord(cause);
  const status = asSafeIntegerInRange(record.status ?? record.httpStatus, { min: 100, max: 599 });
  const message = "Gemini Live Duplex connection failed";
  return status === undefined
    ? new Error(message)
    : Object.assign(new Error(`${message} (HTTP ${status})`), { status });
}

type InteractionConfig = Pick<
  DuplexConfig,
  "instructions" | "language" | "tools" | "voice" | "thinkingLevel"
>;

function duplexInteractionParams(config: InteractionConfig, transport: "websocket" | "webrtc") {
  return {
    model: GOOGLE_LIVE_DUPLEX_MODEL,
    store: false,
    api_version: API_VERSION,
    system_instruction: buildGoogleRealtimeSystemInstruction(config.instructions, config.language),
    tools: config.tools,
    generation_config: {
      ...(transport === "websocket"
        ? { audio_config: { input_stream: "audio/pcm;rate=16000" } }
        : {}),
      speech_config: [{ voice: config.voice ?? "Fola", language: config.language }],
      thinking_level: config.thinkingLevel === "minimal" ? undefined : config.thinkingLevel,
    },
  } satisfies Parameters<GoogleGenAIClient["interactions"]["create"]>[0];
}

// The browser completes the connected interaction. The Gateway owns the issued token and revokes it
// on close, including when the browser never receives it. Idle Duplex interactions expire after 60s.
const browserSessions = new WeakMap<RealtimeVoiceBrowserSession, () => Promise<unknown>>();

export async function cancelGoogleDuplexBrowserSession(
  session: RealtimeVoiceBrowserSession,
): Promise<void> {
  const cancel = browserSessions.get(session);
  if (cancel) {
    browserSessions.delete(session);
    try {
      await cancel();
    } catch (cause) {
      throw safeDuplexError(cause);
    }
  }
}

export async function createGoogleDuplexBrowserSession(
  apiKey: string,
  config: InteractionConfig,
): Promise<RealtimeVoiceBrowserSession> {
  if (config.thinkingLevel === "minimal") {
    throw new Error("Gemini Live Duplex 1 supports low, medium, or high thinking.");
  }
  const { interactions } = createGoogleGenAI({ apiKey, apiVersion: API_VERSION });
  try {
    const interaction = await interactions.create(duplexInteractionParams(config, "webrtc"), {
      timeout_ms: CONNECT_MS,
    });
    const id = interaction.id;
    if (!id) {
      throw new DuplexError("Gemini Live Duplex did not return an interaction ID");
    }
    const token = await interactions.authTokens.create(
      id,
      { api_version: API_VERSION },
      { timeout_ms: CONNECT_MS },
    );
    if (!token.auth_token) {
      throw new DuplexError("Gemini Live Duplex did not return a scoped browser token");
    }
    const expiresAt = Date.parse(token.expires_at ?? "");
    const session: RealtimeVoiceBrowserSession = {
      provider: "google",
      transport: "webrtc",
      protocol: GOOGLE_DUPLEX_WEBRTC_PROTOCOL,
      providerSessionId: id,
      clientSecret: token.auth_token,
      model: GOOGLE_LIVE_DUPLEX_MODEL,
      voice: config.voice ?? "Fola",
      ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
    };
    browserSessions.set(session, () =>
      interactions.authTokens.delete(
        id,
        session.clientSecret,
        { api_version: API_VERSION },
        { timeout_ms: COMPLETE_MS },
      ),
    );
    return session;
  } catch (cause) {
    // Live Interactions are in-memory. Before a token is issued there is nothing to revoke;
    // the background Interactions REST cancel endpoint does not accept these sessions.
    throw safeDuplexError(cause);
  }
}

export class GoogleLiveDuplexBridge implements RealtimeVoiceBridge {
  readonly outputAudioMode = "continuous";
  readonly outputAudioTargetMs = 250;
  readonly pacesInputAudio = true;
  readonly handlesInputAudioBargeIn = true;
  private readonly ready = createDeferred();
  private readonly interactions: ReturnType<typeof createGoogleGenAI>["interactions"];
  private readonly input: GoogleLiveInputAudio;
  private readonly output: GoogleLiveOutputAudio;
  private readonly queued = createRealtimeVoiceAudioQueue("reject-newest");
  private readonly calls = new Map<string, { name: string; sending: boolean }>();
  private reattaching?: ReturnType<
    typeof createDeferred<InteractionWebSocketConnection | undefined>
  >;
  private readonly transcripts = new Map<
    string,
    { role: RealtimeVoiceRole; committed: string; bytes: number }
  >();
  private chunk?: Buffer;
  private session?: InteractionWebSocketConnection;
  private running?: Promise<void>;
  private closeTask?: Promise<void>;
  private cancelTask?: Promise<void>;
  private deadline?: NodeJS.Timeout;
  private clock?: NodeJS.Timeout;
  private connected = false;
  private wasReady = false;
  private closing = false;
  private terminated = false;
  private failure?: Error;

  constructor(private readonly req: DuplexConfig) {
    if (req.thinkingLevel === "minimal") {
      throw new Error("Gemini Live Duplex 1 supports low, medium, or high thinking.");
    }
    if (req.autoRespondToAudio === false || req.automaticActivityDetectionDisabled) {
      throw new Error(
        "Gemini Live Duplex 1 requires automatic audio responses and turn detection.",
      );
    }
    const format = req.audioFormat ?? REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ;
    this.input = new GoogleLiveInputAudio(format);
    this.output = new GoogleLiveOutputAudio(format, req);
    this.interactions = createGoogleGenAI({
      apiKey: req.apiKey,
      apiVersion: API_VERSION,
    }).interactions;
  }

  connect(): Promise<void> {
    if (this.closing) {
      return Promise.reject(this.failure ?? new Error("Gemini Live Duplex interaction is closed"));
    }
    this.running ??= this.run();
    return this.ready.promise;
  }

  private async run(): Promise<void> {
    const req = this.req;
    try {
      const interaction = await this.interactions.create(
        duplexInteractionParams(req, "websocket"),
        { timeout_ms: CONNECT_MS },
      );
      const id = interaction.id;
      if (!id) {
        throw new DuplexError("Gemini Live Duplex did not return an interaction ID");
      }
      while (!this.closing) {
        const socket = await this.interactions.connect(
          id,
          { api_version: API_VERSION, transport: "websocket" },
          { timeout_ms: CONNECT_MS },
        );
        this.session = socket;
        if (this.closing) {
          break;
        }
        this.setDeadline(CONNECT_MS, "Gemini Live Duplex did not acknowledge the connection");
        let reconnect = false;
        for await (const frame of socket.receive()) {
          req.onEvent?.({ direction: "server", type: frame.event_type });
          const event = parseGoogleDuplexEvent(frame);
          if (!event) {
            continue;
          }
          switch (event.event_type) {
            case "interaction.connected":
              if (!this.closing && !this.connected) {
                clearTimeout(this.deadline);
                this.connected = true;
                this.reattaching?.resolve(socket);
                this.reattaching = undefined;
                this.clock = setInterval(() => this.sendFrame(socket), FRAME_MS);
                this.clock.unref();
                if (!this.wasReady) {
                  this.wasReady = true;
                  this.ready.resolve();
                  req.onReady?.();
                }
              }
              break;
            case "interaction.completed":
              this.terminated = true;
              if (event.status?.code) {
                throw new DuplexError(`Gemini Live Duplex ended with status ${event.status.code}`);
              }
              this.output.flush();
              return;
            case "interaction.requires_reconnection":
              if (this.closing) {
                throw new DuplexError(
                  "Gemini Live Duplex disconnected before acknowledging completion",
                );
              }
              reconnect = true;
              this.stopClock();
              this.setDeadline(
                CONNECT_MS,
                "Gemini Live Duplex did not finish draining its transport",
              );
              this.reattaching ??= createDeferred<InteractionWebSocketConnection | undefined>();
              break;
            case "interaction.cancelled":
              this.terminated = true;
              throw new DuplexError(`Gemini Live Duplex returned ${event.event_type}`);
            case "error":
              throw new DuplexError(`Gemini Live Duplex returned ${event.event_type}`);
            default:
              // Google may commit the final words between complete() and its acknowledgement.
              if (!this.closing || event.event_type.startsWith("output.transcript.")) {
                this.receive(event);
              }
          }
        }
        this.stopClock();
        // The server drains one transport leg at a time. Reattach to the active
        // interaction only after the SDK has consumed that leg's close.
        if (!reconnect || this.closing) {
          throw (
            this.failure ?? new DuplexError("Gemini Live Duplex disconnected before completion")
          );
        }
        this.session = undefined;
      }
    } catch (cause) {
      this.failure ??= safeDuplexError(cause);
    } finally {
      this.closing = true;
      this.stopClock();
      await this.cancelSession();
      this.session?.detach();
      this.session = undefined;
      this.queued.clear();
      this.chunk = undefined;
      this.transcripts.clear();
      this.calls.clear();
      this.reattaching?.resolve(undefined);
      this.reattaching = undefined;
      this.input.reset();
      this.output.reset();
      if (!this.wasReady) {
        this.ready.reject(
          this.failure ?? new DuplexError("Gemini Live Duplex closed during setup"),
        );
      }
      if (this.failure) {
        req.onError?.(this.failure);
      }
      req.onClose?.(this.failure ? "error" : "completed");
    }
  }

  private stopClock(): void {
    this.connected = false;
    clearInterval(this.clock);
    clearTimeout(this.deadline);
  }

  private cancelSession(): Promise<void> {
    if (this.cancelTask) {
      return this.cancelTask;
    }
    const socket = this.session;
    if (!socket || this.terminated) {
      return Promise.resolve();
    }
    this.cancelTask = (async () => {
      try {
        await socket.cancel();
      } catch {
        // Detached Live Duplex interactions cannot use REST cancel and expire after 60s idle.
        this.failure ??= new DuplexError(
          "Gemini Live Duplex could not cancel before disconnecting; detached sessions expire after 60s idle",
        );
      } finally {
        if (this.session === socket) {
          this.session = undefined;
        }
        socket.detach();
      }
    })();
    return this.cancelTask;
  }

  private fail(reason: Error): void {
    this.failure ??= reason;
    this.closing = true;
    this.stopClock();
    void this.cancelSession();
  }

  private setDeadline(ms: number, message: string): void {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.fail(new DuplexError(message)), ms);
    this.deadline.unref();
  }

  sendAudio(audio: Buffer): void {
    if (this.closeTask || this.closing || !audio.length) {
      return;
    }
    const pcm = this.input.convert(audio);
    if (pcm.length && !this.queued.enqueue(pcm)) {
      this.fail(new DuplexError("Gemini Live Duplex input audio exceeded the realtime queue"));
    }
  }

  private sendFrame(socket: InteractionWebSocketConnection): void {
    // Duplex inference follows the microphone clock, including mute and tool execution.
    const frame = Buffer.alloc(FRAME_BYTES);
    let offset = 0;
    while (offset < frame.length) {
      this.chunk ??= this.queued.dequeue();
      if (!this.chunk) {
        break;
      }
      const used = this.chunk.copy(frame, offset);
      offset += used;
      this.chunk = used === this.chunk.length ? undefined : this.chunk.subarray(used);
    }
    void socket
      .send({ event_type: "input.audio.append", data: frame.toString("base64") })
      .catch((cause: unknown) => this.fail(safeDuplexError(cause)));
  }

  private receive(
    event: Extract<GoogleDuplexEvent, { event_type: `output.${string}` | "function_call" }>,
  ): void {
    switch (event.event_type) {
      case "output.audio.append": {
        const data = event.data && canonicalizeGoogleProviderBase64(event.data);
        const pcm = data && Buffer.from(data, "base64");
        if (!pcm || pcm.length % 2) {
          throw new DuplexError("Gemini Live Duplex returned invalid PCM audio");
        }
        this.output.play(pcm, undefined);
        break;
      }
      case "output.transcript.start":
        if (this.transcripts.size >= 16) {
          throw new DuplexError("Gemini Live Duplex returned an invalid transcript stream");
        }
        this.transcripts.set(event.transcript_id, {
          role: event.source === "user" ? "user" : "assistant",
          committed: "",
          bytes: 0,
        });
        break;
      case "output.transcript.delta":
      case "output.transcript.stop": {
        const id = event.transcript_id;
        const track = id && this.transcripts.get(id);
        if (!id || !track) {
          break;
        }
        if (event.event_type === "output.transcript.stop") {
          this.transcripts.delete(id);
          if (track.committed) {
            this.req.onTranscript?.(track.role, track.committed, true, { textMode: "snapshot" });
          }
        } else if (event.text !== undefined) {
          const bytes = Buffer.byteLength(event.text);
          if (track.bytes + bytes > 256 * 1024) {
            throw new DuplexError("Gemini Live Duplex transcript exceeded 256 KiB");
          }
          const snapshot = track.committed + event.text;
          if (event.transcription_type !== "interim") {
            track.committed = snapshot;
            track.bytes += bytes;
          }
          if (!this.closing) {
            this.req.onTranscript?.(track.role, snapshot, false, { textMode: "snapshot" });
          }
        }
        break;
      }
      case "function_call":
        if (this.calls.size >= 1024) {
          throw new DuplexError("Gemini Live Duplex returned an invalid tool call");
        }
        if (!this.calls.has(event.call_id)) {
          this.calls.set(event.call_id, { name: event.name, sending: false });
          this.req.onToolCall?.({
            callId: event.call_id,
            itemId: event.call_id,
            name: event.name,
            args: event.arguments ?? {},
          });
        }
    }
  }

  async submitToolResult(
    callId: string,
    result: unknown,
    options?: RealtimeVoiceToolResultOptions,
  ): Promise<void> {
    if (options?.willContinue || options?.suppressResponse) {
      throw new Error("Gemini Live Duplex requires one final result per tool call.");
    }
    const call = this.calls.get(callId);
    if (!call || call.sending || this.closing) {
      throw new Error("Gemini Live Duplex has no pending tool call with this ID");
    }
    call.sending = true;
    try {
      const socket = this.connected ? this.session : await this.reattaching?.promise;
      if (!socket || this.closing) {
        throw new DuplexError("Gemini Live Duplex closed before submitting the tool result");
      }
      await socket.send({
        event_type: "function_result",
        call_id: callId,
        name: call.name,
        result,
      });
      this.calls.delete(callId);
    } catch (cause) {
      const error = safeDuplexError(cause);
      this.fail(error);
      throw error;
    }
  }

  close(): Promise<void> {
    return (this.closeTask ??= this.finishInteraction());
  }

  private async finishInteraction(): Promise<void> {
    if (this.reattaching) {
      await this.reattaching.promise;
    }
    if (!this.closing) {
      this.closing = true;
      if (!this.running) {
        this.req.onClose?.("completed");
        return;
      }
      if (this.connected && this.session) {
        this.stopClock();
        this.output.reset();
        const socket = this.session;
        try {
          const tail = this.input.finish();
          // Complete follows every accepted microphone sample, including the resampler's right edge.
          const remaining = Buffer.concat([
            ...(this.chunk ? [this.chunk] : []),
            ...this.queued.drain(),
            ...(tail?.length ? [tail] : []),
          ]);
          this.chunk = undefined;
          for (let offset = 0; offset < remaining.length; offset += FRAME_BYTES) {
            if (offset > 0) {
              await delay(FRAME_MS);
            }
            await socket.send({
              event_type: "input.audio.append",
              data: remaining.subarray(offset, offset + FRAME_BYTES).toString("base64"),
            });
          }
          this.setDeadline(COMPLETE_MS, "Gemini Live Duplex did not acknowledge completion");
          await socket.complete();
        } catch (cause) {
          this.fail(safeDuplexError(cause));
        }
      } else {
        this.stopClock();
        await this.cancelSession();
      }
    }
    await this.running;
    if (this.failure) {
      throw this.failure;
    }
  }

  isConnected(): boolean {
    return this.connected && !this.closing;
  }

  setMediaTimestamp(): void {}
  acknowledgeMark(): void {}
}
