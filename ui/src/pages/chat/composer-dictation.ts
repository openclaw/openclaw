import type { GatewayBrowserClient } from "../../api/gateway.ts";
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
  ComposerDictationCommits,
  ComposerDictationSession,
  placeComposerDictation,
} from "./composer-dictation-session.ts";
import type { RealtimeTalkLevelSignal } from "./talk/level.ts";

type DictationPhase = "idle" | "starting" | "connecting" | "recording" | "stopping";

type ComposerRecording = { controls: ChatAttachmentControlsProps; revision?: string };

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

type ComposerDictationOwnerOptions = {
  client: GatewayBrowserClient | null;
  sessionKey?: string;
  prepareSession?: () => Promise<string | undefined>;
  draftKey?: string;
  connected: boolean;
  enabled: boolean;
  readDictationReady?: () => boolean | Promise<boolean | undefined>;
  realtimeTalkActive: boolean;
  recovery?: ComposerDictationRecoveryTarget;
  canRestore?: () => boolean;
  onRecovered?: () => void;
  onCommit: (
    text: string,
    late?: true,
    preservePreview?: true,
    recording?: { id: string; canSave: () => boolean },
  ) => void | boolean | Promise<boolean>;
  onError: (message: string, failure: ComposerDictationFailure) => void;
  onOpenDictationSettings?: () => void;
};

