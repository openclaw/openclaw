import { randomUUID } from "node:crypto";
import type { TalkClientCreateResult } from "../../../../packages/gateway-protocol/src/schema/channels.js";
import type { PrepareAssistantTranscriptMessage } from "../../../config/sessions/transcript-assistant-delivery.js";
import type { OpenClawConfig } from "../../../config/types.js";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import {
  getRpcSourceForGateway,
  isRpcSourceQueued,
  listRpcSourceEntriesForTarget,
} from "../../../sessions/session-controller.rpc-sources.js";
import type { BoundedSerialQueue } from "../../../shared/bounded-serial-queue.js";
import type { RealtimeVoiceAgentControlResult } from "../../../talk/agent-run-control.js";
import type {
  ClientVoiceSessionSource,
  ClientVoiceSessionWriter,
} from "../../../talk/client-voice-session-source.js";
import type { createClientVoiceTranscriptReadiness } from "../../../talk/client-voice-transcript-readiness.js";
import type { InternalRealtimeVoiceProviderCapabilities } from "../../../talk/provider-internal.js";
import type {
  RealtimeVoiceAudioClearReason,
  RealtimeVoiceAgentConsultRunner,
  RealtimeVoiceBrowserAudioContract,
  RealtimeVoiceProviderConfig,
  RealtimeVoiceTool,
  RealtimeVoiceToolResultOptions,
} from "../../../talk/provider-types.js";
import type { RealtimeVoiceSessionHarness } from "../../../talk/realtime-session-harness.js";
import type { RealtimeVoiceBridgeSession } from "../../../talk/session-runtime.js";
import type { TalkEvent, TalkEventInput } from "../../../talk/talk-session-controller.js";
import { abortChatRunById } from "../../chat-abort.js";
import type { GatewayRequestContext } from "../../server-methods/shared-types.js";
import type { TalkClientRunAuthority } from "../client-run-authority.js";
import type { TalkAgentConsultAuthority } from "../client-tool-authority.js";
import type { PreparedTalkSessionTarget } from "../session-target.types.js";
import type { RelayToolCallLedger } from "./tool-call-ledger.js";

export const RELAY_SESSION_TTL_MS = 30 * 60 * 1000;
export const MAX_AUDIO_BASE64_BYTES = 512 * 1024;
const RELAY_EVENT = "talk.event";
export const RELAY_TRANSCRIPT_ECHO_LOOKBACK_MS = 12_000;

export const noFallbackRelayOutputFlush = () => {};

export type RelayClearReason = RealtimeVoiceAudioClearReason | "session.continuity.reset";

type TalkRealtimeRelayEventData =
  | { type: "ready" }
  | { type: "responseStarted"; turnId: string }
  | { type: "inputAudio"; byteLength: number }
  | {
      type: "audio";
      audioBase64: string;
      outputAudioTargetMs?: number;
      itemId?: string;
      responseId?: string;
    }
  | { type: "audioDone"; itemId?: string; responseId?: string }
  | { type: "clear"; reason?: RelayClearReason }
  | { type: "mark"; markName: string }
  | {
      type: "transcript";
      role: "user" | "assistant";
      text: string;
      final: boolean;
      textMode?: "snapshot";
      transcriptId?: string;
    }
  | {
      type: "toolCall";
      itemId: string;
      callId: string;
      name: string;
      args: unknown;
      forced?: boolean;
    }
  | { type: "toolCallCancelled"; callId: string }
  | { type: "toolResult"; callId: string }
  | { type: "toolProgress"; result: RealtimeVoiceAgentControlResult }
  | {
      type: "error";
      message: string;
      code?: "realtime_unavailable";
      provider?: string;
      model?: string;
      transport?: "gateway-relay";
      phase?: string;
    }
  | { type: "close"; reason: "completed" | "error" };

export type TalkRealtimeRelayEventPayload = TalkRealtimeRelayEventData & { relaySessionId: string };

type TalkRealtimeRelayEvent = TalkRealtimeRelayEventData & { talkEvent?: TalkEvent };

