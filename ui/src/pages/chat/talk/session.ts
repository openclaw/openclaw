import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type {
  TalkCatalogResult,
  TalkClientCreateParams,
  TalkConfigResult,
} from "@openclaw/gateway-protocol";
import type { RealtimeVoiceCloseOptions } from "../../../../../src/talk/provider-types.js";
import { normalizeTalkTransport } from "../../../../../src/talk/talk-session-controller.js";
import { VOICE_TRANSCRIPT_QUEUE_POLICY } from "../../../../../src/talk/voice-transcript.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { retryControlUiImport } from "../../../app/stale-chunk-reload.ts";
import { t } from "../../../i18n/index.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import type { GatewaySpeechPlayback } from "../../../lib/speech-playback.ts";
import type { ChatAbortRequestResult } from "../chat-abort-request.ts";
import { RealtimeTalkInputOwner } from "./capture.ts";
import type { TalkChimes, TalkChimePreferences } from "./chimes.ts";
import type {
  RealtimeTalkCallbacks,
  RealtimeTalkSessionResult,
  RealtimeTalkStatus,
  RealtimeTalkTransport,
} from "./shared.ts";
import type { SplitTalkOptions } from "./split.ts";
import {
  type ClientVoiceSessionOwner,
  ClientVoiceTranscriptQueue,
  type DetachedVoiceSession,
  reserveClientVoiceSessionOwner,
  retryVoiceTranscriptPersistence,
} from "./transcript-owner.ts";

export type { RealtimeTalkStatus };

type RealtimeTalkLaunchOptions = Pick<
  TalkClientCreateParams,
  "voice" | "voiceChangeId" | "transport"
>;

type RealtimeTalkLocalOptions = {
  inputDeviceId?: string;
  videoDeviceId?: string;
  split?: SplitTalkOptions;
  playback?: GatewaySpeechPlayback;
  talkChimes?: TalkChimePreferences;
};

const activeRealtimeTalkSessions = new Set<RealtimeTalkSession>();

export async function switchActiveRealtimeTalkCameras(
  videoDeviceId: string | undefined,
): Promise<void> {
  let failed = false;
  let firstError: unknown;
  await Promise.all(
    [...activeRealtimeTalkSessions].map(async (session) => {
      try {
        await session.switchCameraIfEnabled(videoDeviceId);
      } catch (error) {
        failed = true;
        firstError ??= error;
      }
    }),
  );
  if (failed) {
    throw firstError;
  }
}

const MAX_CONSULT_RUN_IDS = 64;

export class RealtimeTalkSession {
  private transport: RealtimeTalkTransport | null = null;
  private selectedTransport: RealtimeTalkSessionResult["transport"] | undefined;
  private pendingStartup: Pick<RealtimeTalkTransport, "stop" | "drainsTranscriptsOnStop"> | null =
    null;
  private closed = false;
  private closeCompletion: Promise<void> = Promise.resolve();
  private lifecycleGeneration = 0;
  private videoOperation = 0;
  private voiceSessionId: string | undefined;
  private transportGeneration = 0;
  private transcriptItems: ClientVoiceTranscriptQueue | undefined;
  private readonly drainingTranscripts = new Set<ClientVoiceTranscriptQueue>();
  private transcriptQueue = VOICE_TRANSCRIPT_QUEUE_POLICY.createQueue();
  private clientVoiceSessionOwner: ClientVoiceSessionOwner | undefined;
  private canPlayWake: (() => boolean) | undefined;
  private applyMicrophoneMuted: ((muted: boolean) => void) | undefined;
  private microphoneMuted = false;
  private chimes: TalkChimes | undefined;
  private readonly callbacks: RealtimeTalkCallbacks;
  private readonly consultRunIds = new Set<string>();