export class ComposerDictationOwner extends EventTarget {
  private readonly playback = new GatewaySpeechPlayback();
  private phase: DictationPhase = "idle";
  private cancellationListeners: AbortController | null = null;
  private captureStart: object | undefined;
  private recordingRequested = false;
  private audio?: ReturnType<typeof createComposerAudioRecorder>;
  private session: ComposerDictationSession | null = null;
  private commits: ComposerDictationCommits | undefined;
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
    return Boolean(this.commits?.size);
  }

  get locksComposer(): boolean {
    return this.phase !== "idle";
  }

  placeTranscript(
    ...args: Parameters<typeof placeComposerDictation>
  ): ReturnType<typeof placeComposerDictation> | undefined {
    return this.commits?.place(...args);
  }

  get inputLevel(): RealtimeTalkLevelSignal | undefined {
    return this.audio?.inputLevel ?? this.session?.inputLevel;
  }

  get transcript(): string {
    return this.session?.transcriptSnapshot() ?? "";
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
        this.session?.markGatewayDisconnected();
        this.commits?.markGatewayDisconnected();
      }
      this.cancel(true);
    }
    const disconnected = this.options.connected && !options.connected;
    this.options = options;
    this.syncRecovery();
    if (!options.connected) {
      const recovering =
        this.commits?.markGatewayDisconnected() || Boolean(this.session?.recoveryRecordingId);
      if (disconnected && recovering) {
        options.onError(t("chat.composer.dictationDisconnected"), {
          kind: "recovering",
          preservesText: false,
        });
      }
    }
    if (this.phase === "stopping") {
      return;
    }
    if (this.phase !== "idle" && !this.canStart()) {
      const keepFinal = this.active && !options.connected;
      const recovering = Boolean(this.session?.recoveryRecordingId);
      const preservesText = keepFinal ? (this.session?.markGatewayDisconnected() ?? false) : false;
      void this.stop({ commit: keepFinal });
      if (keepFinal && preservesText && !recovering) {
        options.onError(t("chat.composer.dictationDisconnected"), {
          kind: "interrupted",
          preservesText,
        });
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
    if (this.commits?.size) {
      this.commits.retire(preserveRecovery);
      this.pendingCommitsChanged();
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
    const captureStart = {};
    this.captureStart = captureStart;
    this.setPhase("connecting");
    if (this.captureStart !== captureStart) {
      return;
    }
    let describeStartError = (error: unknown): [string, ComposerDictationFailure["kind"]] => [
      formatUiError(error),
      recording ? "capture" : "start",
    ];
    try {
      this.playback.prepare(client, () => this.cancel());
      if (recording) {
        const { createComposerAudioRecorder } = await retryControlUiImport(
          () => import("./components/chat-audio-recorder.ts"),
        );
        if (
          this.captureStart !== captureStart ||
          this.disposed ||
          !this.connecting ||
          !this.canStart()
        ) {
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
      const sessionKey = this.options.prepareSession
        ? await this.options.prepareSession()
        : this.options.sessionKey;
      const ready =
        this.options.prepareSession || !this.options.readDictationReady
          ? true
          : await this.options.readDictationReady();
      const {
        ComposerDictationSession,
        ComposerDictationCommits,
        describeDictationStartError,
        showDictationUnavailable,
      } = await retryControlUiImport(() => import("./composer-dictation-session.ts"));
      if (
        this.captureStart !== captureStart ||
        this.disposed ||
        !this.connecting ||
        !this.canStart()
      ) {
        return;
      }
      if (!ready) {
        showDictationUnavailable(ready, this.options.onOpenDictationSettings);
        await this.stop({ commit: false });
        return;
      }
      describeStartError = describeDictationStartError;
      const commits = (this.commits ??= new ComposerDictationCommits());
      const session = new ComposerDictationSession(
        client,
        {
          onError: (message, preservesText) => {
            if (this.session !== session && !commits.has(session)) {
              return;
            }
            try {
              this.options.onError(message, { kind: "interrupted", preservesText });
            } finally {
              if (this.session === session) {
                void this.stop({ commit: true });
              } else if (commits.has(session)) {
                this.dispatchEvent(new Event("change"));
              }
            }
          },
          onTranscriptChange: () => this.dispatchEvent(new Event("change")),
          onReady: () => {
            if (this.session === session && this.phase === "connecting") {
              this.setPhase("recording");
            }
          },
        },
        {
          sessionKey,
          fastFirstFrame: true,
          recovery: this.options.recovery,
        },
      );
      this.session = session;
      await session.start();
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
    this.captureStart = undefined;
    if (this.phase === "idle" || this.phase === "stopping") {
      return Promise.resolve(false);
    }
    const audio = this.audio;
    if (audio) {
      if (!options.commit) {
        audio.cancel();
        this.audio = undefined;
        this.setPhase("idle");
        this.releasePlayback();
        return Promise.resolve(false);
      }
      this.setPhase("stopping");
      return audio.finish(options.atLimit === true).finally(() => {
        this.audio = undefined;
        this.setPhase("idle");
        this.releasePlayback();
      });
    }
    const wasActive = this.active;
    const session = this.session;
    if (!session) {
      this.setPhase("idle");
      this.releasePlayback();
      return Promise.resolve(false);
    }
    this.setPhase("stopping");
    this.session = null;
    this.setPhase("idle");
    if (!options.commit) {
      this.releasePlayback();
      void session.cancel(options.preserveRecovery).catch(() => undefined);
      return Promise.resolve(false);
    }
    const committed = this.commits!.add(session, async (lateTranscript) => {
      if (
        !lateTranscript ||
        !wasActive ||
        this.disposed ||
        !this.options.enabled ||
        this.options.realtimeTalkActive ||
        !session.canDeliver
      ) {
        return false;
      }
      if (session.recoveryRecordingId) {
        const saved = await this.options.onCommit(
          lateTranscript,
          true,
          this.active ? true : undefined,
          { id: session.recoveryRecordingId, canSave: () => session.canDeliver },
        );
        if (saved === false) {
          if (this.recovery) {
            void this.refreshRecovery(this.recovery);
          }
          return "deferred";
        }
      } else {
        await (this.active
          ? this.options.onCommit(lateTranscript, true, true)
          : this.options.onCommit(lateTranscript, true));
      }
      return true;
    }).then((result) => {
      this.releasePlayback();
      this.pendingCommitsChanged();
      this.recovery?.controller?.resume();
      return result;
    });
    this.pendingCommitsChanged();
    return committed;
  }

  private releasePlayback(): void {
    if (this.phase === "idle" && !this.transcribing) {
      this.playback.stop();
    }
  }

  private pendingCommitsChanged(): void {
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
    this.syncCancellationListeners();
    this.dispatchEvent(new Event("change"));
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