export type ForcedTerminalProviderResult = {
  result: unknown;
  options?: RealtimeVoiceToolResultOptions;
  turnId: string;
  epoch: number;
  nativeCallIds?: readonly string[];
};

export type RelayAgentControlProviderSubmission = {
  completion?: Promise<void>;
  providerResponseStarted: boolean;
};

export class TalkRealtimeRelayOutputOwnership {
  mode: "turn-bound" | "exact-response" = "turn-bound";
  phase: "unowned" | "owned" | "cancelling" | "discarding" = "unowned";
  outputGeneration = 0;
  turnId?: string;
  responseId?: string;
  heardTurnId?: string;
  stoppedResponse = false;
  readonly unplayedMarks = new Set<string>();
  drain?: { promise: Promise<void>; resolve: () => void };
  private cancelledTerminal?: { responseId?: string };
  onIdle?: () => void;
  onReady?: () => void;
  hasLateResult?: () => boolean;
  replyTimer?: ReturnType<typeof setTimeout>;
  replyStartMaxMs?: number;
  private orderedSpeech = false;
  private speechPending = false;
  private queuedToolReplies = 0;
  private outputInterrupted = false;
  private speechQueue: Array<{
    send: () => void;
    isCurrent: () => boolean;
    replaceable: boolean;
    onDrop?: () => void;
  }> = [];

  constructor(
    private readonly activeTurnId: () => string | undefined,
    private readonly ensureTurn: () => string,
    private readonly fail: (message: string) => void,
    private readonly outputStartsResponse: () => boolean,
    private readonly isConnected: () => boolean = () => true,
    private readonly speechFailed: (error: unknown, progress: boolean) => void = () => {},
  ) {}

  orderSpeech(): void {
    this.orderedSpeech = true;
  }

  discardQueuedSpeech(keepAnswers = false): void {
    for (const item of this.speechQueue.splice(0)) {
      if (keepAnswers && !item.replaceable && item.isCurrent()) {
        this.speechQueue.push({ ...item, isCurrent: () => true });
      } else {
        item.onDrop?.();
      }
    }
  }

  /** Stop outside an active reply; providers that announce responses keep their own rules. */
  stopQueuedSpeech(): void {
    if (this.replyStartMaxMs !== undefined) {
      this.discardQueuedSpeech();
    }
  }

  holdSpeech(hold = true): void {
    this.speechPending = hold;
    clearTimeout(this.replyTimer);
    if (hold && this.replyStartMaxMs !== undefined) {
      this.replyTimer = setTimeout(() => {
        if (!this.isConnected()) {
          return;
        }
        if (this.phase === "unowned") {
          this.queuedToolReplies = 0;
          this.releaseSpeech();
        } else if (this.phase === "owned" && this.outputInterrupted) {
          this.queuedToolReplies = 0;
          this.finish(this.responseId);
        }
      }, this.replyStartMaxMs).unref();
    }
  }

  expectToolReply(): void {
    if (!this.idle && this.phase !== "cancelling") {
      this.queuedToolReplies += 1;
    }
    if (this.phase === "unowned" || this.outputInterrupted) {
      this.holdSpeech();
    }
  }

  speak(send: () => void, isCurrent = () => true, replaceable = false, onDrop?: () => void): void {
    if (!this.orderedSpeech) {
      this.speechPending = true;
      try {
        send();
      } catch (error) {
        this.speechPending = false;
        throw error;
      }
      return;
    }
    if (replaceable) {
      this.speechQueue = this.speechQueue.filter((item) => !item.replaceable);
    }
    this.speechQueue.push({ send, isCurrent, replaceable, onDrop });
    this.sendNextSpeech();
  }

  providerReady(): void {
    if (this.replyStartMaxMs !== undefined && !this.idle) {
      this.outputInterrupted = this.phase === "owned";
      this.holdSpeech();
      this.onReady?.();
      return;
    }
    this.holdSpeech(false);
    this.queuedToolReplies = 0;
    if (this.orderedSpeech && this.phase === "owned" && this.mode === "exact-response") {
      this.finish(this.responseId);
    }
    this.outputInterrupted = this.phase === "owned";
    this.sendNextSpeech();
    this.onReady?.();
  }

