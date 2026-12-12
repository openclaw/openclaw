import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { RuntimeLogger } from "openclaw/plugin-sdk/plugin-runtime";
import type {
  RealtimeVoiceAudioChunkMetadata,
  RealtimeVoicePlaybackItem,
} from "openclaw/plugin-sdk/realtime-voice";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";

const CAFFEINATE_COMMAND = "/usr/bin/caffeinate";
const CAPTURE_CLOSE_SAFE_FRAME = Buffer.from([4, 0, 0, 0, 4, 0, 0, 0, 0]);
const FACETIME_AUDIO_SAMPLE_RATE_HZ = 24_000;
const OUTPUT_LATENCY_BUDGET_MS = 100;
// The paired device renders 48 kHz float32 stereo. This gives Core Audio about
// 21 ms of output buffering, enough to survive ordinary scheduler jitter.
const SOX_COREAUDIO_BUFFER_BYTES = 8 * 1024;
const SOX_COMMAND =
  [
    process.env.HOME ? `${process.env.HOME}/.homebrew/bin/sox` : undefined,
    "/opt/homebrew/bin/sox",
    "/usr/local/bin/sox",
  ].find((path): path is string => Boolean(path && existsSync(path))) ?? "sox";
export const FACETIME_FEED_DEVICE_NAME = "OpenClaw-Feed";
export const FACETIME_MIC_DEVICE_NAME = "OpenClaw-Mic";
const MAX_PLAYBACK_BUFFERED_BYTES = 2 * 1024 * 1024;

type AudioProcess =
  | { kind: "capture"; command: string }
  | { kind: "playback" }
  | { kind: "wake"; capturePid?: number };

type FaceTimeAudioPump = {
  suppressionReady(): Promise<void>;
  routeReady(): Promise<void>;
  processOutputSuppressed(this: void): boolean;
  writeOutputAudio(audio: Buffer, metadata?: RealtimeVoiceAudioChunkMetadata): void;
  getPlaybackState(): RealtimeVoicePlaybackItem[];
  finishOutputAudio(): void;
  clearOutputAudio(): void;
  playedAudioFrames(): number;
  queuedAudioFrames(): number;
  suspendMedia(): Promise<void>;
  stop(): Promise<void>;
};

function sanitizedAudioChildEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/(?:API_?KEY|AUTH|CREDENTIAL|PASSWORD|SECRET|TOKEN)/iu.test(key),
    ),
  );
}

class PlaybackClock {
  private generatedFrames = 0;
  private playedFramesBeforeSegment = 0;
  private playbackStartsAtMs = 0;
  private playbackUntilMs = 0;
  private retiredFrames = 0;
  private items: Array<{ itemId?: string; frames: number }> = [];

  append(frames: number, itemId?: string): void {
    const nowMs = Date.now();
    if (nowMs >= this.playbackUntilMs) {
      this.playedFramesBeforeSegment = this.generatedFrames;
      this.playbackStartsAtMs = nowMs + OUTPUT_LATENCY_BUDGET_MS;
      this.playbackUntilMs = this.playbackStartsAtMs;
    }
    this.generatedFrames += frames;
    this.playbackUntilMs += (frames / FACETIME_AUDIO_SAMPLE_RATE_HZ) * 1000;
    const previous = this.items.at(-1);
    if (previous && previous.itemId === itemId) {
      previous.frames += frames;
    } else {
      this.items.push({ itemId, frames });
    }
  }

  playbackState(): RealtimeVoicePlaybackItem[] {
    let remaining = Math.max(0, this.playedFrames() - this.retiredFrames);
    const playedByItem = new Map<string, number>();
    for (const item of this.items) {
      const consumed = Math.min(remaining, item.frames);
      remaining -= consumed;
      if (item.itemId) {
        playedByItem.set(item.itemId, (playedByItem.get(item.itemId) ?? 0) + consumed);
      }
    }
    return Array.from(playedByItem, ([itemId, frames]) => ({
      itemId,
      audioEndMs: Math.floor((frames * 1000) / FACETIME_AUDIO_SAMPLE_RATE_HZ),
    }));
  }