  constructor(
    private readonly client: GatewayBrowserClient,
    private readonly sessionKey: string,
    callbacks: RealtimeTalkCallbacks = {},
    private readonly options: RealtimeTalkLaunchOptions = {},
    private readonly localOptions: RealtimeTalkLocalOptions = {},
  ) {
    this.callbacks = {
      ...callbacks,
      onConsultRun: (run) => {
        this.consultRunIds.add(run.runId);
        for (const oldest of this.consultRunIds) {
          if (this.consultRunIds.size <= MAX_CONSULT_RUN_IDS) {
            break;
          }
          this.consultRunIds.delete(oldest);
        }
        callbacks.onConsultRun?.(run);
      },
      onStatus: (status, detail) => {
        if (status === "idle" || status === "error") {
          this.localOptions.playback?.stop();
        }
        if (!this.closed) {
          this.chimes?.status(status, this.canPlayWake?.() === true);
        }
        callbacks.onStatus?.(status, detail);
      },
    };
  }

  async start(): Promise<void> {
    const owner = reserveClientVoiceSessionOwner(this.client, this.sessionKey);
    let ownerTransferred = false;
    let input: RealtimeTalkInputOwner | undefined;
    try {
      void this.retireTransport();
      const lifecycleGeneration = this.lifecycleGeneration;
      this.chimes?.end(false);
      this.chimes = undefined;
      this.canPlayWake = undefined;
      this.applyMicrophoneMuted = undefined;
      this.closed = false;
      this.callbacks.onStatus?.("connecting", t("chat.voice.preparing"));
      if (this.localOptions.talkChimes) {
        const { TalkChimes: Chimes } = await retryControlUiImport(
          () => import("./chimes.ts"),
        ).catch(() => ({
          TalkChimes: undefined,
        }));
        if (this.closed || lifecycleGeneration !== this.lifecycleGeneration) {
          return;
        }
        if (Chimes) {
          this.chimes = new Chimes(
            this.localOptions.talkChimes,
            Boolean(this.options.voiceChangeId),
          );
        }
      }
      if (this.localOptions.split) {
        const { SplitTalkTransport } = await retryControlUiImport(() => import("./split.ts"));
        if (this.closed || lifecycleGeneration !== this.lifecycleGeneration) {
          return;
        }
        const transport = new SplitTalkTransport(
          this.client,
          this.sessionKey,
          this.callbacks,
          this.localOptions.split,
          this.localOptions.inputDeviceId,
          (echoCancellation) => this.chimes?.resumedSplitCapture(echoCancellation),
        );
        this.canPlayWake = () => transport.hasEchoCancellation();
        this.attachMicrophone((muted) => transport.setMicrophoneMuted(muted));
        this.pendingStartup = transport;
        try {
          const result = await transport.start();
          if (
            result === "cancelled" ||
            this.closed ||
            lifecycleGeneration !== this.lifecycleGeneration
          ) {
            transport.stop({ disposition: "detach" });
            return;
          }
          this.transport = transport;
        } catch (error) {
          transport.stop({ disposition: "detach" });
          throw error;
        } finally {
          if (this.pendingStartup === transport) {
            this.pendingStartup = null;
          }
        }
        return;
      }
      const [{ createRealtimeTalkTransport }, providerVideoCapable] = await Promise.all([
        retryControlUiImport(() => import("./transport.runtime.ts")),
        this.resolveVideoCapability(),
      ]);
      if (this.closed || lifecycleGeneration !== this.lifecycleGeneration) {
        return;
      }
      input = new RealtimeTalkInputOwner(
        () => undefined,
        (detail) => this.callbacks.onStatus?.("connecting", detail),
      );
      this.canPlayWake = () => input?.hasEchoCancellation() === true;
      this.attachMicrophone((muted) => input?.setMuted(muted));
      this.pendingStartup = input;
      try {
        await input.open(this.localOptions.inputDeviceId);
      } catch (error) {
        if (this.closed || lifecycleGeneration !== this.lifecycleGeneration) {
          return;
        }
        throw error;
      }
      if (this.closed || lifecycleGeneration !== this.lifecycleGeneration) {
        return;
      }
      input.requireStream();
      const capabilities: Array<"camera-frame" | "voice-transcript" | "voice-selection"> = [
        "voice-transcript",
        "voice-selection",
      ];
      if (providerVideoCapable) {
        capabilities.push("camera-frame");
      }
      const session = await this.createSession(
        { ...this.options, capabilities },
        lifecycleGeneration,
      );
      const { transport } = session;
      if (transport === "managed-room") {
        throw new Error("Managed-room realtime Talk sessions are not available in this UI yet");
      }
      const voiceSessionId =
        session.voiceSessionId ??
        (session.transport === "gateway-relay" ? session.relaySessionId : undefined);
      if (!voiceSessionId) {
        throw new Error("Realtime Talk session did not return a voice session id");
      }
      if (this.closed || lifecycleGeneration !== this.lifecycleGeneration) {
        this.closeUnadoptedVoiceSession(voiceSessionId, transport, owner);
        ownerTransferred = true;
        return;
      }
      if (transport !== "gateway-relay") {
        this.voiceSessionId = voiceSessionId;
        this.transportGeneration = lifecycleGeneration;
        this.clientVoiceSessionOwner = owner;
        ownerTransferred = true;
      }
      const callbacks =
        transport === "gateway-relay"
          ? this.callbacks
          : this.clientOwnedTranscriptCallbacks(voiceSessionId, lifecycleGeneration, owner.signal);
      const transcriptQueue = this.transcriptQueue;
      let nextTransport: RealtimeTalkTransport | null = null;
      const retireCandidate = () => {
        void nextTransport?.stop({ emitClosed: false });
        if (transport === "gateway-relay") {
          if (nextTransport) {
            owner.release();
          } else {
            this.closeUnadoptedVoiceSession(voiceSessionId, transport, owner);
          }
        } else if (this.clientVoiceSessionOwner === owner) {
          const detached = this.detachVoiceSession();
          if (detached) {
            void this.closeLogicalVoiceSession(detached);
          }
        }
      };
      let startResult: Awaited<ReturnType<RealtimeTalkTransport["start"]>>;
      try {
        input.requireStream();
        nextTransport = createRealtimeTalkTransport(session, {
          client: this.client,
          sessionKey: this.sessionKey,
          voiceSessionId,
          flushTranscriptWrites: async () => await transcriptQueue.flush(),
          callbacks,
          input,
          videoDeviceId: this.localOptions.videoDeviceId,
        });
        this.pendingStartup = nextTransport;
        this.callbacks.onVideoCapability?.(
          providerVideoCapable && typeof nextTransport.setVideoEnabled === "function",
        );
        startResult =
          this.pendingStartup === nextTransport ? await nextTransport.start() : "cancelled";
      } catch (error) {
        if (this.pendingStartup === nextTransport) {
          this.pendingStartup = null;
        }
        retireCandidate();
        ownerTransferred = true;
        throw error;
      }
      if (this.pendingStartup === nextTransport) {
        this.pendingStartup = null;
      }
      if (
        startResult === "cancelled" ||
        this.closed ||
        lifecycleGeneration !== this.lifecycleGeneration
      ) {
        retireCandidate();
        ownerTransferred = true;
        return;
      }
      this.transport = nextTransport;
      this.selectedTransport = transport;
      if (transport === "gateway-relay") {
        this.voiceSessionId = voiceSessionId;
        this.transportGeneration = lifecycleGeneration;
        owner.release();
      }
      ownerTransferred = true;
      try {
        nextTransport.activate?.();
      } catch (error) {
        if (this.transport === nextTransport) {
          void this.retireTransport();
        }
        throw error;
      }
    } finally {
      if (input && this.pendingStartup === input) {
        this.pendingStartup = null;
        input.stop();
      }
      if (!ownerTransferred) {
        owner.release();
      }
    }
  }

