import type { assertOperatorModelAllowed } from "../agents/admitted-run-context.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import type { ExecApprovalPreparedConsumption } from "../gateway/operator-approval-store.types.js";

export type AcceptedCallPlacement = Readonly<{
  accept: (
    input: Readonly<{
      identity: AcceptedCallIdentity;
      agentId: string;
      sessionKey: string;
      predecessor?: AcceptedCallIdentity;
      provider?: Readonly<{ id: string; callId: string }>;
      approval?: ExecApprovalPreparedConsumption;
    }>,
  ) => Promise<
    Readonly<{ identity: AcceptedCallIdentity; target: AcceptedCallExecutionContext["target"] }>
  >;
}>;

export type AcceptedCallIdentity = Readonly<{
  callId: string;
  placementOperationId: string;
}>;

export type AcceptedCallObligation = Readonly<{
  id: string;
  kind: "placement" | "delivery" | "accepted-child" | "settlement" | "recovery";
}>;

export type AcceptedCallSettlementResult =
  | Readonly<{ status: "retained"; remaining: readonly AcceptedCallObligation[] }>
  | Readonly<{ status: "eligible"; identity: AcceptedCallIdentity }>;

export type AcceptedCallRetentionSelection = Readonly<{
  kind: "active" | "retained" | "not-retained";
  identity: AcceptedCallIdentity;
}>;

export type AcceptedCallRecoverySelector = <T>(
  identity: AcceptedCallIdentity,
  consume: (selection: AcceptedCallRetentionSelection) => Promise<T>,
) => Promise<T>;

export type AcceptedCallSettlementClaim = Readonly<{
  identity: AcceptedCallIdentity;
  obligations: readonly AcceptedCallObligation[];
  signal: AbortSignal;
  assertCurrent: () => void;
  settle: (
    input: Readonly<{
      obligationId: string;
      outcome: "completed" | "failed" | "uncertain";
    }>,
  ) => Promise<AcceptedCallSettlementResult>;
}> &
  (
    | Readonly<{ retention: "active" | "retained" }>
    | Readonly<{
        retention: "not-retained";
        confirmEligible: () => Promise<AcceptedCallSettlementResult>;
      }>
  );

export type AcceptedCallExecutionContext = Readonly<{
  identity: AcceptedCallIdentity;
  target: Readonly<{
    agentId: string;
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  }>;
  signal: AbortSignal;
  assertCurrent: () => void;
  /** Uses the same host-admitted, intersected model ceiling as embedded agent work. */
  assertModelAllowed: (model: Parameters<typeof assertOperatorModelAllowed>[1]) => void;
}>;

export type VoiceProviderEventFacts = Readonly<{
  callId: string;
  providerCallId?: string;
  direction?: "inbound" | "outbound";
  from?: string;
  to?: string;
}>;
export type VoiceProviderVerification = Readonly<{
  ok: boolean;
  /** Positive verification by the bound provider; bypass/replay keys are insufficient. */
  authenticated?: boolean;
  reason?: string;
  isReplay?: boolean;
  verifiedRequestKey?: string;
  releaseReplay?: () => void;
}>;
export type VoiceCallLiveBorrow = Readonly<{
  providerCallId: string;
  callerId?: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}>;
export type VoiceCallRetainedBorrow = Readonly<{
  callerId?: string;
  signal: AbortSignal;
  assertCurrent: () => void;
}>;
export type VoiceProviderSource<
  TRequest,
  TEvent extends VoiceProviderEventFacts,
  TParsed extends { events: TEvent[] },
> = Readonly<{
  providerId: string;
  verifyWebhook: (request: TRequest) => VoiceProviderVerification;
  parseWebhookEvent: (request: TRequest, options: { verifiedRequestKey: string }) => TParsed;
  independentInboundAllowed: (from: string | undefined) => boolean;
  captureLiveCall: (
    identity: AcceptedCallIdentity,
    providerCallId?: string,
  ) => Promise<VoiceCallLiveBorrow | undefined>;
  captureRetainedCall: (
    identity: AcceptedCallIdentity,
  ) => Promise<VoiceCallRetainedBorrow | undefined>;
}>;
export type VoiceProviderBinding<
  TRequest,
  TEvent extends VoiceProviderEventFacts,
  TParsed extends { events: TEvent[] },