  private sendNextSpeech(): void {
    this.speechQueue = this.speechQueue.filter(({ isCurrent }) => isCurrent());
    if (
      this.speechPending ||
      !this.isConnected() ||
      this.phase === "cancelling" ||
      (this.discarding && this.replyStartMaxMs !== undefined) ||
      (this.phase === "owned" && !this.outputInterrupted)
    ) {
      return;
    }
    const next = this.speechQueue.shift();
    if (next) {
      this.holdSpeech();
      try {
        next.send();
      } catch (error) {
        this.speechFailed(error, next.replaceable);
        this.releaseSpeech();
      }
    }
  }

  private releaseSpeech(userReplyExpected = false): void {
    this.holdSpeech(this.queuedToolReplies > 0 || userReplyExpected);
    if (this.queuedToolReplies > 0 && !userReplyExpected && !this.discarding) {
      this.queuedToolReplies -= 1;
    }
    this.outputInterrupted = false;
    queueMicrotask(() => {
      this.sendNextSpeech();
      this.onIdle?.();
    });
  }

  get connected(): boolean {
    return this.isConnected();
  }

  get idle(): boolean {
    return this.phase === "unowned" && !this.speechPending;
  }

  get discarding(): boolean {
    return this.phase === "discarding";
  }

  isDiscarding(generation: number): boolean {
    return this.discarding && this.outputGeneration === generation;
  }

  get suppressingOutput(): boolean {
    return this.phase === "cancelling" || this.discarding;
  }

  responseCreated(responseId: string | undefined): boolean {
    const normalizedResponseId = responseId?.trim();
    if (this.discarding) {
      if (!normalizedResponseId || normalizedResponseId === this.responseId) {
        return false;
      }
      this.finish(this.responseId);
    }
    if (this.phase === "unowned") {
      this.cancelledTerminal = undefined;
      Object.assign(this, {
        mode: normalizedResponseId ? ("exact-response" as const) : ("turn-bound" as const),
        phase: "owned" as const,
        turnId: this.ensureTurn(),
        responseId: normalizedResponseId,
      });
      return true;
    }
    if (
      this.phase === "owned" &&
      this.mode === "exact-response" &&
      normalizedResponseId &&
      normalizedResponseId === this.responseId
    ) {
      return true;
    }
    this.fail("Realtime provider output has no live response owner.");
    return false;
  }

  resolve(claim: boolean): string | undefined {
    if (this.discarding) {
      return undefined;
    }
    const activeTurnId =
      this.activeTurnId() ??
      (claim && this.phase === "unowned" && this.outputStartsResponse()
        ? this.ensureTurn()
        : undefined);
    if (activeTurnId && this.mode === "turn-bound" && claim && this.phase === "unowned") {
      this.cancelledTerminal = undefined;
      Object.assign(this, { phase: "owned" as const, turnId: activeTurnId });
    }
    const turnId =
      this.phase === "owned" && this.turnId === activeTurnId ? activeTurnId : undefined;
    if (turnId && claim && this.replyStartMaxMs !== undefined) {
      this.outputInterrupted = false;
    }
    if (!turnId && (claim || this.phase === "owned")) {
      this.fail("Realtime provider output has no live response owner.");
    }
    return turnId;
  }

  finish(responseId: string | undefined, cancellationEvent = false, interrupted = false) {
    const cancelled = this.suppressingOutput;
    if (
      (cancellationEvent && !cancelled) ||
      (this.mode === "exact-response" &&
        (this.phase === "unowned" || this.responseId !== responseId))
    ) {
      if (this.phase === "unowned") {
        this.releaseSpeech();
      }
      return "ignore";
    }
    this.drain?.resolve();
    Object.assign(this, {
      phase: "unowned" as const,
      turnId: undefined,
      responseId: undefined,
      stoppedResponse: false,
    });
    const heldAfterCancel =
      cancelled &&
      this.replyStartMaxMs !== undefined &&
      (this.speechQueue.length > 0 || this.hasLateResult?.() === true);
    this.releaseSpeech(interrupted || heldAfterCancel);
    return cancelled ? "cancelled" : "completed";
  }

