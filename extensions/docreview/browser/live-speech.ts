import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";

// The Gateway transcription relay (the chat dictation path) takes G.711 µ-law at 8 kHz.
const SAMPLE_RATE_HZ = 8000;
const RELAY_ENCODING = "g711_ulaw";
// One capture frame (128 ms) is the precision of binding audio to a target at a switch.
const FRAME_SAMPLES = 1024;
const SEND_BYTES = 4096;
const VOICE_RMS = 0.015;
const PRE_ROLL_SAMPLES = SAMPLE_RATE_HZ / 2;
// A pause after speech closes the segment so its text lands without waiting for Stop.
const PAUSE_SAMPLES = SAMPLE_RATE_HZ * 1.2;
const MAX_SEGMENT_SAMPLES = SAMPLE_RATE_HZ * 30;
const IDLE_SAMPLES = SAMPLE_RATE_HZ * 8;
// Audio waiting for a transcription session; beyond this, recording stops instead of growing.
const MAX_QUEUED_BYTES = SAMPLE_RATE_HZ * 120;
// The Gateway admits two transcription relays per connection.
const MAX_SESSIONS = 2;
// After talk.session.close answers, the relay's terminal `close` event follows within its
// own provider drain (5 s); a local request deadline means buffered transcription is
// still finishing, so that wait is longer.
const CLOSE_WAIT_MS = 20_000;
const SLOW_CLOSE_WAIT_MS = 120_000;

export type LiveSpeechPhase = "idle" | "starting" | "listening" | "saving";
export type LiveSpeechSegment = { id: string; capturedAt: string };

export type LiveSpeechCallbacks<T> = {
  /** The live text of one segment, while the provider is still working on it. */
  onPartial: (target: T, text: string) => void;
  /** Final text per segment, in capture order; the next segment waits for this promise. */
  onFinal: (target: T, text: string, segment: LiveSpeechSegment) => Promise<void>;
  onLevel: (level: number) => void;
  onPhase: (phase: LiveSpeechPhase) => void;
  /** Speech followed by a pause. */
  onPause: () => void;
  /** No speech since the microphone opened or the last pause. */
  onIdle: () => void;
  /**
   * `stopped` is true when the failure ended the running capture; a late failure of an
   * earlier recording leaves the current one running. `target` names speech that was lost.
   */
  onError: (message: string, stopped: boolean, target?: T) => void;
};

export type LiveSpeech<T> = {
  /** Opens the microphone for `target`, or moves already running capture to it. */
  start: (target: T) => Promise<boolean>;
  /** Audio captured from now on belongs to `target`. */
  retarget: (target: T) => void;
  /** Releases the microphone now; resolves once every captured segment is delivered. */
  stop: () => Promise<void>;
  dispose: () => void;
};

type TalkEvent = {
  transcriptionSessionId?: unknown;
  type?: unknown;
  text?: unknown;
  final?: unknown;
  message?: unknown;
  reason?: unknown;
};

function floatToUlaw(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    let magnitude = Math.round(clamped < 0 ? clamped * -0x8000 : clamped * 0x7fff);
    const sign = clamped < 0 ? 0x80 : 0;
    magnitude = Math.min(magnitude, 32635) + 0x84;
    let exponent = 7;
    for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) {
      exponent -= 1;
    }
    bytes[i] = ~(sign | (exponent << 4) | ((magnitude >> (exponent + 3)) & 0x0f)) & 0xff;
  }
  return bytes;
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) {
    sum += Number.isFinite(sample) ? sample * sample : 0;
  }
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function describeMicrophoneError(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access is blocked. Allow the microphone for this page, then start again.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") {
    return "No microphone was found. Connect one, then start again.";
  }
  if (name === "NotReadableError") {
    return "The microphone is busy in another app. Close it there, then start again.";
  }
  return error instanceof Error && error.message ? error.message : "The microphone didn't start.";
}

function gatewayMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return "Transcription failed: " + (text || "the Gateway refused the request.");
}

/** One Gateway transcription session; it never rejects, it reports and keeps its text. */
class TranscriptionSession {
  private readonly finals: string[] = [];
  private partial = "";
  private sessionId: string | null = null;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private sending: Promise<void> = Promise.resolve();
  private failure: string | null = null;
  private readonly closed = Promise.withResolvers<void>();
  private readonly opened: Promise<boolean>;