  private async resolveVideoCapability(): Promise<boolean> {
    if (!this.callbacks.onVideoCapability) {
      return false;
    }
    try {
      const catalog = await this.client.request<TalkCatalogResult>(
        "talk.catalog",
        { sessionKey: this.sessionKey },
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      );
      const selectedProvider = catalog.realtime.activeProvider;
      if (!selectedProvider) {
        return false;
      }
      return (
        catalog.realtime.providers.find(
          (provider) =>
            provider.id === selectedProvider || provider.aliases?.includes(selectedProvider),
        )?.supportsVideoFrames === true
      );
    } catch {
      return false;
    }
  }

  private async createSession(
    options: RealtimeTalkLaunchOptions & {
      capabilities?: Array<"camera-frame" | "voice-transcript" | "voice-selection">;
    },
    lifecycleGeneration: number,
  ): Promise<RealtimeTalkSessionResult> {
    if (options.voiceChangeId && options.transport === "gateway-relay") {
      return this.createRelaySession(options);
    }
    try {
      return await this.client.request<RealtimeTalkSessionResult>(
        "talk.client.create",
        {
          sessionKey: this.sessionKey,
          ...options,
        },
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      );
    } catch (error) {
      if (
        options.voiceChangeId ||
        this.closed ||
        this.lifecycleGeneration !== lifecycleGeneration
      ) {
        throw error;
      }
      let result: TalkConfigResult;
      try {
        result = await this.client.request<TalkConfigResult>(
          "talk.config",
          {},
          { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
        );
      } catch {
        throw error;
      }
      const configuredTransport = result.config?.talk?.realtime?.transport;
      if (
        !result.config ||
        this.closed ||
        this.lifecycleGeneration !== lifecycleGeneration ||
        (configuredTransport !== undefined &&
          normalizeTalkTransport(configuredTransport) !== "gateway-relay")
      ) {
        throw error;
      }
      try {
        return await this.createRelaySession(options);
      } catch {
        throw error;
      }
    }
  }

  private createRelaySession(options: RealtimeTalkLaunchOptions) {
    return this.client.request<RealtimeTalkSessionResult>(
      "talk.session.create",
      {
        sessionKey: this.sessionKey,
        ...options,
        mode: "realtime",
        transport: "gateway-relay",
        brain: "agent-consult",
        capabilities: ["voice-selection"],
      },
      { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
    );
  }

  stop(options: RealtimeVoiceCloseOptions = {}, playBye = false): Promise<void> {
    try {
      return this.retireTransport(options);
    } finally {
      this.applyMicrophoneMuted = undefined;
      this.microphoneMuted = false;
      this.chimes?.end(playBye);
      this.callbacks.onStatus?.("idle");
    }
  }

  setMicrophoneMuted(muted: boolean): void {
    this.microphoneMuted = muted;
    this.applyMicrophoneMuted?.(muted);
    if (muted) {
      this.chimes?.muted();
    }
  }

  private attachMicrophone(applyMuted: (muted: boolean) => void): void {
    this.applyMicrophoneMuted = applyMuted;
    if (this.microphoneMuted) {
      applyMuted(true);
    }
  }

  beginStop(
    sessionKey: string,
    runId: string | null,
  ): ((stoppedRunId: string | null, result: ChatAbortRequestResult) => void) | undefined {
    if (sessionKey !== this.sessionKey) {
      return undefined;
    }
    const unmarkConsults = this.closed ? undefined : this.transport?.markConsultsStopped?.(runId);
    return (stoppedRunId, result) => {
      if (!result.ok || !result.stopped) {
        unmarkConsults?.();
      }
      if (
        result.ok &&
        !this.closed &&
        (stoppedRunId === null || (!result.refreshHistory && this.consultRunIds.has(stoppedRunId)))
      ) {
        this.transport?.stopAnswer?.();
      }
    };
  }

  getVoiceSessionId(): string | undefined {
    return this.closed ? undefined : this.voiceSessionId;
  }

  getTransport(): RealtimeTalkSessionResult["transport"] | undefined {
    return this.closed ? undefined : this.selectedTransport;
  }

  private retireTransport(
    options: RealtimeVoiceCloseOptions = { disposition: "detach" },
  ): Promise<void> {
    this.lifecycleGeneration += 1;
    this.closed = true;
    this.videoOperation += 1;
    this.rememberVideoEnabled(false);
    const detached = this.detachVoiceSession();
    // A peer may already have received speech before it acknowledges startup and is promoted.
    const transport = this.transport ?? this.pendingStartup;
    const stopOptions = this.transport ? options : { ...options, emitClosed: false };
    const drain = transport?.drainsTranscriptsOnStop && detached?.items;
    if (drain) {
      this.drainingTranscripts.add(drain);
    }
    const completions: Promise<void>[] = [];
    this.transport = null;
    this.selectedTransport = undefined;
    this.pendingStartup = null;
    try {
      const stopped = Promise.resolve(transport?.stop(stopOptions));
      // Keep only this retiring writer open until its last provider event, including failed stops.
      completions.push(
        detached && drain ? this.closeDrainingVoiceSession(stopped, detached) : stopped,
      );
    } finally {
      if (detached && !drain) {
        completions.push(this.closeLogicalVoiceSession(detached));
      }
    }
    if (detached || transport) {
      this.closeCompletion = Promise.all(completions).then(() => undefined);
      void this.closeCompletion.catch(() => undefined);
    }
    return this.closeCompletion;
  }

  private async closeDrainingVoiceSession(
    stopped: Promise<void>,
    detached: DetachedVoiceSession,
  ): Promise<void> {
    try {
      await stopped;
    } finally {
      await this.closeLogicalVoiceSession(detached);
    }
  }

  private closeUnadoptedVoiceSession(
    voiceSessionId: string,
    transport: string,
    owner: ClientVoiceSessionOwner,
  ): void {
    if (transport === "gateway-relay") {
      void this.client
        .request(
          "talk.session.close",
          { sessionId: voiceSessionId },
          { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
        )
        .catch(() => undefined)
        .finally(owner.release);
      return;
    }
    const transcriptQueue = VOICE_TRANSCRIPT_QUEUE_POLICY.createQueue();
    transcriptQueue.seal();
    void this.closeLogicalVoiceSession({
      voiceSessionId,
      transcriptQueue,
      owner,
    });
  }

  private clientOwnedTranscriptCallbacks(
    owningVoiceSessionId: string,
    owningGeneration: number,
    transcriptSignal: AbortSignal,
  ): RealtimeTalkCallbacks {
    const transcripts = new ClientVoiceTranscriptQueue(
      this.transcriptQueue,
      async (entryId, role, text) => {
        await retryVoiceTranscriptPersistence(
          transcriptSignal,
          () =>
            this.client.request(
              "talk.client.transcript",
              {
                sessionKey: this.sessionKey,
                voiceSessionId: owningVoiceSessionId,
                entryId,
                role,
                text,
                timestamp: Date.now(),
              },
              {
                signal: transcriptSignal,
                timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
              },
            ),
          "voice transcript save failed",
        );
      },
      (error) => {
        if (transcriptSignal.aborted) {
          return;
        }
        const detail = `Voice transcript could not be saved: ${formatUiError(error)}`;
        console.warn(detail, error);
        if (this.transportGeneration === owningGeneration) {
          this.callbacks.onStatus?.("error", detail);
        }
      },
    );
    this.transcriptItems = transcripts;
    const isCurrent = () =>
      this.transportGeneration === owningGeneration && this.voiceSessionId === owningVoiceSessionId;
    const applyTranscript = <T>(operation: () => T, allowDraining = false): T | undefined => {
      if (!isCurrent() && !(allowDraining && this.drainingTranscripts.has(transcripts))) {
        return undefined;
      }
      try {
        return operation();
      } catch (error) {
        this.failTranscriptPersistence(owningGeneration, formatUiError(error));
        return undefined;
      }
    };
    return {
      ...this.callbacks,
      onTalkEvent: (event) => {
        if (!isCurrent()) {
          return;
        }
        try {
          if (event.type === "session.closed") {
            void this.retireTransport();
          }
        } finally {
          this.callbacks.onTalkEvent?.(event);
        }
      },
      onTranscriptItem: (item) => {
        const orders = applyTranscript(() => transcripts.observe(item), true);
        if (orders?.length && isCurrent()) {
          this.callbacks.onTranscriptOrder?.(orders);
        }
      },
      onTranscript: (entry) => {
        const published = applyTranscript(() => transcripts.publish(entry), entry.final);
        if (
          published &&
          (isCurrent() || (this.closed && this.transportGeneration === owningGeneration))
        ) {
          this.callbacks.onTranscript?.(published);
        }
      },
    };
  }

  private failTranscriptPersistence(owningGeneration: number, detail: string): void {
    if (this.transportGeneration !== owningGeneration || !this.voiceSessionId) {
      return;
    }
    void this.retireTransport();
    this.transportGeneration += 1;
    console.warn(detail);
    this.callbacks.onStatus?.("error", detail);
  }

  private detachVoiceSession(): DetachedVoiceSession | undefined {
    const voiceSessionId = this.voiceSessionId;
    if (!voiceSessionId) {
      return undefined;
    }
    const detached: DetachedVoiceSession | undefined = this.clientVoiceSessionOwner
      ? {
          voiceSessionId,
          generation: this.transportGeneration,
          transcriptQueue: this.transcriptQueue,
          items: this.transcriptItems,
          owner: this.clientVoiceSessionOwner,
        }
      : undefined;
    this.transcriptItems = undefined;
    this.voiceSessionId = undefined;
    this.transcriptQueue = VOICE_TRANSCRIPT_QUEUE_POLICY.createQueue();
    this.clientVoiceSessionOwner = undefined;
    return detached;
  }

  private closeLogicalVoiceSession(detached: DetachedVoiceSession): Promise<void> {
    if (detached.items) {
      this.drainingTranscripts.delete(detached.items);
    }
    const missingItems = detached.items?.close() ?? [];
    detached.transcriptQueue.seal();
    if (missingItems.length > 0) {
      const message = `Voice call closed with ${missingItems.length} unfinished transcript item(s); finalized speech was preserved.`;
      console.warn(message);
    }
    const owner = detached.owner;
    owner.beginDrain();
    const closing = detached.transcriptQueue
      .flush()
      .then(() =>
        retryVoiceTranscriptPersistence(
          owner.closeSignal,
          () =>
            this.client.request(
              "talk.client.close",
              {
                sessionKey: this.sessionKey,
                voiceSessionId: detached.voiceSessionId,
              },
              {
                signal: owner.closeSignal,
                timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
              },
            ),
          "Realtime Talk voice session close failed",
        ),
      )
      .finally(owner.release);
    void closing.catch((error: unknown) => {
      if (owner.closeSignal.aborted) {
        return;
      }
      console.warn("Realtime Talk voice session close failed", error);
      if (this.transportGeneration === detached.generation) {
        this.callbacks.onStatus?.("error", "Realtime Talk voice session close failed");
      }
    });
    const completion = closing.then(() => detached.transcriptQueue.flush({ requireSuccess: true }));
    void completion.catch(() => undefined);
    return completion;
  }

  async setVideoEnabled(enabled: boolean): Promise<void> {
    const transport = this.transport;
    if (this.closed || !transport?.setVideoEnabled) {
      throw new Error("Camera is unavailable for this realtime session");
    }
    const operation = ++this.videoOperation;
    const previousEnabled = activeRealtimeTalkSessions.has(this);
    this.rememberVideoEnabled(enabled);
    try {
      await transport.setVideoEnabled(enabled);
    } catch (error) {
      if (operation === this.videoOperation && !this.closed && this.transport === transport) {
        this.rememberVideoEnabled(previousEnabled);
      }
      throw error;
    }
    if (operation === this.videoOperation && (this.closed || this.transport !== transport)) {
      this.rememberVideoEnabled(false);
    }
  }

  private rememberVideoEnabled(enabled: boolean): void {
    if (enabled) {
      activeRealtimeTalkSessions.add(this);
    } else {
      activeRealtimeTalkSessions.delete(this);
    }
  }

  async switchCamera(videoDeviceId: string | undefined): Promise<void> {
    const normalizedDeviceId = videoDeviceId?.trim() || undefined;
    this.localOptions.videoDeviceId = normalizedDeviceId;
    if (this.closed || !this.transport?.switchCamera) {
      throw new Error("Camera switching is unavailable for this realtime session");
    }
    await this.transport.switchCamera(normalizedDeviceId);
  }

  async switchCameraIfEnabled(videoDeviceId: string | undefined): Promise<void> {
    if (!activeRealtimeTalkSessions.has(this)) {
      return;
    }
    try {
      await this.switchCamera(videoDeviceId);
    } catch (error) {
      this.callbacks.onVideoError?.(error);
      throw error;
    }
  }
}