  completeCancellationLocally(): number | undefined {
    if (this.phase !== "cancelling") {
      return undefined;
    }
    this.phase = "discarding";
    this.drain?.resolve();
    this.releaseSpeech();
    return ++this.outputGeneration;
  }

  resetContinuity(): void {
    this.holdSpeech(false);
    this.queuedToolReplies = 0;
    if (this.replyStartMaxMs !== undefined) {
      this.speechQueue = [];
    }
    this.outputGeneration += 1;
    this.unplayedMarks.clear();
    this.cancelledTerminal = undefined;
    this.drain?.resolve();
    Object.assign(this, {
      phase: "unowned" as const,
      turnId: undefined,
      responseId: undefined,
      stoppedResponse: false,
    });
  }

  bind(
    provider: RealtimeVoiceProviderPlugin,
    runAgentConsult: RealtimeVoiceAgentConsultRunner | undefined,
  ): RealtimeVoiceProviderPlugin {
    return {
      ...provider,
      createBridge: (request) =>
        provider.createBridge({
          ...request,
          onEvent: (event) => {
            if (event.direction === "server") {
              if (event.type === "response.done" || event.type === "response.cancelled") {
                if (
                  this.cancelledTerminal &&
                  this.cancelledTerminal.responseId === event.responseId
                ) {
                  this.cancelledTerminal = undefined;
                  return;
                }
                if (this.suppressingOutput) {
                  this.finish(event.responseId, true);
                  return;
                }
              }
              if (event.type === "response.created" && !this.responseCreated(event.responseId)) {
                return;
              }
            }
            request.onEvent?.(event);
          },
          onResponseDone: (outcome) => {
            if (this.suppressingOutput) {
              if (this.finish(outcome.responseId) !== "ignore") {
                this.cancelledTerminal = { responseId: outcome.responseId };
              }
              return;
            }
            request.onResponseDone?.(outcome);
          },
          runAgentConsult,
        }),
    };
  }
}

export type RelayAgentRun = {
  runId: string;
  sessionKey: string;
  detached?: boolean;
  standalone?: RelayAgentRunRegistration;
  releaseVoice?: () => void;
};

export type RelayAgentRunRegistration = {
  run: RelayAgentRun;
  onSessionIdChanged?: (sessionId: string) => void;
  isCurrent: (phase?: "active" | "completion") => boolean;
  isRunning: () => boolean;
  onEnded: (report: () => void) => void;
  release: () => void;
  abortIfCurrent: () => void;
  prepareTranscript: PrepareAssistantTranscriptMessage;
  speakSteeredResult?: (text: string, progress: boolean, sentReply: boolean) => void;
  onSteeredLineSent?: () => void;
  steering?: Set<string>;
  awaitingSteeredAnswer?: true;
};

