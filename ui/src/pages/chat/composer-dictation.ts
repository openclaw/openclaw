import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { loadSettings } from "../../app/settings.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import type { ChatAttachmentControlsProps } from "./components/chat-attachment-controls.types.ts";
import type { createComposerAudioRecorder } from "./components/chat-audio-recorder.ts";
import type {
  ComposerDictationRecovery,
  ComposerDictationRecoveryTarget,
} from "./composer-dictation-recovery.ts";
import type {
  ComposerDictationDelivery,
  ComposerDictationSessions,
  placeComposerDictation,
} from "./composer-dictation-session.ts";
import type { RealtimeTalkLevelSignal } from "./talk/level.ts";

type DictationPhase = "idle" | "starting" | "connecting" | "recording" | "stopping";

type ComposerRecording = { controls: ChatAttachmentControlsProps; revision: string };

export type ComposerDictationFailure = {
  kind: "interrupted" | "recovering" | "start" | "busy" | "capture";
  preservesText: boolean;
};

type RecoveryAttempt = {
  client: GatewayBrowserClient;
  sessionKey: string;
  target: ComposerDictationRecoveryTarget;
  generation: number;
  controller?: ComposerDictationRecovery;
};

type ComposerDictationOwnerOptions = ComposerDictationDelivery & {
  client: GatewayBrowserClient | null;
  sessionKey?: string;
  prepareSession?: () => Promise<string | undefined>;
  draftKey?: string;
  connected: boolean;
  readDictationReady?: () => boolean | Promise<boolean | "deferred" | undefined>;
  canDictateOnDevice?: () => boolean;
  recovery?: ComposerDictationRecoveryTarget;
  canRestore?: () => boolean;
  onRecovered?: () => void;
  onError: (message: string, failure: ComposerDictationFailure) => void;
  onOpenDictationSettings?: () => void;
};

export class ComposerDictationOwner extends EventTarget {
  private readonly playback = new GatewaySpeechPlayback();
  private phase: DictationPhase = "idle";
  private cancellationListeners: AbortController | null = null;
  private captureStart: AbortController | undefined;
  private recordingRequested = false;
  private onDeviceFailed = false;
  private audio?: ReturnType<typeof createComposerAudioRecorder>;
  private dictation: ComposerDictationSessions | undefined;
  private recovery?: RecoveryAttempt;
  private disposed = false;

  constructor(private options: ComposerDictationOwnerOptions) {
    super();
  }

  subscribe(listener: () => void) {
    return listen(this, "change", listener);
  }

  get active(): boolean {
    return this.phase === "connecting" || this.phase === "recording" || this.phase === "stopping";
  }

  get recordingAudio(): boolean {
    return this.recordingRequested;
  }

  get connecting(): boolean {
    return this.phase === "connecting";
  }

  get finalizing(): boolean {
    return this.phase === "stopping";
  }

  get transcribing(): boolean {
    return Boolean(this.dictation?.size);
  }

  get locksComposer(): boolean {
    return this.phase !== "idle";
  }

  placeTranscript(
    ...args: Parameters<typeof placeComposerDictation>
  ): ReturnType<typeof placeComposerDictation> | undefined {
    return this.dictation?.place(...args);
  }

  get inputLevel(): RealtimeTalkLevelSignal | undefined {
    return this.audio?.inputLevel ?? this.dictation?.current?.inputLevel;
  }

  get transcript(): string {
    return this.dictation?.current?.transcriptSnapshot() ?? "";
  }

  get recoveredInsertOffered(): boolean {
    return this.recovery?.controller?.insertOffered === true;
  }

  get canInsertRecovered(): boolean {
    return this.recovery?.controller?.canInsert === true;
  }

  insertRecovered(): void {
    this.recovery?.controller?.act("insert");
  }

  dismissRecovered(): void {
    this.recovery?.controller?.act("dismiss");
  }

  async finishActive(): Promise<boolean> {
    return (await this.stop({ commit: true })) === true;
  }

  async finishForSend(): Promise<boolean> {
    const { client, draftKey } = this.options;
    const generation = client?.connectionGeneration;
    const recording = this.recordingAudio;
    const result = await this.stop({ commit: true });
    return (
      (recording ? result === true : result !== "deferred") &&
      !this.disposed &&
      this.options.connected &&
      this.options.draftKey === draftKey &&
      this.options.client === client &&
      client?.connected !== false &&
      client?.connectionGeneration === generation
    );
  }

  startDirect(recording?: ComposerRecording): boolean {
    if (this.phase !== "idle" || !this.canStart()) {
      return false;
    }
    this.recordingRequested = Boolean(recording);
    this.setPhase("starting");
    void this.start(recording);
    return true;
  }

