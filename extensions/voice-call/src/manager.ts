import fs from "node:fs";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { VoiceCallConfig, VoiceCallCoreSessionConfig } from "./config.js";
import {
  matchesRecoveryAccount,
  matchesHeldOutcome,
  reconcileHeldIdentity,
  type CallEndResult,
  type CallManagerContext,
  type StreamSessionIssuer,
} from "./manager/context.js";
import {
  isCallAdmitted,
  processEvent as processManagerEvent,
  type ProcessEventResult,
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
import { copyCallRecord } from "./manager/state.js";
import {
  canOpenCallRecordStore,
  findCallInStore,
  getCallHistoryFromStore,
  readRequesterRecovery,
  loadActiveCallsFromStore,
  persistCallRecord,
} from "./manager/store.js";
import { resolveVoiceCallSecondsTimerDelayMs } from "./manager/timer-delays.js";
import { resolveCallMaxDurationSeconds, startMaxDurationTimer } from "./manager/timers.js";
import type { VoiceCallProvider } from "./providers/base.js";
import { mapProviderStatusToEndReason } from "./providers/shared/call-status.js";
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

function markRestoredCallSkipped(call: CallRecord, endReason: EndReason): void {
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
  private readonly pendingCallAdmissions = new Map<CallId, CallRecord | null>();
  private readonly retrySettlement = new Map<CallId, CallRecord>();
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
    const restore = () =>
      loadActiveCallsFromStore(this.storePath, this.stateRuntime, { requireRecovery: true });
    const persisted = await restore().catch((error: unknown) => {
      if (this.closing) {
        throw error;
      }
      return restore();
    });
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

    for (const call of persisted.activeCalls.values()) {
      if (call.direction === "outbound" && call.metadata?.requesterConsult === true) {
        this.pendingCallAdmissions.set(call.callId, call);
        this.trackCallWork(this.settleInterruptedRequester(provider, call));
      }
    }
    if (verified.size > 0) {
      console.log(`[voice-call] Restored ${verified.size} active call(s) from store`);
    }
  }

  private async settleInterruptedRequester(provider: VoiceCallProvider, call: CallRecord) {
    const { callId } = call;
    if (!matchesRecoveryAccount(provider, call)) {
      console.warn(
        `[voice-call] Interrupted call ${callId} pending. Restore the original carrier account or verify the leg before using voicecall.confirmEnded.`,
      );
      return;
    }
    try {
      const providerCallId = call.providerCallId;
      if (!providerCallId) {
        console.warn(
          `[voice-call] Interrupted call ${callId} pending. Check ${call.provider} before using voicecall.confirmEnded.`,
        );
        return;
      }
      const readStatus = async () => {
        const status = await provider.getCallStatus({ providerCallId });
        if (status.isUnknown || status.status === "not-found") {
          throw new Error("Check the original carrier account");
        }
        return status;
      };
      const status = await readStatus();
      let reason = mapProviderStatusToEndReason(status.status) ?? "completed";
      if (!status.isTerminal) {
        await provider.hangupCall({ callId, providerCallId, reason: "hangup-bot" });
        const confirmed = await readStatus();
        if (!confirmed.isTerminal) {
          throw new Error("Carrier has not confirmed termination");
        }
        const finalReason = mapProviderStatusToEndReason(confirmed.status);
        reason = finalReason && finalReason !== "completed" ? finalReason : "hangup-bot";
      }
      await this.finishInterrupted(callId, providerCallId, reason);
    } catch {
      if (this.pendingCallAdmissions.has(callId)) {
        this.retrySettlement.set(callId, call);
      }
      console.warn(
        `[voice-call] Interrupted call ${callId} pending. Check the original carrier account; retry on next dial or startup.`,
      );
    }
  }

  confirmEnded(callId: CallId, providerCallId?: string, assertCurrent?: () => void) {
    return this.runOperation(() =>
      this.finishInterrupted(callId, providerCallId, "failed", assertCurrent),
    );
  }

  private finishInterrupted(
    callId: CallId,
    providerCallId: string | undefined,
    reason: EndReason,
    assertCurrent?: () => void,
  ) {
    return this.mutationQueue.enqueue("state", async () => {
      assertCurrent?.();
      const pending = this.pendingCallAdmissions.get(callId);
      if (!pending || (pending.providerCallId && pending.providerCallId !== providerCallId)) {
        return false;
      }
      const held = { ...pending };
      const [call] = await readRequesterRecovery(this.storePath, [callId], this.stateRuntime);
      assertCurrent?.();
      if (
        !call ||
        call.callId !== callId ||
        !reconcileHeldIdentity(held, call) ||
        held.providerCallId !== providerCallId
      ) {
        return false;
      }
      if (TerminalStates.has(call.state)) {
        if (!matchesHeldOutcome(held, call)) {
          return false;
        }
        assertCurrent?.();
      } else {
        call.providerCallId = providerCallId;
        markRestoredCallSkipped(call, reason);
        assertCurrent?.();
        await persistCallRecord(
          this.storePath,
          call,
          this.stateRuntime,
          assertCurrent ? { assertCurrent } : undefined,
        );
      }
      this.pendingCallAdmissions.delete(callId);
      this.retrySettlement.delete(callId);
      this.publishCallUpdate(call);
      return true;
    });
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
        if (call.direction === "outbound" && call.metadata?.requesterConsult === true) {
          continue;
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
  ): Promise<{
    callId: CallId;
    success: boolean;
    error?: string;
    pendingRecovery?: true;
    endReason?: EndReason;
  }> {
    return this.runOperation(async () => {
      if (this.provider && this.retrySettlement.size) {
        const retry = [...this.retrySettlement.values()];
        this.retrySettlement.clear();
        for (const call of retry) {
          if (this.pendingCallAdmissions.has(call.callId) && !this.closing) {
            const work = this.settleInterruptedRequester(this.provider, call);
            if (
              this.activeCalls.size + this.pendingCallAdmissions.size >=
              this.config.maxConcurrentCalls
            ) {
              await work;
            } else {
              this.trackCallWork(work);
            }
          }
        }
      }
      return initiateCallWithContext(this.getContext(), to, sessionKey, options);
    });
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
      reconcileInterrupted: (call) => {
        if (this.provider && !this.closing) {
          this.retrySettlement.delete(call.callId);
          this.trackCallWork(this.settleInterruptedRequester(this.provider, call));
        }
      },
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
    };
  }

  processEvent(event: NormalizedEvent): Promise<ProcessEventResult> {
    return this.runOperation(() => processManagerEvent(this.getContext(), event));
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

  async getPendingRecoveries() {
    const records = await this.readHeldCalls();
    return records.map(({ callId, provider, providerCallId }) => ({
      callId,
      provider,
      providerCallId,
    }));
  }

  private async readHeldCalls(): Promise<CallRecord[]> {
    if (!this.pendingCallAdmissions.size) {
      return [];
    }
    return this.runOperation(() =>
      this.mutationQueue.enqueue("state", async () => {
        const records = Array.from(this.pendingCallAdmissions.values())
          .filter((call) => call !== null)
          .map(copyCallRecord);
        if (records.some((call) => !call.providerCallId)) {
          const history = await readRequesterRecovery(
            this.storePath,
            records.map((call) => call.callId),
            this.stateRuntime,
          );
          const latest = new Map(history.map((call) => [call.callId, call]));
          for (const snapshot of records) {
            const saved = latest.get(snapshot.callId);
            if (!snapshot.providerCallId && saved?.providerCallId) {
              reconcileHeldIdentity(snapshot, saved);
            }
          }
        }
        return records;
      }),
    );
  }

  getActiveCalls(): CallRecord[] {
    return Array.from(this.activeCalls.values());
  }

  async getCallFromMemoryOrStore(callId: CallId): Promise<CallRecord | undefined> {
    const active = this.getCall(callId) ?? this.getCallByProviderCallId(callId);
    if (active) {
      return active;
    }
    const records = await this.readHeldCalls();
    const held =
      records.find((record) => record.callId === callId) ??
      records.find((record) => record.providerCallId === callId);
    if (held) {
      return held;
    }
    return this.runOperation(() => findCallInStore(this.storePath, callId, this.stateRuntime));
  }

  async getCallHistory(limit = 50): Promise<CallRecord[]> {
    return this.runOperation(() =>
      getCallHistoryFromStore(this.storePath, limit, this.stateRuntime),
    );
  }
}