  constructor(
    private readonly owner: SessionOwner,
    /** The capture this session belongs to. */
    readonly generation: number,
    private readonly onText: (text: string) => void,
  ) {
    this.opened = this.open();
  }

  get text(): string {
    return [...this.finals, this.partial].filter(Boolean).join(" ").trim();
  }

  private async open(): Promise<boolean> {
    await this.owner.acquire();
    try {
      const result = await this.owner.host.request<{
        sessionId: string;
        transcriptionSessionId?: string;
        audio?: { inputEncoding?: unknown; inputSampleRateHz?: unknown };
      }>("talk.session.create", {
        mode: "transcription",
        transport: "gateway-relay",
        brain: "none",
      });
      this.sessionId = result.sessionId;
      this.owner.route(result.transcriptionSessionId ?? result.sessionId, this);
      if (
        result.audio?.inputEncoding !== RELAY_ENCODING ||
        result.audio.inputSampleRateHz !== SAMPLE_RATE_HZ
      ) {
        this.fail(
          "Transcription failed: the Gateway asked for an audio format OpenReview doesn't send.",
        );
        return false;
      }
      return true;
    } catch (error) {
      this.fail(gatewayMessage(error));
      return false;
    }
  }

  handle(event: TalkEvent): void {
    const text = typeof event.text === "string" ? event.text.trim() : "";
    if (event.type === "partial") {
      this.partial = text;
      this.onText(this.text);
    } else if (event.type === "transcript" && event.final === true && text) {
      this.finals.push(text);
      this.partial = "";
      this.onText(this.text);
    } else if (event.type === "error") {
      this.fail(gatewayMessage(typeof event.message === "string" ? event.message : ""));
    } else if (event.type === "close") {
      if (event.reason === "error") {
        this.fail("The Gateway stopped transcribing.");
      }
      this.closed.resolve();
    }
  }

  push(bytes: Uint8Array): void {
    this.pending.push(bytes);
    this.pendingBytes += bytes.length;
    this.owner.queued += bytes.length;
    if (this.pendingBytes >= SEND_BYTES) {
      this.flush();
    }
  }

  private flush(): void {
    if (this.pendingBytes === 0) {
      return;
    }
    const audio = new Uint8Array(this.pendingBytes);
    let offset = 0;
    for (const chunk of this.pending) {
      audio.set(chunk, offset);
      offset += chunk.length;
    }
    this.pending = [];
    this.pendingBytes = 0;
    this.sending = this.sending.then(async () => {
      try {
        if (!(await this.opened) || this.failure) {
          return;
        }
        let binary = "";
        for (const byte of audio) {
          binary += String.fromCharCode(byte);
        }
        await this.owner.host.request("talk.session.appendAudio", {
          sessionId: this.sessionId,
          audioBase64: btoa(binary),
        });
      } catch (error) {
        this.fail(gatewayMessage(error));
      } finally {
        this.owner.queued -= audio.length;
      }
    });
  }

  /**
   * Sends the rest and waits for the relay's terminal `close` event. Only provider finals
   * become text; a partial the provider never confirmed comes back as `unconfirmed` and is
   * never saved as if it were final.
   */
  async finish(): Promise<{ text: string; unconfirmed: string; failure: string | null }> {
    this.flush();
    await this.sending;
    if ((await this.opened) && !this.failure) {
      let wait = CLOSE_WAIT_MS;
      try {
        await this.owner.host.request("talk.session.close", { sessionId: this.sessionId });
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "CLIENT_TIMEOUT"
        ) {
          wait = SLOW_CLOSE_WAIT_MS;
        } else {
          this.fail(gatewayMessage(error));
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const closed = await Promise.race([
        this.closed.promise.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), wait);
        }),
      ]);
      clearTimeout(timer);
      if (!closed) {
        this.fail("The Gateway didn't finish transcribing in time.");
      }
    }
    this.owner.release(this);
    return {
      text: this.finals.join(" ").trim(),
      unconfirmed: this.partial,
      failure: this.failure,
    };
  }

  private fail(message: string): void {
    if (!this.failure) {
      this.failure = message;
      this.closed.resolve();
      this.owner.fail(message, this);
    }
  }
}