  retireItems(): void {
    this.items = [];
    this.retiredFrames = this.generatedFrames;
  }

  playedFrames(): number {
    const nowMs = Date.now();
    if (nowMs <= this.playbackStartsAtMs) {
      return this.playedFramesBeforeSegment;
    }
    const elapsedFrames =
      ((nowMs - this.playbackStartsAtMs) / 1000) * FACETIME_AUDIO_SAMPLE_RATE_HZ;
    return Math.min(this.generatedFrames, this.playedFramesBeforeSegment + elapsedFrames);
  }

  queuedFrames(): number {
    return Math.max(0, this.generatedFrames - this.playedFrames());
  }

  millisecondsUntilDrained(): number {
    return Math.max(0, this.playbackUntilMs - Date.now());
  }

  reset(): void {
    this.generatedFrames = 0;
    this.playedFramesBeforeSegment = 0;
    this.playbackStartsAtMs = 0;
    this.playbackUntilMs = 0;
    this.retireItems();
  }
}

function buildSoxOutputArguments(): string[] {
  return [
    "-q",
    "--buffer",
    String(SOX_COREAUDIO_BUFFER_BYTES),
    "-t",
    "raw",
    "-r",
    String(FACETIME_AUDIO_SAMPLE_RATE_HZ),
    "-c",
    "1",
    "-e",
    "signed-integer",
    "-b",
    "16",
    "-L",
    "-",
    "-t",
    "coreaudio",
    FACETIME_FEED_DEVICE_NAME,
  ];
}

function spawnAudioProcess(process: AudioProcess, env: NodeJS.ProcessEnv): ChildProcess {
  let command: string;
  let args: string[];
  let stdio: ["pipe" | "ignore", "pipe" | "ignore", "pipe" | "ignore"];
  switch (process.kind) {
    case "capture":
      command = process.command;
      args = [];
      stdio = ["pipe", "pipe", "pipe"];
      break;
    case "playback":
      command = SOX_COMMAND;
      args = buildSoxOutputArguments();
      stdio = ["pipe", "ignore", "pipe"];
      break;
    case "wake":
      command = CAFFEINATE_COMMAND;
      args = ["-d", "-i", ...(process.capturePid ? ["-w", String(process.capturePid)] : [])];
      stdio = ["ignore", "ignore", "pipe"];
      break;
  }
  return spawn(command, args, { env, stdio });
}

async function terminateProcess(proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (proc.killed && signal !== "SIGKILL") {
    return;
  }
  let exited = false;
  const exitedPromise = new Promise<void>((resolve) => {
    proc.on("exit", () => {
      exited = true;
      resolve();
    });
  });
  const signals: NodeJS.Signals[] = signal === "SIGKILL" ? [signal] : [signal, "SIGKILL"];
  for (const nextSignal of signals) {
    try {
      proc.kill(nextSignal);
    } catch {
      return;
    }
    await Promise.race([exitedPromise, sleepWithAbort(500, undefined, { ref: false })]);
    if (exited) {
      return;
    }
  }
}

function createAudioReadiness() {
  const deferred = createDeferred<void>();
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  void deferred.promise.catch(() => {});
  return {
    promise: deferred.promise,
    start(timeoutMs: number, onTimeout: () => void) {
      if (settled || timer) {
        return;
      }
      timer = setTimeout(onTimeout, timeoutMs).unref();
    },
    settle(error?: Error) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      timer = undefined;
      if (error) {
        deferred.reject(error);
      } else {
        deferred.resolve();
      }
    },
  };
}

