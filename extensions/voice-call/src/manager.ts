import fs from "node:fs";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { VoiceCallConfig, VoiceCallCoreSessionConfig } from "./config.js";
import type { CallEndResult, CallManagerContext, StreamSessionIssuer } from "./manager/context.js";
import {
  isCallAdmitted,
  processEvent as processManagerEvent,
  type ProcessEventResult,
  resolveRetainedInboundRefusal,
} from "./manager/events.js";
import { getCallByProviderCallId as getCallByProviderCallIdFromMaps } from "./manager/lookup.js";
import {
  continueCall as continueCallWithContext,
  endCall as endCallWithContext,
  hasConversationStreamConnect,
  initiateCall as initiateCallWithContext,
  sendDtmf as sendDtmfWithContext,
  speak as speakWithContext,
  speakInitialMessage as speakInitialMessageWithContext,
  type SpeakOptions,
} from "./manager/outbound.js";
import { appendCallReplayKey, rememberManagerReplayKey } from "./manager/replay-keys.js";
import { copyCallRecord } from "./manager/state.js";
import {
  canOpenCallRecordStore,
  findCallByProviderCallIdInStore,
  findCallInStore,
  getCallHistoryFromStore,
  loadActiveCallsFromStore,
  persistInboundRefusal,
  persistCallRecord,
} from "./manager/store.js";
import { resolveVoiceCallSecondsTimerDelayMs } from "./manager/timer-delays.js";
import { resolveCallMaxDurationSeconds, startMaxDurationTimer } from "./manager/timers.js";
import type { VoiceCallProvider } from "./providers/base.js";
import { resolveCallAgentId } from "./resolve-call-agent-id.js";
import type { VoiceCallStateRuntime } from "./runtime-state.js";
import { resolveDefaultVoiceCallStoreDir } from "./store-path.js";
import {
  TerminalStates,
  type CallId,
  type CallRecord,
  type EndReason,
  type NormalizedEvent,
  type OutboundCallOptions,
} from "./types.js";
import { resolveUserPath } from "./utils.js";

function markRestoredCallSkipped(
  call: CallRecord,
  endReason: "completed" | "timeout" | "hangup-bot",
): void {
  call.endedAt = Date.now();
  call.endReason = endReason;
  call.state = endReason;
}

export class CallManager {
  private activeCalls = new Map<CallId, CallRecord>();
  private providerCallIdMap = new Map<string, CallId>();
  private processedEventIds = new Set<string>();
  private rejectedProviderCallIds = new Set<string>();
  private provider: VoiceCallProvider | null = null;
  private storePath: string;
  private webhookUrl: string | null = null;
  private activeTurnCalls = new Set<CallId>();
  private endCallOperations = new Map<CallId, Promise<CallEndResult>>();
  private transcriptWaiters: CallManagerContext["transcriptWaiters"] = new Map();
  private maxDurationTimers = new Map<CallId, NodeJS.Timeout>();
  private initialMessageInFlight = new Set<CallId>();
  private autoResponseOwners = new Map<
    CallRecord,
    { playback: symbol; paused?: ReturnType<typeof createDeferred<void>> }
  >();
  private readonly mutationQueue = new KeyedAsyncQueue();
  private readonly pendingCallAdmissions = new Set<CallId>();
  private readonly registrationOwnedInboundAdmissions = new Set<string>();
  private readonly pendingRefusalSettlements = new Map<string, Promise<void>>();
  private readonly pendingCapacityRefusalSettlements = new Map<string, Promise<void>>();
  private inboundStreamContinuationProbe?: (providerCallId: string) => boolean;
  private readonly pendingWork = new Set<Promise<unknown>>();
  private readonly notifyHangupTimers = new Map<CallId, NodeJS.Timeout>();
  private initialization: Promise<void> | null = null;
  private closing = false;
  private stopPromise: Promise<void> | null = null;