export type RelaySession = {
  getToolAuthorityOverlay?: (
    authority?: TalkAgentConsultAuthority,
    source?: "reply" | "attempt",
  ) => Promise<
    import("../../../sessions/session-controller.contracts.js").ReplyToolAuthorityOverlay
  >;
  id: string;
  connId: string;
  context: GatewayRequestContext;
  bridge: RealtimeVoiceBridgeSession;
  harness: RealtimeVoiceSessionHarness;
  capabilities?: InternalRealtimeVoiceProviderCapabilities;
  outputOwnership: TalkRealtimeRelayOutputOwnership;
  sessionTarget: PreparedTalkSessionTarget;
  expiresAtMs: number;
  cleanupTimer: ReturnType<typeof setTimeout>;
  activeAgentRuns: Map<string, RelayAgentRun>;
  unspokenAnswers?: Map<string, (writer: ClientVoiceSessionWriter) => Promise<void>>;
  provider: string;
  activeAgentToolCalls: Map<string, RelayAgentRunRegistration>;
  toolCalls: RelayToolCallLedger;
  providerToolCallIds: Map<string, string>;
  relayToolCallIdsByProviderId: Map<string, string>;
  pendingFinalToolResults: Map<string, Promise<void>>;
  pendingProviderToolResults: Map<string, Promise<void>>;
  pendingWorkingToolResults: Map<string, Promise<void>>;
  forcedTerminalProviderResults: Map<string, ForcedTerminalProviderResult>;
  toolResultEpoch: number;
  keptQueuedRunIds?: ReadonlySet<string>;
  lateResults: {
    follow: (runId: string) => void;
    settle: (
      registration: RelayAgentRunRegistration | undefined,
      result: unknown,
    ) => { result: unknown; onAccepted?: () => void };
    discard: () => void;
    resume: () => void;
    close: () => void;
  };
  voiceConfig?: OpenClawConfig;
  voiceSessionSource?: ClientVoiceSessionSource;
  voiceSessionCreated: boolean;
  voiceSessionCreation?: Promise<boolean>;
  voiceTranscriptSeq: number;
  voiceTranscriptQueue: BoundedSerialQueue;
  runAuthority?: TalkClientRunAuthority;
  transcriptReadiness: ReturnType<typeof createClientVoiceTranscriptReadiness>;
  voiceSessionClose?: Promise<void>;
  closing?: {
    reason: "completed" | "error";
    completion?: Promise<void>;
    runTranscript?: (run: () => boolean) => boolean;
  };
  failSession: (message: string) => void;
};

export type CreateTalkRealtimeRelaySessionParams = {
  context: GatewayRequestContext;
  connId: string;
  cfg?: OpenClawConfig;
  consultAuthority?: TalkAgentConsultAuthority;
  runAuthority?: TalkClientRunAuthority;
  provider: RealtimeVoiceProviderPlugin;
  providerConfig: RealtimeVoiceProviderConfig;
  controlSource: "delegation" | "transcript" | "none";
  capabilities?: InternalRealtimeVoiceProviderCapabilities;
  clientCapabilities?: readonly "voice-selection"[];
  voiceChangeId?: string;
  voiceSelectionVoices?: readonly string[];
  initialItems?: Array<{ role: "user" | "assistant"; text: string }>;
  instructions: string;
  tools: RealtimeVoiceTool[];
  model?: string;
  sessionTarget: PreparedTalkSessionTarget;
  voice?: string;
  language?: string;
  forceAgentConsultOnFinalTranscript?: boolean;
};

export type TalkRealtimeRelaySessionResult = Omit<
  Extract<TalkClientCreateResult, { transport: "gateway-relay" }>,
  "voiceSessionId" | "audio"
> & {
  audio: RealtimeVoiceBrowserAudioContract;
  expiresAt: number;
};

export const relaySessions = new Map<string, RelaySession>();
export const drainingRelaySessions = new Set<RelaySession>();

export function adoptRelayProviderToolCallId(
  session: RelaySession,
  providerCallId: string,
): string | undefined {
  if (session.toolCalls.isProviderCompleted(providerCallId)) {
    return undefined;
  }
  const current = session.relayToolCallIdsByProviderId.get(providerCallId);
  if (current) {
    return session.toolCalls.isAgentCompleted(current) ? undefined : current;
  }
  const relayCallId = session.toolCalls.isAgentCompleted(providerCallId)
    ? `relay-${randomUUID()}`
    : providerCallId;
  if (!session.toolCalls.tryAdmit([providerCallId, relayCallId])) {
    return undefined;
  }
  session.toolCalls.deleteAgentCompleted(relayCallId);
  session.providerToolCallIds.set(relayCallId, providerCallId);
  session.relayToolCallIdsByProviderId.set(providerCallId, relayCallId);
  return relayCallId;
}

export function resolveRelayProviderToolCallId(session: RelaySession, relayCallId: string): string {
  return session.providerToolCallIds.get(relayCallId) ?? relayCallId;
}

