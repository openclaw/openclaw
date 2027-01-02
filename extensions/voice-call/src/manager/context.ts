import type { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import type { VoiceCallConfig, VoiceCallCoreSessionConfig } from "../config.js";
import type { VoiceCallProvider } from "../providers/base.js";
import type { VoiceCallStateRuntime } from "../runtime-state.js";
import type { CallId, CallRecord } from "../types.js";

export type CallEndResult = { success: boolean; error?: string };

type TranscriptWaiter = {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timeout: NodeJS.Timeout;
  turnToken?: string;
};

export const heldTelnyxProviders = new WeakMap<CallRecord, VoiceCallProvider>();

export function reconcileHeldIdentity(held: CallRecord, saved: CallRecord): boolean {
  if (
    held.callId !== saved.callId ||
    held.provider !== saved.provider ||
    held.startedAt !== saved.startedAt ||
    saved.metadata?.requesterConsult !== true ||
    saved.metadata.recoveryAccount !== held.metadata?.recoveryAccount ||
    (held.providerCallId && saved.providerCallId && held.providerCallId !== saved.providerCallId)
  ) {
    return false;
  }
  held.providerCallId ??= saved.providerCallId;
  return true;
}

export function matchesHeldOutcome(held: CallRecord, outcome: CallRecord): boolean {
  return (
    held.providerCallId === outcome.providerCallId &&
    outcome.endedAt !== undefined &&
    outcome.endReason === outcome.state
  );
}

export function matchesRecoveryAccount(
  provider: VoiceCallProvider | null,
  call: CallRecord,
): boolean {
  return (
    provider?.name === call.provider &&
    Boolean(provider.recoveryAccount) &&
    provider.recoveryAccount === call.metadata?.recoveryAccount
  );
}

export type CallManagerContext = {
  activeCalls: Map<CallId, CallRecord>;
  providerCallIdMap: Map<string, CallId>;
  processedEventIds: Set<string>;
  rejectedProviderCallIds: Set<string>;
  provider: VoiceCallProvider | null;
  config: VoiceCallConfig;
  coreSession?: VoiceCallCoreSessionConfig;
  storePath: string;
  stateRuntime?: VoiceCallStateRuntime["state"];
  webhookUrl: string | null;
  mutationQueue: KeyedAsyncQueue;
  pendingCallAdmissions: Map<CallId, CallRecord | null>;
  reconcileInterrupted?: (call: CallRecord) => void;
  trackCallWork: (work: Promise<unknown>) => void;
  isStopping: () => boolean;
  activeTurnCalls: Set<CallId>;
  endCallOperations: Map<CallId, Promise<CallEndResult>>;
  transcriptWaiters: Map<CallId, TranscriptWaiter>;
  maxDurationTimers: Map<CallId, NodeJS.Timeout>;
  notifyHangupTimers: Map<CallId, NodeJS.Timeout>;
  initialMessageInFlight: Set<CallId>;
  onCallUpdated?: (call: CallRecord) => void | Promise<void>;
  beforeCallEnd?: (call: CallRecord) => Promise<void>;
  playRealtimeVoicemail?: (callId: CallId, instructions: string) => Promise<void> | undefined;
  getRealtimeConversationUnavailableReason?: (
    agentId: string,
    hasOpening: boolean,
    call: CallRecord,
  ) => Promise<string | undefined>;
  beforeCarrierPlayback?: (callId: CallId) => Promise<void>;
  onCallAnswered?: (call: CallRecord) => void;
  onCallerSpeech?: (call: CallRecord) => void;
  streamSessionIssuer?: StreamSessionIssuer;
};

export type StreamSessionIssuer = (request: {
  providerName: "twilio" | "telnyx";
  callId: CallId;
  from?: string;
  to?: string;
  direction: "inbound" | "outbound";
}) => { token: string; streamUrl: string } | undefined;