  private trackCallWork = (work: Promise<unknown>): void => {
    this.pendingWork.add(work);
    const settled = () => this.pendingWork.delete(work);
    void work.then(settled, settled);
  };

  private runOperation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new Error("Voice Call manager is stopping"));
    }
    const pending = this.initialization
      ? this.initialization.then(() => {
          if (this.closing) {
            throw new Error("Voice Call manager is stopping");
          }
          return operation();
        })
      : operation();
    this.trackCallWork(pending);
    return pending;
  }

  stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.closing = true;
    for (const call of this.autoResponseOwners.keys()) {
      this.invalidateAutoResponse(call);
    }
    const clearTimers = () => {
      for (const timers of [this.maxDurationTimers, this.notifyHangupTimers]) {
        for (const timer of timers.values()) {
          clearTimeout(timer);
        }
        timers.clear();
      }
    };
    clearTimers();
    for (const waiter of this.transcriptWaiters.values()) {
      clearTimeout(waiter.timeout);
      waiter.reject(new Error("Voice Call runtime stopped"));
    }
    this.transcriptWaiters.clear();
    this.stopPromise = (async () => {
      const failures: unknown[] = [];
      while (this.pendingWork.size > 0) {
        const results = await Promise.allSettled(this.pendingWork);
        for (const result of results) {
          if (result.status === "rejected") {
            failures.push(result.reason);
          }
        }
      }
      clearTimers();
      if (failures.length > 0) {
        throw new AggregateError(failures, "Voice Call work failed during shutdown");
      }
    })();
    return this.stopPromise;
  }

  updateCallMetadata(
    call: CallRecord,
    update: (metadata: CallRecord["metadata"]) => CallRecord["metadata"],
    options?: { persist?: boolean; assertCurrent?: () => void },
  ): Promise<void> {
    return this.runOperation(() =>
      this.mutationQueue.enqueue("state", async () => {
        if (this.activeCalls.get(call.callId) !== call || TerminalStates.has(call.state)) {
          if (options?.persist) {
            throw new Error("Call has ended");
          }
          return;
        }
        const next = copyCallRecord(call);
        next.metadata = update(next.metadata);
        if (options?.persist) {
          await persistCallRecord(
            this.storePath,
            next,
            this.stateRuntime,
            options.assertCurrent ? { assertCurrent: options.assertCurrent } : undefined,
          );
        }
        Object.assign(call, next);
      }),
    );
  }

  onCallUpdated: CallManagerContext["onCallUpdated"];
  beforeCallEnd: CallManagerContext["beforeCallEnd"];
  playRealtimeVoicemail: CallManagerContext["playRealtimeVoicemail"];
  getRealtimeConversationUnavailableReason: CallManagerContext["getRealtimeConversationUnavailableReason"];
  beforeCarrierPlayback: CallManagerContext["beforeCarrierPlayback"];

  private publishCallUpdate = (call: CallRecord): void => {
    if (TerminalStates.has(call.state)) {
      this.invalidateAutoResponse(call);
    }
    const work = this.onCallUpdated?.(call);
    if (work) {
      this.trackCallWork(work);
    }
  };

  persistDeliveryStatus(snapshot: CallRecord): Promise<void> {
    const work = this.mutationQueue.enqueue("state", async () => {
      const current =
        this.activeCalls.get(snapshot.callId) ??
        (await findCallInStore(this.storePath, snapshot.callId, this.stateRuntime));
      if (!current) {
        throw new Error("Call delivery record is unavailable");
      }
      const next = copyCallRecord(current);
      next.metadata = { ...next.metadata };
      for (const key of ["callReport", "liveTranscriptDelivery"]) {
        if (snapshot.metadata?.[key] !== undefined) {
          next.metadata[key] = snapshot.metadata[key];
        }
      }
      await persistCallRecord(this.storePath, next, this.stateRuntime);
      if (this.activeCalls.get(snapshot.callId) === current) {
        Object.assign(current, next);
      }
    });
    this.trackCallWork(work);
    return work;
  }

  streamSessionIssuer: StreamSessionIssuer | undefined;
  releaseStreamSession: ((token: string) => void) | undefined;
  releaseStreamSessionsForCall: ((callId: string, providerCallId?: string) => void) | undefined;

  constructor(
    private readonly config: VoiceCallConfig,
    storePath?: string,
    private readonly coreSession?: VoiceCallCoreSessionConfig,
    private readonly stateRuntime?: VoiceCallStateRuntime["state"],
    private readonly whenPublished?: () => Promise<void>,
  ) {
    const rawOverride = storePath?.trim() || config.store?.trim();
    this.storePath = rawOverride ? resolveUserPath(rawOverride) : resolveDefaultVoiceCallStoreDir();
  }

  initialize(provider: VoiceCallProvider, webhookUrl: string): Promise<void> {
    if (this.closing) {
      return Promise.reject(new Error("Voice Call manager is stopping"));
    }
    const pending = this.initializeFromStore(provider, webhookUrl);
    this.initialization = pending;
    this.trackCallWork(pending);
    void pending.then(
      () => {
        if (this.initialization === pending) {
          this.initialization = null;
        }
      },
      () => {},
    );
    return pending;
  }

  private async initializeFromStore(
    provider: VoiceCallProvider,
    webhookUrl: string,
  ): Promise<void> {
    this.provider = provider;
    this.webhookUrl = webhookUrl;

    fs.mkdirSync(this.storePath, { recursive: true });

    if (this.whenPublished && !canOpenCallRecordStore(this.storePath, this.stateRuntime)) {
      await this.whenPublished();
      if (this.closing) {
        return;
      }
    }
    const persisted = await loadActiveCallsFromStore(this.storePath, this.stateRuntime);
    if (this.closing) {
      return;
    }
    this.processedEventIds = persisted.processedEventIds;
    this.rejectedProviderCallIds = new Set();

    for (const call of persisted.interruptedDeliveries) {
      const metadata = { ...call.metadata };
      for (const key of ["callReport", "liveTranscriptDelivery"] as const) {
        const status = metadata[key];
        if (
          status !== null &&
          typeof status === "object" &&
          "status" in status &&
          status.status === "pending"
        ) {
          metadata[key] = {
            ...status,
            status: "failed",
            error: "interrupted by restart",
            at: Date.now(),
          };
        }
      }
      call.metadata = metadata;
      await persistCallRecord(this.storePath, call, this.stateRuntime);
    }
    if (this.closing) {
      return;
    }

    const verified = await this.verifyRestoredCalls(provider, persisted.activeCalls);
    if (this.closing) {
      return;
    }
    const timers: Array<{ callId: CallId; deadline: number }> = [];
    for (const [callId, call] of verified) {
      const maxDurationAnchor =
        call.answeredAt ??
        (call.state === "speaking" || call.state === "listening" ? call.startedAt : undefined);
      if (maxDurationAnchor !== undefined && !TerminalStates.has(call.state)) {
        const maxDurationMs = resolveVoiceCallSecondsTimerDelayMs(
          resolveCallMaxDurationSeconds(call, this.config.maxDurationSeconds),
        );
        if (call.answeredAt === undefined) {
          call.answeredAt = maxDurationAnchor;
          await persistCallRecord(this.storePath, call, this.stateRuntime);
        }
        if (this.closing) {
          return;
        }
        timers.push({ callId, deadline: maxDurationAnchor + maxDurationMs });
      }
    }
    for (const call of this.autoResponseOwners.keys()) {
      this.invalidateAutoResponse(call);
    }
    this.activeCalls = verified;
    this.providerCallIdMap = new Map();
    for (const [callId, call] of verified) {
      if (call.providerCallId) {
        this.providerCallIdMap.set(call.providerCallId, callId);
      }
    }
    for (const { callId, deadline } of timers) {
      startMaxDurationTimer({
        ctx: this.getContext(),
        callId,
        timeoutMs: Math.max(0, deadline - Date.now()),
        onTimeout: (id) => this.endCall(id, { reason: "timeout" }),
      });
      console.log(`[voice-call] Restarted max-duration timer for restored call ${callId}`);
    }

    if (verified.size > 0) {
      console.log(`[voice-call] Restored ${verified.size} active call(s) from store`);
    }
  }

  private async verifyRestoredCalls(
    provider: VoiceCallProvider,
    candidates: Map<CallId, CallRecord>,
  ): Promise<Map<CallId, CallRecord>> {
    if (candidates.size === 0) {
      return new Map();
    }
    const now = Date.now();
    const verified = new Map<CallId, CallRecord>();
    const verifyTasks: Promise<void>[] = [];
    let skippedNoProviderCallId = 0;
    let skippedOlderThanMaxDuration = 0;
    let skippedNotAdmitted = 0;
    const skippedTerminalStatuses = new Map<string, number>();
    let keptVerifiedActive = 0;
    let keptUnknownProviderStatus = 0;
    let keptVerificationFailures = 0;

    let admissionFailure: { error: unknown } | undefined;
    try {
      for (const [callId, call] of candidates) {
        if (this.closing) {
          break;
        }
        try {
          resolveCallAgentId(call);
        } catch (error) {
          console.warn(
            `[voice-call] Skipped restored call ${callId}: ${formatErrorMessage(error)}`,
          );
          continue;
        }
        if (!call.providerCallId) {
          skippedNoProviderCallId += 1;
          continue;
        }

        const maxAgeMs = resolveVoiceCallSecondsTimerDelayMs(
          resolveCallMaxDurationSeconds(call, this.config.maxDurationSeconds),
        );
        const expired = now - (call.answeredAt ?? call.startedAt) > maxAgeMs;
        if (
          expired ||
          !isCallAdmitted(this.config, {
            direction: call.direction,
            from: call.from,
            isCallback: typeof call.metadata?.callbackOfCallId === "string",
          })
        ) {
          const reason = expired ? "timeout" : "hangup-bot";
          if (expired) {
            skippedOlderThanMaxDuration += 1;
          } else {
            skippedNotAdmitted += 1;
          }
          markRestoredCallSkipped(call, reason);
          await persistCallRecord(this.storePath, call, this.stateRuntime);
          if (!this.closing) {
            this.publishCallUpdate(call);
          }
          if (this.closing) {
            break;
          }
          await provider
            .hangupCall({
              callId,
              providerCallId: call.providerCallId,
              reason,
            })
            .catch((err: unknown) => {
              console.warn(
                `[voice-call] Failed to hang up skipped restored call ${callId}:`,
                err instanceof Error ? err.message : String(err),
              );
            });
          continue;
        }

        const task = provider.getCallStatus({ providerCallId: call.providerCallId }).then(
          async (result) => {
            if (result.isTerminal) {
              const status = normalizeOptionalString(result.status) ?? "terminal";
              skippedTerminalStatuses.set(status, (skippedTerminalStatuses.get(status) ?? 0) + 1);
              markRestoredCallSkipped(call, "completed");
              await persistCallRecord(this.storePath, call, this.stateRuntime);
              if (!this.closing) {
                this.publishCallUpdate(call);
              }
            } else if (result.isUnknown) {
              keptUnknownProviderStatus += 1;
              verified.set(callId, call);
            } else {
              keptVerifiedActive += 1;
              verified.set(callId, call);
            }
          },
          () => {
            keptVerificationFailures += 1;
            verified.set(callId, call);
          },
        );
        void task.catch(() => {});
        verifyTasks.push(task);
      }
    } catch (error) {
      admissionFailure = { error };
    }
    const outcomes = await Promise.allSettled(verifyTasks);
    if (admissionFailure) {
      throw admissionFailure.error;
    }
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        throw outcome.reason;
      }
    }
    const summaries = [
      ["Skipped", skippedNoProviderCallId, "with no providerCallId"],
      ["Skipped", skippedOlderThanMaxDuration, "older than maxDurationSeconds"],
      ["Skipped", skippedNotAdmitted, "no longer admitted by inbound policy"],
      ...[...skippedTerminalStatuses]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([status, count]) => ["Skipped", count, `with provider status: ${status}`] as const),
      ["Kept", keptVerifiedActive, "confirmed active by provider"],
      ["Kept", keptUnknownProviderStatus, "with unknown provider status (relying on timer)"],
      ["Kept", keptVerificationFailures, "after verification failure (relying on timer)"],
    ] as const;
    for (const [action, count, reason] of summaries) {
      if (count > 0) {
        console.log(`[voice-call] ${action} ${count} restored call(s) ${reason}`);
      }
    }
    return verified;
  }

  async initiateCall(
    to: string,
    sessionKey?: string,
    options?: OutboundCallOptions,
  ): Promise<{ callId: CallId; success: boolean; error?: string }> {
    return this.runOperation(() =>
      initiateCallWithContext(this.getContext(), to, sessionKey, options),
    );
  }

  async speak(
    callId: CallId,
    text: string,
    options?: SpeakOptions,
  ): Promise<{ success: boolean; error?: string }> {
    return this.runOperation(() => speakWithContext(this.getContext(), callId, text, options));
  }

  async sendDtmf(callId: CallId, digits: string): Promise<{ success: boolean; error?: string }> {
    return this.runOperation(() => sendDtmfWithContext(this.getContext(), callId, digits));
  }

  async speakInitialMessage(providerCallId: string): Promise<void> {
    return this.runOperation(() =>
      speakInitialMessageWithContext(this.getContext(), providerCallId),
    );
  }

  async continueCall(
    callId: CallId,
    prompt: string,
  ): Promise<{ success: boolean; transcript?: string; error?: string }> {
    return this.runOperation(() => continueCallWithContext(this.getContext(), callId, prompt));
  }

  endCall(callId: CallId, options?: { reason?: EndReason }): Promise<CallEndResult> {
    return this.runOperation(() => endCallWithContext(this.getContext(), callId, options));
  }

  private getContext(): CallManagerContext {
    return {
      mutationQueue: this.mutationQueue,
      pendingCallAdmissions: this.pendingCallAdmissions,
      claimInboundAdmission: (providerCallId) => {
        this.registrationOwnedInboundAdmissions.add(providerCallId);
      },
      finishInboundAdmission: (providerCallId, persisted) => {
        this.registrationOwnedInboundAdmissions.delete(providerCallId);
        if (persisted) {
          this.pendingCallAdmissions.delete(providerCallId);
          return;
        }
        const hasContinuation = this.inboundStreamContinuationProbe?.(providerCallId) ?? false;
        if (!hasContinuation) {
          this.pendingCallAdmissions.delete(providerCallId);
        }
      },
      registerInboundRefusalSettlement: (providerCallId, settlement) => {
        this.pendingRefusalSettlements.set(providerCallId, settlement);
        const cleanup = () => {
          if (this.pendingRefusalSettlements.get(providerCallId) === settlement) {
            this.pendingRefusalSettlements.delete(providerCallId);
          }
        };
        void settlement.then(cleanup, cleanup);
      },
      getPendingCapacityRefusalSettlement: (providerCallId) =>
        this.pendingCapacityRefusalSettlements.get(providerCallId),
      trackCallWork: this.trackCallWork,
      isStopping: () => this.closing,
      notifyHangupTimers: this.notifyHangupTimers,
      activeCalls: this.activeCalls,
      providerCallIdMap: this.providerCallIdMap,
      processedEventIds: this.processedEventIds,
      rejectedProviderCallIds: this.rejectedProviderCallIds,
      provider: this.provider,
      config: this.config,
      coreSession: this.coreSession,
      storePath: this.storePath,
      stateRuntime: this.stateRuntime,
      webhookUrl: this.webhookUrl,
      activeTurnCalls: this.activeTurnCalls,
      endCallOperations: this.endCallOperations,
      transcriptWaiters: this.transcriptWaiters,
      maxDurationTimers: this.maxDurationTimers,
      initialMessageInFlight: this.initialMessageInFlight,
      onCallUpdated: this.publishCallUpdate,
      beforeCallEnd: this.beforeCallEnd,
      playRealtimeVoicemail: this.playRealtimeVoicemail,
      getRealtimeConversationUnavailableReason: this.getRealtimeConversationUnavailableReason,
      beforeCarrierPlayback: this.beforeCarrierPlayback,
      onCallerSpeech: (call) => this.invalidateAutoResponse(call),
      onCallAnswered: (call) => this.maybeSpeakInitialMessageOnAnswered(call),
      streamSessionIssuer: this.streamSessionIssuer,
      releaseStreamSession: this.releaseStreamSession,
      releaseStreamSessionsForCall: this.releaseStreamSessionsForCall,
    };
  }

  processEvent(event: NormalizedEvent): Promise<ProcessEventResult> {
    return this.runOperation(async () => {
      const result = await processManagerEvent(this.getContext(), event);
      if (result.kind === "ignored" && result.pendingRefusalSettlement) {
        await result.pendingRefusalSettlement;
        const { pendingRefusalSettlement: _pending, ...settled } = result;
        return { ...settled, rejectedCapacity: true };
      }
      return result;
    });
  }

  createAutoResponseGuard(call: CallRecord): {
    isCurrent: () => boolean;
    waitForPlayback: () => Promise<(() => boolean) | undefined>;
    release: () => void;
  } {
    this.invalidateAutoResponse(call);
    const owner: { playback: symbol; paused?: ReturnType<typeof createDeferred<void>> } = {
      playback: Symbol("automatic playback"),
    };
    this.autoResponseOwners.set(call, owner);
    const isCurrent = () =>
      !this.closing &&
      this.activeCalls.get(call.callId) === call &&
      !TerminalStates.has(call.state) &&
      this.autoResponseOwners.get(call) === owner;
    return {
      isCurrent,
      waitForPlayback: async () => {
        while (isCurrent() && owner.paused) {
          await owner.paused.promise;
        }
        if (!isCurrent()) {
          return undefined;
        }
        const playback = owner.playback;
        return () => isCurrent() && !owner.paused && owner.playback === playback;
      },
      release: () => {
        if (this.autoResponseOwners.get(call) === owner) {
          this.invalidateAutoResponse(call);
        }
      },
    };
  }

  pauseAutoResponse(call: CallRecord): void {
    const owner = this.autoResponseOwners.get(call);
    if (owner) {
      owner.playback = Symbol("automatic playback");
      owner.paused ??= createDeferred<void>();
    }
  }

  resumeAutoResponse(call: CallRecord): void {
    const owner = this.autoResponseOwners.get(call);
    if (owner) {
      const paused = owner.paused;
      owner.paused = undefined;
      paused?.resolve();
    }
  }

  invalidateAutoResponse(call: CallRecord): void {
    const owner = this.autoResponseOwners.get(call);
    this.autoResponseOwners.delete(call);
    owner?.paused?.resolve();
  }

  private maybeSpeakInitialMessageOnAnswered(call: CallRecord): void {
    const initialMessage = normalizeOptionalString(call.metadata?.initialMessage) ?? "";

    if (!initialMessage) {
      return;
    }

    const mode = call.metadata?.mode ?? "conversation";
    if (mode === "conversation") {
      if (
        this.config.realtime.enabled ||
        hasConversationStreamConnect(this.provider, this.config)
      ) {
        return;
      }
    } else if (mode !== "notify") {
      return;
    }

    if (!this.provider || !call.providerCallId) {
      return;
    }

    void this.speakInitialMessage(call.providerCallId).catch((err: unknown) => {
      console.warn(
        `[voice-call] Failed to speak initial message for call ${call.callId}: ${formatErrorMessage(err)}`,
      );
    });
  }

  getCall(callId: CallId): CallRecord | undefined {
    return this.activeCalls.get(callId);
  }

  isInitialMessageInFlight(callId: CallId): boolean {
    return this.initialMessageInFlight.has(callId);
  }

  getCallForStream(callId: CallId): Promise<CallRecord | undefined> {
    return this.runOperation(() =>
      this.mutationQueue.enqueue("state", async () =>
        this.closing ? undefined : this.activeCalls.get(callId),
      ),
    );
  }

  getCallByProviderCallId(providerCallId: string): CallRecord | undefined {
    return getCallByProviderCallIdFromMaps({
      activeCalls: this.activeCalls,
      providerCallIdMap: this.providerCallIdMap,
      providerCallId,
    });
  }

  getMaxConcurrentCalls(): number {
    return this.config.maxConcurrentCalls;
  }

  hasCallCapacity(): boolean {
    return this.activeCalls.size + this.pendingCallAdmissions.size < this.config.maxConcurrentCalls;
  }

  async admitInboundCall(
    providerCallId: string,
    details?: { from?: string; to?: string; timestamp?: number; realtimeRefusalKey?: string },
  ): Promise<boolean> {
    if (this.getCallByProviderCallId(providerCallId)) {
      return true;
    }
    if (this.rejectedProviderCallIds.has(providerCallId)) {
      await this.pendingRefusalSettlements.get(providerCallId);
      return false;
    }
    if (this.pendingCallAdmissions.has(providerCallId)) {
      return true;
    }
    const retained = await this.runOperation(() =>
      findCallByProviderCallIdInStore(this.storePath, providerCallId, this.stateRuntime),
    );
    if (this.getCallByProviderCallId(providerCallId)) {
      return true;
    }
    if (this.rejectedProviderCallIds.has(providerCallId)) {
      await this.pendingRefusalSettlements.get(providerCallId);
      return false;
    }
    if (this.pendingCallAdmissions.has(providerCallId)) {
      return true;
    }
    if (retained) {
      const retainedReason = retained.metadata?.rejectionReason;
      if (retainedReason !== "inbound-policy" && retainedReason !== "max-concurrent-calls") {
        return false;
      }
      if (
        resolveRetainedInboundRefusal(this.config, retained, {
          from: details?.from,
          isCallback: false,
        }) !== undefined
      ) {
        return false;
      }
    }
    if (!this.hasCallCapacity()) {
      if (details) {
        await this.recordInboundCapacityRejection({ providerCallId, ...details });
      }
      return false;
    }
    this.pendingCallAdmissions.add(providerCallId);
    return true;
  }

  releaseInboundCallAdmission(providerCallId: string): void {
    if (this.registrationOwnedInboundAdmissions.has(providerCallId)) {
      return;
    }
    this.pendingCallAdmissions.delete(providerCallId);
  }

  setInboundStreamContinuationProbe(probe: (providerCallId: string) => boolean): void {
    this.inboundStreamContinuationProbe = probe;
  }

  async rememberRealtimeRefusal(providerCallId: string, key: string): Promise<void> {
    await this.pendingRefusalSettlements.get(providerCallId);
    await this.runOperation(() =>
      this.mutationQueue.enqueue("state", async () => {
        const saved = await findCallByProviderCallIdInStore(
          this.storePath,
          providerCallId,
          this.stateRuntime,
        );
        if (
          !saved ||
          saved.provider !== "twilio" ||
          saved.direction !== "inbound" ||
          saved.metadata?.rejectionReason !== "max-concurrent-calls" ||
          saved.metadata.realtimeRefusalKey === key
        ) {
          return;
        }
        const record = copyCallRecord(saved);
        if (!record.processedEventIds.includes(key)) {
          appendCallReplayKey(record.processedEventIds, key);
        }
        const prior = saved.metadata.realtimeRefusalKey;
        const previous = saved.metadata.realtimeRefusalKeys;
        const keys = new Set<unknown>(Array.isArray(previous) ? previous : []);
        keys.add(prior);
        keys.add(key);
        record.metadata = {
          ...record.metadata,
          realtimeRefusalKeys: record.processedEventIds.filter((id) => keys.has(id)),
        };
        await persistInboundRefusal(this.storePath, record, this.stateRuntime);
      }),
    );
  }

  async recordInboundCapacityRejection(params: {
    realtimeRefusalKey?: string;
    providerCallId: string;
    from?: string;
    to?: string;
    timestamp?: number;
  }): Promise<void> {
    const providerCallId = params.providerCallId;
    const existing = this.pendingRefusalSettlements.get(providerCallId);
    if (existing) {
      return await existing;
    }
    rememberManagerReplayKey(this.rejectedProviderCallIds, providerCallId);
    const settlement = this.runOperation(() =>
      this.mutationQueue.enqueue("state", async () => {
        const retained = await findCallByProviderCallIdInStore(
          this.storePath,
          providerCallId,
          this.stateRuntime,
        );
        if (retained) {
          if (
            retained.metadata?.rejectionReason === "inbound-policy" &&
            resolveRetainedInboundRefusal(this.config, retained, {
              from: params.from,
              isCallback: false,
            }) === undefined
          ) {
            const record = copyCallRecord(retained);
            if (
              params.realtimeRefusalKey &&
              !record.processedEventIds.includes(params.realtimeRefusalKey)
            ) {
              appendCallReplayKey(record.processedEventIds, params.realtimeRefusalKey);
            }
            record.metadata = {
              ...record.metadata,
              rejectionReason: "max-concurrent-calls",
              ...(params.realtimeRefusalKey
                ? { realtimeRefusalKey: params.realtimeRefusalKey }
                : {}),
            };
            await persistInboundRefusal(this.storePath, record, this.stateRuntime);
          }
          return;
        }
        const now = params.timestamp ?? Date.now();
        const callId = providerCallId;
        await persistInboundRefusal(
          this.storePath,
          {
            callId,
            providerCallId: callId,
            provider: this.provider?.name || "twilio",
            direction: "inbound",
            state: "hangup-bot",
            from: params.from || "unknown",
            to: params.to || this.config.fromNumber || "unknown",
            startedAt: now,
            endedAt: now,
            endReason: "hangup-bot",
            transcript: [],
            processedEventIds: params.realtimeRefusalKey ? [params.realtimeRefusalKey] : [],
            metadata: {
              rejectionReason: "max-concurrent-calls",
              ...(params.realtimeRefusalKey
                ? { realtimeRefusalKey: params.realtimeRefusalKey }
                : {}),
            },
          },
          this.stateRuntime,
        );
      }),
    ).catch((error: unknown) => {
      this.rejectedProviderCallIds.delete(providerCallId);
      throw error;
    });
    this.pendingRefusalSettlements.set(providerCallId, settlement);
    this.pendingCapacityRefusalSettlements.set(providerCallId, settlement);
    try {
      await settlement;
    } finally {
      if (this.pendingRefusalSettlements.get(providerCallId) === settlement) {
        this.pendingRefusalSettlements.delete(providerCallId);
      }
      if (this.pendingCapacityRefusalSettlements.get(providerCallId) === settlement) {
        this.pendingCapacityRefusalSettlements.delete(providerCallId);
      }
    }
  }

  getActiveCalls(): CallRecord[] {
    return Array.from(this.activeCalls.values());
  }

  async getCallFromMemoryOrStore(callId: CallId): Promise<CallRecord | undefined> {
    const active = this.getCall(callId) ?? this.getCallByProviderCallId(callId);
    if (active) {
      return active;
    }
    return this.runOperation(() => findCallInStore(this.storePath, callId, this.stateRuntime));
  }

  async getCallHistory(limit = 50): Promise<CallRecord[]> {
    return this.runOperation(() =>
      getCallHistoryFromStore(this.storePath, limit, this.stateRuntime),
    );
  }
}