export function startFaceTimeAudioPump(params: {
  captureBinary: string;
  logger: RuntimeLogger;
  onInputAudio: (audio: Buffer) => void;
  onError?: (error: Error) => boolean | void | Promise<boolean | void>;
  onSuppressionLost?: (error: Error) => void | Promise<void>;
  onPlaybackDrained?: () => void;
}): FaceTimeAudioPump {
  const childEnv = sanitizedAudioChildEnv();
  const playbackClock = new PlaybackClock();
  let drainTimer: NodeJS.Timeout | undefined;
  let outputProcess: ChildProcess;
  const captureProcess = spawnAudioProcess(
    { kind: "capture", command: params.captureBinary },
    childEnv,
  );
  let stopped = false;
  let mediaSuspended = false;
  let captureSuppressionActive = false;
  let captureFailureReported = false;
  let captureStderr = "";
  // The bridge prints why it stopped as its last line; without it an early exit reads only
  // "exited (1)", and a call that never rang on this Mac looks like a broken install.
  let captureLastLine = "";
  let captureExitReported = false;
  const captureReady = createAudioReadiness();
  const routeReady = createAudioReadiness();
  const reportFailure = (error: Error, suppressionLost: boolean) => {
    if (stopped) {
      return;
    }
    if (suppressionLost) {
      captureSuppressionActive = false;
      void params.onSuppressionLost?.(error);
    }
    captureReady.settle(error);
    routeReady.settle(error);
    params.logger.warn(`[facetime] native audio bridge failed: ${formatErrorMessage(error)}`);
    void Promise.resolve(params.onError?.(error)).then((safeToStop) => {
      if (safeToStop !== false) {
        void stop();
      }
    });
  };
  const cancelDrainTimer = () => {
    clearTimeout(drainTimer);
    drainTimer = undefined;
  };
  const spawnOutput = () => {
    // Playback stays out of the capture helper: an in-process AVAudioEngine can
    // rebind OpenClaw-Feed after FaceTime claims it and tear down the carrier.
    const proc = spawnAudioProcess({ kind: "playback" }, childEnv);
    const onError = (error: Error) => {
      if (!stopped && !mediaSuspended && proc === outputProcess) {
        reportFailure(error, false);
      }
    };
    proc.on("error", onError);
    proc.stdin?.on("error", onError);
    proc.on("exit", (code, signal) => {
      if (!stopped && !mediaSuspended && proc === outputProcess) {
        reportFailure(new Error(`SoX playback exited (${code ?? signal ?? "done"})`), false);
      }
    });
    proc.stderr?.on("data", (chunk) => {
      if (proc === outputProcess) {
        params.logger.debug?.(`[facetime] SoX playback: ${String(chunk).trim()}`);
      }
    });
    return proc;
  };
  outputProcess = spawnOutput();
  captureReady.start(10_000, () => {
    reportFailure(new Error("FaceTime process tap was not ready within 10 seconds"), true);
  });
  const clearPlayback = () => {
    if (stopped || mediaSuspended) {
      return;
    }
    const previous = outputProcess;
    outputProcess = spawnOutput();
    cancelDrainTimer();
    playbackClock.reset();
    void terminateProcess(previous, "SIGKILL");
  };
  const stop = async () => {
    if (stopped) {
      return;
    }
    mediaSuspended = true;
    captureSuppressionActive = false;
    captureReady.settle(new Error("FaceTime native audio bridge stopped before readiness"));
    routeReady.settle(new Error("FaceTime input route stopped before verification"));
    cancelDrainTimer();
    playbackClock.reset();
    try {
      captureProcess.stdin?.write(CAPTURE_CLOSE_SAFE_FRAME);
      captureProcess.stdin?.end();
    } catch {
      // Process exit below remains joined.
    }
    stopped = true;
    await Promise.all([
      terminateProcess(captureProcess),
      terminateProcess(outputProcess, "SIGKILL"),
      wakeProcess ? terminateProcess(wakeProcess) : Promise.resolve(),
    ]);
  };
  const wakeProcess = existsSync(CAFFEINATE_COMMAND)
    ? spawnAudioProcess({ kind: "wake", capturePid: captureProcess.pid }, childEnv)
    : undefined;
  wakeProcess?.on("error", () => undefined);
  captureProcess.on("error", (error) => reportFailure(error, true));
  captureProcess.stdin?.on("error", (error) => reportFailure(error, false));
  captureProcess.on("exit", (code, signal) => {
    if (!stopped) {
      captureExitReported = true;
      const lastOutput = captureLastLine ? `; last output: ${captureLastLine}` : "";
      reportFailure(
        new Error(`native audio bridge exited (${code ?? signal ?? "done"})${lastOutput}`),
        true,
      );
    }
  });
  captureProcess.stderr?.on("data", (chunk) => {
    const message = String(chunk);
    captureStderr = `${captureStderr}${message}`.slice(-8192);
    for (const line of captureStderr.split(/\r?\n/u).slice(0, -1)) {
      const said = line.replace(/^facetime-audio-capture:\s*/u, "").trim();
      if (said) {
        captureLastLine = said.slice(0, 300);
        if (captureExitReported) {
          // Node may deliver the bridge's final line after `exit`. Suppression loss is
          // reported at exit and cannot wait for it, so the line goes to the log instead.
          params.logger.warn(`[facetime] native audio bridge last output: ${captureLastLine}`);
        }
      }
      if (line.includes("started FaceTime process tap")) {
        captureSuppressionActive = true;
        captureReady.settle();
      }
      if (line.includes("verified OpenClaw-Mic input route")) {
        routeReady.settle();
      }
      const fatal = line.match(/facetime-audio-capture: fatal(?:-safety-retained)?:\s*(.*)$/u);
      if (!captureFailureReported && fatal) {
        captureFailureReported = true;
        const detail = fatal[1]?.trim();
        reportFailure(
          new Error(
            detail
              ? `native FaceTime safety monitor reported a fatal error: ${detail}`
              : "native FaceTime safety monitor reported a fatal error",
          ),
          false,
        );
      }
    }
    captureStderr = captureStderr.split(/\r?\n/u).at(-1) ?? "";
  });
  captureProcess.stdout?.on("data", (chunk) => {
    if (!stopped && !mediaSuspended) {
      const audio = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (audio.byteLength > 0) {
        params.onInputAudio(audio);
      }
    }
  });

  return {
    suppressionReady: async () => await captureReady.promise,
    routeReady: async () => {
      routeReady.start(15_000, () => {
        reportFailure(new Error("FaceTime input route was not verified within 15 seconds"), true);
      });
      await routeReady.promise;
    },
    processOutputSuppressed: () => captureSuppressionActive,
    writeOutputAudio(audio, metadata) {
      if (stopped || mediaSuspended || audio.byteLength === 0) {
        return;
      }
      const bufferedBytes = outputProcess.stdin?.writableLength ?? 0;
      if (bufferedBytes + audio.byteLength > MAX_PLAYBACK_BUFFERED_BYTES) {
        reportFailure(new Error("SoX playback queue exceeded 2 MiB"), false);
        return;
      }
      if (!outputProcess.stdin) {
        reportFailure(new Error("SoX playback stdin is unavailable"), false);
        return;
      }
      try {
        cancelDrainTimer();
        outputProcess.stdin.write(audio);
        playbackClock.append(audio.byteLength / 2, metadata?.itemId);
      } catch (error) {
        reportFailure(error instanceof Error ? error : new Error(formatErrorMessage(error)), false);
      }
    },
    finishOutputAudio() {
      if (stopped || mediaSuspended) {
        return;
      }
      if (playbackClock.queuedFrames() <= 0) {
        playbackClock.retireItems();
        return;
      }
      cancelDrainTimer();
      const notifyWhenDrained = () => {
        if (stopped || mediaSuspended) {
          return;
        }
        const delayMs = Math.ceil(playbackClock.millisecondsUntilDrained());
        if (delayMs > 0) {
          drainTimer = setTimeout(notifyWhenDrained, Math.max(1, delayMs)).unref();
          return;
        }
        drainTimer = undefined;
        playbackClock.retireItems();
        params.onPlaybackDrained?.();
      };
      notifyWhenDrained();
    },
    getPlaybackState: () => playbackClock.playbackState(),
    clearOutputAudio: clearPlayback,
    playedAudioFrames: () => Math.floor(playbackClock.playedFrames()),
    queuedAudioFrames: () => Math.ceil(playbackClock.queuedFrames()),
    async suspendMedia() {
      if (!stopped && !mediaSuspended) {
        mediaSuspended = true;
        cancelDrainTimer();
        playbackClock.reset();
        await terminateProcess(outputProcess, "SIGKILL");
      }
    },
    stop,
  };
}