type SessionOwner = {
  host: ControlUiHost;
  queued: number;
  acquire: () => Promise<void>;
  release: (session: TranscriptionSession) => void;
  route: (id: string, session: TranscriptionSession) => void;
  fail: (message: string, session?: TranscriptionSession) => void;
};

type Segment<T> = {
  id: string;
  target: T;
  capturedAt: string;
  samples: number;
  silent: number;
  preRoll: Uint8Array[];
  session: TranscriptionSession | null;
};

/**
 * Live review capture for the native page. Audio is bound to the target that is current
 * when it is captured; results arrive later and still go to that target, in capture order.
 * Text comes from the Gateway's configured transcription (the same relay chat dictation
 * uses); nothing here sends audio anywhere else.
 */
export function createLiveSpeech<T>(
  host: ControlUiHost,
  document: Document,
  callbacks: LiveSpeechCallbacks<T>,
): LiveSpeech<T> {
  let capture: { stream: MediaStream; context: AudioContext; nodes: AudioNode[] } | null = null;
  let capturing = false;
  let current: Segment<T> | null = null;
  let idle = 0;
  let idleReported = false;
  let pending = 0;
  let delivery: Promise<void> = Promise.resolve();
  let phase: LiveSpeechPhase = "idle";
  let unsubscribe: (() => void) | null = null;
  let attempt = 0;
  const routes = new Map<string, TranscriptionSession>();
  const waiters: (() => void)[] = [];
  let free = MAX_SESSIONS;

  const owner: SessionOwner = {
    host,
    queued: 0,
    async acquire() {
      if (free > 0) {
        free -= 1;
        return;
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    },
    release(session) {
      for (const [id, routed] of routes) {
        if (routed === session) {
          routes.delete(id);
        }
      }
      const next = waiters.shift();
      if (next) {
        next();
      } else {
        free += 1;
      }
    },
    route(id, session) {
      unsubscribe ??= host.onEvent("talk.event", (payload) => {
        const event = (payload ?? {}) as TalkEvent;
        if (typeof event.transcriptionSessionId === "string") {
          routes.get(event.transcriptionSessionId)?.handle(event);
        }
      });
      routes.set(id, session);
    },
    fail(message, session) {
      // Only a failure of the running capture stops it.
      const stopped = capturing && (!session || session.generation === attempt);
      if (stopped) {
        release();
      }
      callbacks.onError(message, stopped);
    },
  };

  function setPhase(next: LiveSpeechPhase): void {
    if (phase !== next) {
      phase = next;
      callbacks.onPhase(next);
    }
  }

  function syncPhase(): void {
    setPhase(capturing ? (capture ? "listening" : "starting") : pending > 0 ? "saving" : "idle");
  }

  function segment(target: T): Segment<T> {
    return {
      // Unique per capture; the server records each segment once even when a save is retried.
      id: `seg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
      target,
      capturedAt: new Date().toISOString(),
      samples: 0,
      silent: 0,
      preRoll: [],
      session: null,
    };
  }

  /** Hands a finished segment to the delivery chain, which keeps capture order. */
  function close(closing: Segment<T>): void {
    const session = closing.session;
    if (!session) {
      return;
    }
    pending += 1;
    const result = session.finish();
    const meta = { id: closing.id, capturedAt: closing.capturedAt };
    delivery = delivery
      .then(async () => {
        const { text, unconfirmed, failure } = await result;
        if (text) {
          await callbacks.onFinal(closing.target, text, meta);
        }
        if (unconfirmed) {
          const cause = failure
            ? failure.replace(/\.?$/u, ".")
            : "The transcription never confirmed this part.";
          callbacks.onError(
            `${cause} It wasn't saved: \u201c${unconfirmed}\u201d`,
            false,
            closing.target,
          );
        }
      })
      .catch(() => undefined)
      .finally(() => {
        pending -= 1;
        syncPhase();
      });
    syncPhase();
  }

  function frame(samples: Float32Array): void {
    const active = current;
    if (!capturing || !active) {
      return;
    }
    const level = rms(samples);
    callbacks.onLevel(Math.min(1, level * 8));
    const bytes = floatToUlaw(samples);
    active.samples += samples.length;
    if (level >= VOICE_RMS) {
      active.silent = 0;
      idle = 0;
      idleReported = false;
      if (!active.session) {
        const target = active.target;
        active.session = new TranscriptionSession(owner, attempt, (text) =>
          callbacks.onPartial(target, text),
        );
        for (const chunk of active.preRoll) {
          active.session.push(chunk);
        }
        active.preRoll = [];
      }
    } else {
      active.silent += samples.length;
      idle += samples.length;
    }
    if (active.session) {
      active.session.push(bytes);
    } else {
      active.preRoll.push(bytes);
      if (active.preRoll.length * FRAME_SAMPLES > PRE_ROLL_SAMPLES) {
        active.preRoll.shift();
      }
    }
    if (owner.queued > MAX_QUEUED_BYTES) {
      owner.fail(
        "Transcription fell behind, so recording stopped. OpenReview still saves what you already said.",
      );
      return;
    }
    if (active.session && active.silent >= PAUSE_SAMPLES) {
      retarget(active.target);
      callbacks.onPause();
    } else if (active.samples >= MAX_SEGMENT_SAMPLES) {
      retarget(active.target);
    }
    if (!idleReported && idle >= IDLE_SAMPLES) {
      idleReported = true;
      callbacks.onIdle();
    }
  }

  /** Releases the microphone; segments already captured still finish and deliver. */
  function release(): void {
    capturing = false;
    if (capture) {
      for (const track of capture.stream.getTracks()) {
        track.stop();
      }
      for (const node of capture.nodes) {
        node.disconnect();
      }
      void capture.context.close().catch(() => undefined);
      capture = null;
    }
    callbacks.onLevel(0);
    const closing = current;
    current = null;
    if (closing) {
      close(closing);
    }
    syncPhase();
  }

  function retarget(target: T): void {
    if (!capturing || !current) {
      return;
    }
    const closing = current;
    current = segment(target);
    close(closing);
  }

  async function start(target: T): Promise<boolean> {
    if (capturing) {
      if (current?.target !== target) {
        retarget(target);
      }
      return true;
    }
    capturing = true;
    const started = ++attempt;
    idle = 0;
    idleReported = false;
    current = segment(target);
    syncPhase();
    const window = document.defaultView;
    const devices = window?.navigator.mediaDevices;
    if (!window || !devices?.getUserMedia) {
      owner.fail("Live speech needs a secure page (HTTPS or localhost) to use the microphone.");
      return false;
    }
    let context: AudioContext | null = null;
    let stream: MediaStream | null = null;
    try {
      // Create the audio graph inside the click that started it, before the permission prompt.
      context = new window.AudioContext({ sampleRate: SAMPLE_RATE_HZ });
      stream = await devices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      if (!capturing || started !== attempt) {
        throw new Error("superseded");
      }
      if (context.sampleRate !== SAMPLE_RATE_HZ) {
        throw new Error("This browser can't record audio for transcription.");
      }
      const opened = stream;
      for (const track of opened.getTracks()) {
        // Unplugged, revoked or taken by the system: end this capture, keep what was said.
        track.addEventListener("ended", () => {
          if (capture?.stream === opened) {
            owner.fail("The microphone stopped. Start again when it's available.");
          }
        });
      }
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(FRAME_SAMPLES, 1, 1);
      const sink = context.createGain();
      sink.gain.value = 0;
      processor.onaudioprocess = (event) => frame(event.inputBuffer.getChannelData(0));
      source.connect(processor);
      // Keep the processor rendered without playing the microphone back.
      processor.connect(sink);
      sink.connect(context.destination);
      capture = { stream: opened, context, nodes: [source, processor, sink] };
      void context.resume().catch(() => undefined);
      syncPhase();
      return true;
    } catch (error) {
      for (const track of stream?.getTracks() ?? []) {
        track.stop();
      }
      void context?.close().catch(() => undefined);
      if (capturing && started === attempt) {
        owner.fail(describeMicrophoneError(error));
      }
      return false;
    }
  }

  function stop(): Promise<void> {
    release();
    return delivery;
  }

  return {
    start,
    retarget,
    stop,
    dispose() {
      void stop().finally(() => {
        unsubscribe?.();
        unsubscribe = null;
      });
    },
  };
}