> = Readonly<{
  withRequest: <T>(
    request: TRequest,
    consume: (
      request: Readonly<{ verification: VoiceProviderVerification; parse: () => TParsed }>,
    ) => Promise<T>,
  ) => Promise<T>;
  isAuthenticatedEvent: (event: TEvent) => boolean;
  acceptProviderCall: (
    event: TEvent,
    input: Readonly<{
      identity: AcceptedCallIdentity;
      agentId: string;
      sessionKey: string;
      predecessor?: AcceptedCallIdentity;
    }>,
  ) => Promise<
    Readonly<{ identity: AcceptedCallIdentity; target: AcceptedCallExecutionContext["target"] }>
  >;
  close: () => void;
}>;

export type PluginServiceAcceptedCallWork = Readonly<{
  /** One actual caller invocation, captured before service runtime initialization. */
  captureFreshExecution: () => Promise<
    Readonly<{
      run: <T>(
        identity: AcceptedCallIdentity,
        consume: (execution: AcceptedCallExecutionContext) => Promise<T>,
      ) => Promise<
        | Readonly<{ status: "completed"; value: T }>
        | Readonly<{ status: "unavailable"; reason: string; retryAfterMs?: number }>
      >;
      release: () => void;
    }>
  >;
  bindVoiceProvider: <
    TRequest,
    TEvent extends VoiceProviderEventFacts,
    TParsed extends { events: TEvent[] },
  >(
    source: VoiceProviderSource<TRequest, TEvent, TParsed>,
  ) => VoiceProviderBinding<TRequest, TEvent, TParsed>;
  preparePlacement: <T>(consume: (placement: AcceptedCallPlacement) => Promise<T>) => Promise<T>;
  prepareSuccessor: <T>(
    identity: AcceptedCallIdentity,
    consume: (placement: AcceptedCallPlacement) => Promise<T>,
  ) => Promise<T>;
  /** Resolve the real placement operation through the canonical owner, never voice metadata. */
  lookupCall: (callId: string) => Promise<AcceptedCallIdentity | undefined>;
  /** A new carrier wake restores the original source; a real live local invocation may supply it. */
  withCurrentExecution: <T>(
    identity: AcceptedCallIdentity,
    consume: (execution: AcceptedCallExecutionContext) => Promise<T>,
  ) => Promise<
    | Readonly<{ status: "completed"; value: T }>
    | Readonly<{ status: "unavailable"; reason: string; retryAfterMs?: number }>
  >;
  /** Fresh source admission for the already-accepted, bounded terminal report only. */
  withCurrentCompletion: <T>(
    identity: AcceptedCallIdentity,
    consume: (execution: AcceptedCallExecutionContext) => Promise<T>,
  ) => Promise<
    | Readonly<{ status: "completed"; value: T }>
    | Readonly<{ status: "unavailable"; reason: string; retryAfterMs?: number }>
  >;
  enumerateOutstanding: () => Promise<readonly AcceptedCallIdentity[]>;
  withSettlementClaim: <T>(
    identity: AcceptedCallIdentity,
    select: AcceptedCallRecoverySelector,
    consume: (claim: AcceptedCallSettlementClaim) => Promise<T>,
  ) => Promise<T>;
  withFreshExecution: <T>(
    input: Readonly<{
      identity: AcceptedCallIdentity;
      authority: AdmittedRunOperatorAuthority;
      assertInvocationCurrent: () => void;
      signal: AbortSignal;
    }>,
    consume: (execution: AcceptedCallExecutionContext) => Promise<T>,
  ) => Promise<
    | Readonly<{ status: "completed"; value: T }>
    | Readonly<{ status: "unavailable"; reason: string; retryAfterMs?: number }>
  >;
}>;