export function broadcastToOwner(
  session: Pick<RelaySession, "id" | "context" | "connId" | "harness">,
  event: TalkRealtimeRelayEvent,
  talkEvent?: TalkEventInput,
): void {
  const payload = {
    relaySessionId: session.id,
    ...event,
    ...(talkEvent ? { talkEvent: session.harness.talk.emit(talkEvent) } : {}),
  };
  const dropIfSlow =
    event.type === "audio" ||
    event.type === "inputAudio" ||
    (event.type === "transcript" && !event.final) ||
    ((event.type === "toolProgress" || event.type === "toolResult") &&
      payload.talkEvent?.final !== true);
  session.context.broadcastToConnIds(RELAY_EVENT, payload, new Set([session.connId]), {
    dropIfSlow,
  });
}

export function broadcastRelaySessionClosed(
  session: RelaySession,
  reason: "completed" | "error",
  eventReason?: "output-cancelled",
): void {
  broadcastToOwner(
    session,
    { type: "close", reason },
    {
      type: "session.closed",
      payload: { reason: reason === "error" ? "error" : (eventReason ?? reason) },
      final: true,
    },
  );
}

export function cancelRelayTurn(session: RelaySession, turnId: string, reason: string): void {
  const cancelled = session.harness.talk.cancelTurn({ turnId, payload: { reason } });
  broadcastToOwner(session, {
    type: "clear",
    talkEvent: cancelled.ok ? cancelled.event : undefined,
  });
}

export function ensureRelayTurn(session: RelaySession): string {
  const turn = session.harness.talk.ensureTurn();
  if (turn.event) {
    broadcastToOwner(session, { type: "inputAudio", byteLength: 0, talkEvent: turn.event });
  }
  return turn.turnId;
}

export function openRelayToolCallIds(session: RelaySession): Set<string> {
  const { forcedConsults } = session.harness;
  const forcedNativeCallIds = new Set(
    forcedConsults.handles().flatMap((handle) => forcedConsults.nativeCallIds(handle)),
  );
  const callIds = new Set([
    ...session.activeAgentToolCalls.keys(),
    ...forcedConsults.handles().map((handle) => handle.id),
  ]);
  for (const [callId, providerCallId] of session.providerToolCallIds) {
    if (
      !forcedNativeCallIds.has(providerCallId) &&
      !session.toolCalls.isAgentCompleted(callId) &&
      !session.toolCalls.isProviderCompleted(providerCallId)
    ) {
      callIds.add(callId);
    }
  }
  return callIds;
}

export function stopRelayToolCalls(session: RelaySession, keptQueued = false): void {
  session.keptQueuedRunIds = keptQueued
    ? new Set(
        listRpcSourceEntriesForTarget(
          captureSessionTarget({
            storeScope: session.sessionTarget.storePath,
            sessionKey: session.sessionTarget.canonicalKey,
            agentId: session.sessionTarget.agentId,
          }),
        )
          .filter(([, entry]) => isRpcSourceQueued(entry))
          .map(([runId]) => runId),
      )
    : undefined;
  session.harness.forcedConsults.clearPending();
  session.outputOwnership.discardQueuedSpeech();
  session.outputOwnership.stoppedResponse = session.outputOwnership.phase === "owned";
  session.toolCalls.markStopped(openRelayToolCallIds(session));
  if (session.outputOwnership.stoppedResponse || session.outputOwnership.unplayedMarks.size > 0) {
    session.harness.handleBargeIn(
      { audioPlaybackActive: true, force: true },
      noFallbackRelayOutputFlush,
    );
  }
}

export function hasRelayAgentRunRegistrations(
  session: RelaySession,
  run: RelayAgentRun,
  except?: RelayAgentRunRegistration,
): boolean {
  return (
    Boolean(run.standalone && run.standalone !== except) ||
    [...session.activeAgentToolCalls.values()].some(
      (registration) => registration.run === run && registration !== except,
    )
  );
}