  update(options: ComposerDictationOwnerOptions): void {
    if (
      this.options.client !== options.client ||
      this.options.sessionKey !== options.sessionKey ||
      this.options.draftKey !== options.draftKey
    ) {
      if (this.options.client?.connected === false) {
        this.dictation?.current?.markGatewayDisconnected();
        this.dictation?.markGatewayDisconnected();
      }
      this.cancel(true);
    }
    const disconnected = this.options.connected && !options.connected;
    this.options = options;
    this.syncRecovery();
    if (!options.connected) {
      this.dictation?.markGatewayDisconnected(disconnected ? options : undefined);
    }
    if (this.locksComposer && !this.finalizing && !this.canStart()) {
      const keepFinal = this.active && !options.connected;
      const interrupted = keepFinal && this.dictation?.interruptCurrent();
      void this.stop({ commit: keepFinal });
      if (interrupted) {
        interrupted(options);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.recovery?.controller?.dispose();
    this.recovery = undefined;
    this.cancel(true);
  }

  private syncRecovery(): void {
    const { client, connected, recovery, sessionKey } = this.options;
    const existing = this.recovery;
    if (
      !connected ||
      !client?.connected ||
      !recovery ||
      !sessionKey ||
      existing?.client !== client ||
      existing.sessionKey !== sessionKey ||
      existing.target.sessionId !== recovery.sessionId ||
      existing.target.scopeIdentity !== recovery.scopeIdentity ||
      existing.generation !== client.connectionGeneration
    ) {
      existing?.controller?.dispose();
      this.recovery = undefined;
      if (!this.disposed && connected && client?.connected && recovery && sessionKey) {
        this.recovery = {
          client,
          sessionKey,
          target: recovery,
          generation: client.connectionGeneration,
        };
        void this.refreshRecovery(this.recovery);
      }
    }
    this.recovery?.controller?.resume();
  }

  private async refreshRecovery(attempt: RecoveryAttempt): Promise<void> {
    if (attempt.controller) {
      return attempt.controller.fetch();
    }
    const { client, sessionKey, target, generation } = attempt;
    try {
      const pending = await target.list();
      if (!pending.length || this.recovery !== attempt) {
        return;
      }
      const { ComposerDictationRecovery } = await retryControlUiImport(
        () => import("./composer-dictation-recovery.ts"),
      );
      if (
        this.recovery !== attempt ||
        attempt.controller ||
        !client.connected ||
        client.connectionGeneration !== generation
      ) {
        return;
      }
      attempt.controller = new ComposerDictationRecovery(
        client,
        sessionKey,
        target,
        () =>
          !this.options.realtimeTalkActive &&
          !this.locksComposer &&
          !this.transcribing &&
          this.options.canRestore?.() !== false,
        (restored) => {
          if (restored) {
            this.options.onRecovered?.();
          }
          this.dispatchEvent(new Event("change"));
        },
        generation,
        pending,
      );
    } catch {}
  }

  cancel(preserveRecovery = false): void {
    this.playback.stop();
    if (this.dictation?.size) {
      this.dictation.retire(preserveRecovery);
      this.notify();
    }
    void this.stop({ commit: false, preserveRecovery });
  }

  private readonly handleDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || (this.phase === "idle" && !this.transcribing)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
  };

  private canStart(): boolean {
    return (
      this.options.enabled &&
      this.options.connected &&
      !this.options.realtimeTalkActive &&
      this.options.client !== null
    );
  }

  private async start(recording?: ComposerRecording): Promise<void> {
    const client = this.options.client;
    if (this.phase !== "starting" || !client || !this.canStart()) {
      await this.stop({ commit: false });
      return;
    }
    const captureStart = new AbortController();
    this.captureStart = captureStart;
    this.setPhase("connecting");
    if (this.captureStart !== captureStart) {
      return;
    }
    const canCapture = () =>
      this.captureStart === captureStart && !this.disposed && this.connecting && this.canStart();
    let describeStartError = (error: unknown): [string, ComposerDictationFailure["kind"]] => [
      formatUiError(error),
      recording ? "capture" : "start",
    ];
    try {
      if (recording) {
        this.playback.prepare(client, () => this.cancel());
        const { createComposerAudioRecorder } = await retryControlUiImport(
          () => import("./components/chat-audio-recorder.ts"),
        );
        if (!canCapture()) {
          return;
        }
        const audio = createComposerAudioRecorder(
          recording.controls,
          {
            ready: () => {
              if (this.audio === audio && this.connecting) {
                this.setPhase("recording");
              }
            },
            limit: () => {
              if (this.audio === audio) {
                void this.stop({ commit: true, atLimit: true });
              }
            },
            cancel: (message) => {
              if (this.audio !== audio) {
                return;
              }
              if (message) {
                this.options.onError(message, { kind: "capture", preservesText: false });
              }
              this.cancel();
            },
          },
          recording.revision,
        );
        this.audio = audio;
        await audio.start();
        return;
      }
      this.playback.reserve(client, () => this.cancel());
      const {
        ComposerDictationSession,
        ComposerDictationSessions,
        describeDictationStartError,
        showDictationUnavailable,
      } = await retryControlUiImport(() => import("./composer-dictation-session.ts"));
      if (!canCapture()) {
        return;
      }
      this.dictation ??= new ComposerDictationSessions(
        this,
        () => (this.disposed ? undefined : this.options),
        () => {
          if (this.connecting) {
            this.setPhase("recording");
          }
        },
      );
      const allowsOnDevice = () => this.options.canDictateOnDevice?.() === true;
      const useGateway = this.onDeviceFailed;
      this.onDeviceFailed = false;
      const failOnDevice = async (message: string) => {
        this.onDeviceFailed = true;
        this.options.onError(message, { kind: "capture", preservesText: false });
        await this.stop({ commit: false });
      };
      const { dictationEngine, dictationPacks } = loadSettings();
      let lookupFailed = false;
      const onDevice =
        !useGateway && allowsOnDevice() && dictationEngine !== "gateway"
          ? await retryControlUiImport(() => import("./composer-dictation-on-device.ts"))
              .then((module) => module.prepareOnDeviceDictation(captureStart.signal))
              .catch(() => {
                lookupFailed = Object.values(dictationPacks ?? {}).includes("accepted");
                return undefined;
              })
          : undefined;
      if (!canCapture()) {
        return;
      }
      if (lookupFailed) {
        await failOnDevice(t("chat.dictation.onDeviceFailed"));
        return;
      }
      if (onDevice?.start) {
        this.playback.prepare(client);
        describeStartError = describeDictationStartError;
        const failure = await onDevice.start(this.dictation, allowsOnDevice);
        if (failure && canCapture()) {
          await failOnDevice(failure);
        }
        return;
      }
      const sessionKey = this.options.prepareSession
        ? await this.options.prepareSession()
        : this.options.sessionKey;
      if (!canCapture()) {
        return;
      }
      const ready =
        this.options.prepareSession || !this.options.readDictationReady
          ? true
          : await this.options.readDictationReady();
      if (!canCapture()) {
        return;
      }
      if (ready !== true) {
        if (ready === false && onDevice?.announceDownload) {
          onDevice.announceDownload();
        } else {
          showDictationUnavailable(ready, this.options.onOpenDictationSettings);
        }
        await this.stop({ commit: false });
        return;
      }
      this.playback.prepare(client);
      describeStartError = describeDictationStartError;
      const { recovery } = this.options;
      await this.dictation.start(
        (callbacks) =>
          new ComposerDictationSession(client, callbacks, {
            sessionKey,
            fastFirstFrame: true,
            recovery,
          }),
      );
    } catch (error) {
      if (this.captureStart !== captureStart || this.disposed || this.finalizing) {
        return;
      }
      const [message, kind] = describeStartError(error);
      this.options.onError(message, { kind, preservesText: false });
      await this.stop({ commit: false });
    }
  }

  private stop(options: {
    commit: boolean;
    preserveRecovery?: boolean;
    atLimit?: boolean;
  }): Promise<boolean | "deferred"> {
    this.captureStart?.abort();
    this.captureStart = undefined;
    if (this.phase === "idle" || this.phase === "stopping") {
      return Promise.resolve(false);
    }
    const audio = this.audio;
    if (audio) {
      const release = () => {
        this.audio = undefined;
        this.setPhase("idle");
        this.releasePlayback();
      };
      if (!options.commit) {
        audio.cancel();
        release();
        return Promise.resolve(false);
      }
      this.setPhase("stopping");
      return audio.finish(options.atLimit === true).finally(release);
    }
    const wasActive = this.active;
    const dictation = this.dictation;
    if (!dictation?.current) {
      this.setPhase("idle");
      this.releasePlayback();
      return Promise.resolve(false);
    }
    this.setPhase("stopping");
    const session = dictation.current;
    dictation.current = undefined;
    this.setPhase("idle");
    if (!options.commit) {
      this.releasePlayback();
      void session.cancel(options.preserveRecovery).catch(() => undefined);
      return Promise.resolve(false);
    }
    const committed = dictation.commit(session, wasActive).then((result) => {
      if (result === "deferred" && this.recovery) {
        void this.refreshRecovery(this.recovery);
      }
      this.releasePlayback();
      this.notify();
      this.recovery?.controller?.resume();
      return result;
    });
    this.notify();
    return committed;
  }

  private releasePlayback(): void {
    if (this.phase === "idle" && !this.transcribing) {
      this.playback.stop();
    }
  }

  private notify(): void {
    this.syncCancellationListeners();
    this.dispatchEvent(new Event("change"));
  }

  private setPhase(phase: DictationPhase): void {
    if (this.phase === phase) {
      return;
    }
    if (phase === "idle") {
      this.recordingRequested = false;
    }
    this.phase = phase;
    this.notify();
  }

  private syncCancellationListeners(): void {
    if (this.phase !== "idle" || this.transcribing) {
      if (this.cancellationListeners) {
        return;
      }
      this.cancellationListeners = new AbortController();
      const options = { signal: this.cancellationListeners.signal, capture: true };
      listen(document, "keydown", this.handleDocumentKeyDown, options);
    } else {
      this.cancellationListeners?.abort();
      this.cancellationListeners = null;
    }
  }
}
