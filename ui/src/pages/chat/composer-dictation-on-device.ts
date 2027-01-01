import { loadSettings } from "../../app/settings.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { t } from "../../i18n/index.ts";
import {
  dictationLanguage,
  dictationPacks,
  openDictationWorker,
} from "../../lib/dictation/dictation-packs.ts";
import {
  DICTATION_SAMPLE_RATE_HZ,
  type DictationModel,
} from "../../lib/dictation/dictation-protocol.ts";
import { showToast } from "../../lib/toast.ts";
import type {
  ComposerDictationSessionCallbacks,
  ComposerDictationSessions,
  DictationSession,
} from "./composer-dictation-session.ts";
import { RealtimeTalkMediaStreamMeter, RealtimeTalkPcmInputPump } from "./talk/audio.ts";
import { RealtimeTalkInputOwner } from "./talk/capture.ts";
import { RealtimeTalkLevelSignal } from "./talk/level.ts";

const FRAME_SAMPLES = 512;

type Pack = NonNullable<ReturnType<typeof dictationLanguage>["pack"]>;
const announced = new Set<Pack>();

class DictationEngineError extends Error {}

export async function prepareOnDeviceDictation(signal: AbortSignal) {
  const language = dictationLanguage();
  const { pack } = language;
  const model = await dictationPacks.model(language);
  if (model) {
    return {
      start: (sessions: ComposerDictationSessions, allowed: () => boolean) =>
        startOnDevice(sessions, model, allowed),
    };
  }
  if (!pack || !dictationPacks.supported || signal.aborted) {
    return undefined;
  }
  let consent = loadSettings().dictationPacks?.[pack];
  if (!consent) {
    const accepted = await showConfirmDialog({
      title: t("chat.dictation.offerTitle"),
      message: t("chat.dictation.offerBody", {
        language: language.name,
        size: dictationPacks.size(pack),
      }),
      confirmLabel: t("chat.dictation.packDownload"),
      cancelLabel: t("chat.dictation.offerDecline"),
      signal,
    });
    if (signal.aborted) {
      return undefined;
    }
    consent = accepted ? "accepted" : "declined";
    dictationPacks.consent(pack, consent);
    if (accepted) {
      void dictationPacks.download(pack).then(() => reportFailure(pack));
    }
  } else if (consent === "accepted") {
    void dictationPacks.download(pack);
  }
  return {
    announceDownload: consent === "accepted" ? () => announceDownload(pack) : undefined,
  };
}

function reportFailure(pack: Pack): void {
  const failure = dictationPacks.failure(pack);
  if (failure) {
    showToast({ severity: "error", message: t(`chat.dictation.packFailure.${failure}`) });
  }
}

function announceDownload(pack: Pack): void {
  if (announced.has(pack)) {
    return;
  }
  announced.add(pack);
  const finished = new AbortController();
  const stop = () => {
    announced.delete(pack);
    unsubscribe();
  };
  const show = () => {
    const percent = dictationPacks.percent(pack);
    if (percent === undefined) {
      stop();
      finished.abort();
      reportFailure(pack);
      return;
    }
    showToast({
      severity: "progress",
      dedupeKey: `dictation-pack:${pack}`,
      durationMs: null,
      signal: finished.signal,
      message: t("chat.dictation.packDownloading", { percent: String(percent) }),
      onDismiss: (reason) => {
        if (reason === "dismiss") {
          stop();
        }
      },
    });
  };
  const unsubscribe = dictationPacks.subscribe(show);
  show();
}

async function startOnDevice(
  sessions: ComposerDictationSessions,
  model: DictationModel,
  allowed: () => boolean,
): Promise<string | undefined> {
  try {
    await sessions.start((callbacks) => new OnDeviceDictationSession(model, callbacks, allowed));
    return undefined;
  } catch (error) {
    if (error instanceof DictationEngineError) {
      return t("chat.dictation.onDeviceFailed");
    }
    throw error;
  }
}

class OnDeviceDictationSession implements DictationSession {
  readonly inputLevel = new RealtimeTalkLevelSignal();
  private readonly input = new RealtimeTalkInputOwner((detail) => this.reportFailure(detail));
  private readonly inputPump = new RealtimeTalkPcmInputPump();
  private readonly inputMeter = new RealtimeTalkMediaStreamMeter((level) =>
    this.inputLevel.set(level),
  );
  private readonly loaded = Promise.withResolvers<void>();
  private readonly finished = Promise.withResolvers<void>();
  private readonly worker: ReturnType<typeof openDictationWorker>;
  private ready = false;
  private context: AudioContext | undefined;
  private transcript = "";
  private stopped = false;
  private discarded = false;
  private failed = false;

  constructor(
    model: DictationModel,
    private readonly callbacks: ComposerDictationSessionCallbacks,
    private readonly allowed: () => boolean,
  ) {
    this.loaded.promise.catch(() => undefined);
    this.worker = openDictationWorker((reply) => {
      if (reply.type === "ready") {
        this.ready = true;
        this.loaded.resolve();
      } else if (reply.type === "transcript") {
        this.transcript = reply.text;
        this.callbacks.onTranscriptChange();
      } else if (reply.type === "failed") {
        this.loaded.reject(new DictationEngineError());
        this.finished.resolve();
        if (this.ready || this.stopped) {
          this.reportFailure(t("chat.composer.dictationFailed"));
        }
      } else {
        this.finished.resolve();
      }
    });
    this.worker.send({ type: "load", model });
  }

  get canDeliver(): boolean {
    return !this.discarded && this.allowed();
  }

  async start(): Promise<void> {
    try {
      this.context = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE_HZ });
      if (this.context.sampleRate !== DICTATION_SAMPLE_RATE_HZ) {
        throw new DictationEngineError();
      }
      const media = await this.input.open(
        loadSettings().realtimeTalkInputDeviceId?.trim() || undefined,
      );
      if (this.stopped) {
        return;
      }
      this.inputMeter.start(media, this.context);
      this.inputPump.start(
        media,
        this.context,
        (frame) => {
          const samples = Float32Array.from(frame);
          this.worker.send({ type: "audio", samples }, [samples.buffer]);
        },
        FRAME_SAMPLES,
      );
      await this.loaded.promise;
      if (!this.stopped) {
        this.callbacks.onReady();
      }
    } catch (error) {
      if (error instanceof DictationEngineError && !this.stopped) {
        await this.cancel();
      }
      throw error;
    }
  }

  transcriptSnapshot(): string {
    return this.transcript;
  }

  markGatewayDisconnected(): boolean {
    return false;
  }

  async finish(requireTranscript?: true): Promise<string> {
    this.stopCapture();
    this.worker.send({ type: "finish" });
    await this.finished.promise;
    this.worker.close();
    if (this.discarded) {
      return "";
    }
    if (requireTranscript && !this.transcript) {
      this.reportFailure(t("chat.composer.dictationFailed"));
    }
    return this.transcript;
  }

  async cancel(): Promise<void> {
    this.discarded = true;
    this.stopCapture();
    this.worker.close();
    this.finished.resolve();
  }

  private reportFailure(message: string): void {
    if (this.failed) {
      return;
    }
    this.failed = true;
    this.callbacks.onError(message, Boolean(this.transcript));
  }

  private stopCapture(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.input.stop();
    this.inputPump.stop();
    this.inputMeter.stop();
    void this.context?.close();
  }
}