export function pruneInactiveRelayAgentRuns(session: RelaySession): number {
  const target = captureSessionTarget({
    storeScope: session.sessionTarget.storePath,
    sessionKey: session.sessionTarget.canonicalKey,
    agentId: session.sessionTarget.agentId,
  });
  let active = 0;
  for (const [runId, run] of session.activeAgentRuns) {
    if (!getRpcSourceForGateway(runId, session.context.resolveGatewayContext, target)) {
      const completionCurrent =
        run.standalone?.isCurrent("completion") ||
        [...session.activeAgentToolCalls.values()].some(
          (registration) => registration.run === run && registration.isCurrent("completion"),
        );
      if (completionCurrent) {
        continue;
      }
      session.activeAgentRuns.delete(runId);
      run.releaseVoice?.();
    } else {
      active += 1;
    }
  }
  for (const [callId, { run }] of session.activeAgentToolCalls) {
    if (session.activeAgentRuns.get(run.runId) !== run) {
      session.activeAgentToolCalls.delete(callId);
    }
  }
  return active;
}

export function retireRelayAgentRuns(session: RelaySession, reason?: string): void {
  if (reason === undefined) {
    for (const run of session.activeAgentRuns.values()) {
      run.detached = true;
    }
  } else {
    const target = captureSessionTarget({
      storeScope: session.sessionTarget.storePath,
      sessionKey: session.sessionTarget.canonicalKey,
      agentId: session.sessionTarget.agentId,
    });
    for (const [runId, run] of session.activeAgentRuns) {
      const current =
        run.standalone?.isCurrent() ||
        [...session.activeAgentToolCalls.values()].some(
          (registration) => registration.run === run && registration.isCurrent(),
        );
      const source =
        current && getRpcSourceForGateway(runId, session.context.resolveGatewayContext, target);
      if (source) {
        abortChatRunById(session.context, {
          runId,
          expectedEntry: source,
          stopReason: reason,
          diagnosticReason: "talk",
        });
      }
    }
  }
  session.activeAgentRuns.clear();
  session.activeAgentToolCalls.clear();
}

export function resetTalkRealtimeRelayContinuity(
  session: RelaySession,
  reason = "session.continuity.reset",
): TalkEvent | undefined {
  session.toolResultEpoch += 1;
  session.lateResults.discard();
  const retiredCallIds = new Set<string>([
    ...session.activeAgentToolCalls.keys(),
    ...session.toolCalls.cancelledCallIds(),
    ...session.providerToolCallIds.keys(),
    ...session.providerToolCallIds.values(),
    ...session.pendingFinalToolResults.keys(),
    ...session.pendingProviderToolResults.keys(),
    ...session.pendingWorkingToolResults.keys(),
    ...session.forcedTerminalProviderResults.keys(),
  ]);
  for (const handle of session.harness.forcedConsults.handles()) {
    retiredCallIds.add(handle.id);
    for (const nativeCallId of session.harness.forcedConsults.nativeCallIds(handle)) {
      retiredCallIds.add(nativeCallId);
    }
  }
  if (!session.toolCalls.markAgentCompleted(retiredCallIds)) {
    return undefined;
  }
  session.toolCalls.clearCancelled();
  session.providerToolCallIds.clear();
  session.relayToolCallIdsByProviderId.clear();
  session.pendingFinalToolResults.clear();
  session.toolCalls.clearProviderCompleted();
  session.pendingProviderToolResults.clear();
  session.pendingWorkingToolResults.clear();
  session.forcedTerminalProviderResults.clear();
  session.harness.forcedConsults.clear();
  retireRelayAgentRuns(session);
  const turnId = session.harness.talk.activeTurnId;
  session.harness.flushOutput(noFallbackRelayOutputFlush);
  session.harness.finishOutputAudio(reason);
  if (!turnId) {
    return undefined;
  }
  const cancelled = session.harness.talk.cancelTurn({
    turnId,
    payload: { reason },
  });
  return cancelled.ok ? cancelled.event : undefined;
}
