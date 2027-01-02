import type {
  AgentHarnessAttemptParams,
  AgentHarnessAttemptParamsV2,
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptParamsV2,
  runAgentHarnessGatewayQuestion,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  NativeSessionBindingAuthority,
  NativeSessionBindingWithCurrent,
} from "openclaw/plugin-sdk/agent-harness-session-runtime";
import type { controlRealtimeVoiceAgentRun } from "openclaw/plugin-sdk/realtime-voice";
import { expectTypeOf } from "vitest";

type Operation = NonNullable<EmbeddedRunAttemptParamsV2["replyOperation"]>;
type Snapshot = Parameters<Operation["bindToolAuthoritySnapshot"]>[0];
type Overlay = Parameters<Operation["projectToolAuthorityFingerprint"]>[0];
type Route = Readonly<{ provider: string; model: string }>;
type Injection = NonNullable<Parameters<Operation["attachBackend"]>[0]["messageInjectionV2"]>;
type Options = Parameters<Injection["queueMessage"]>[1];
type Kind = "run" | "source-bound";
type ReleasedQueueResult = void | { transcriptCommit: "unconfirmed"; errorMessage: string };
type QueueResult = void | {
  transcriptCommit: "unconfirmed";
  errorMessage: string;
  cause?: unknown;
};
type Preparation = {
  assertCurrent(this: void): void;
  prepareCurrent(this: void): Promise<void>;
  compatAssertCurrent(this: void): void;
};

type ReleasedSnapshot = {
  fingerprint: (route?: Route) => string;
  project: (overlay: Overlay, route: Route) => string;
};
type ReleasedOperation = {
  bindToolAuthoritySnapshot: (snapshot: ReleasedSnapshot) => void;
  projectToolAuthorityFingerprint: (overlay: Overlay) => string | undefined;
  bindToolAuthorityRoute: (route: Route) => string;
};
expectTypeOf<
  NonNullable<AgentHarnessAttemptParamsV2["replyOperation"]>
>().toEqualTypeOf<Operation>();
expectTypeOf<NonNullable<AgentHarnessAttemptParams["replyOperation"]>>().toEqualTypeOf<Operation>();
expectTypeOf<NonNullable<EmbeddedRunAttemptParams["replyOperation"]>>().toEqualTypeOf<Operation>();
expectTypeOf<ReleasedSnapshot>().toExtend<Snapshot>();
expectTypeOf<Operation>().toExtend<ReleasedOperation>();
expectTypeOf<Operation["bindToolAuthoritySnapshot"]>().returns.toEqualTypeOf<void>();
expectTypeOf<Operation["projectToolAuthorityFingerprint"]>().returns.toEqualTypeOf<
  string | undefined
>();
expectTypeOf<Operation["bindToolAuthorityRoute"]>().returns.toEqualTypeOf<string>();
expectTypeOf<Operation["bindToolAuthoritySnapshotAsync"]>().returns.toEqualTypeOf<Promise<void>>();
expectTypeOf<Operation["projectToolAuthorityFingerprintAsync"]>().returns.toEqualTypeOf<
  Promise<string | undefined>
>();
expectTypeOf<Operation["bindToolAuthorityRouteAsync"]>().returns.toEqualTypeOf<Promise<string>>();
expectTypeOf<NonNullable<Snapshot["fingerprintAsync"]>>().toEqualTypeOf<
  (route?: Route) => Promise<string>
>();
expectTypeOf<NonNullable<Snapshot["projectAsync"]>>().toEqualTypeOf<
  (overlay: Overlay, route: Route) => Promise<string>
>();

type ReleasedInjection = {
  version: 2;
  isAvailable: () => boolean;
  queueMessage: (
    text: string,
    options: Options,
    assertCurrent: () => void,
    kind: Kind,
  ) => Promise<ReleasedQueueResult>;
  claimPendingUserInputAnswer?: (
    text: string,
    options: Options,
    assertCurrent: () => void,
    kind: Kind,
  ) => Promise<boolean>;
  cancelPendingUserInput?: (
    resolvedBy: string,
    assertCurrent: () => void,
    kind: Kind,
  ) => Promise<boolean>;
};
expectTypeOf<ReleasedInjection>().toExtend<Injection>();
expectTypeOf<Injection>().toExtend<ReleasedInjection>();
expectTypeOf<NonNullable<Injection["queueMessageAsync"]>>().toEqualTypeOf<
  (text: string, options: Options, preparation: Preparation, kind: Kind) => Promise<QueueResult>
>();
expectTypeOf<NonNullable<Injection["claimPendingUserInputAnswerAsync"]>>().toEqualTypeOf<
  (text: string, options: Options, preparation: Preparation, kind: Kind) => Promise<boolean>
>();
expectTypeOf<NonNullable<Injection["cancelPendingUserInputAsync"]>>().toEqualTypeOf<
  (resolvedBy: string, preparation: Preparation, kind: Kind) => Promise<boolean>
>();

type ReleasedNativeAuthority = Omit<NativeSessionBindingAuthority, "withPreparedCurrent">;
expectTypeOf<ReleasedNativeAuthority>().toExtend<NativeSessionBindingAuthority>();
expectTypeOf<
  NativeSessionBindingAuthority["withCurrent"]
>().toEqualTypeOf<NativeSessionBindingWithCurrent>();
expectTypeOf<NonNullable<NativeSessionBindingAuthority["withPreparedCurrent"]>>().toEqualTypeOf<
  <T>(
    consume: () => T,
    preparations: readonly (Preparation & { onRefused?: (error: unknown) => "discarded" })[],
  ) => Promise<T>
>();

type Dispatcher = Exclude<
  NonNullable<Parameters<typeof runAgentHarnessGatewayQuestion>[0]["gatewayCall"]>,
  (...args: never[]) => unknown
>;
type Request = Parameters<Dispatcher["call"]>[0];
type Authority = Extract<Request["authority"], { kind: "source-bound" }>;
type ReleasedQuestionAuthority = { kind: "source-bound"; assertCurrent: () => void };
expectTypeOf<ReleasedQuestionAuthority>().toExtend<Authority>();
expectTypeOf<Authority["assertCurrent"]>().returns.toEqualTypeOf<void>();
expectTypeOf<NonNullable<Authority["assertCurrentAsync"]>>().returns.toEqualTypeOf<Promise<void>>();

type Dependencies = NonNullable<Parameters<typeof controlRealtimeVoiceAgentRun>[1]>;
type Queue = NonNullable<Dependencies["queueGuardedEmbeddedAgentMessageWithOutcomeAsync"]>;
type ReleasedOptions = Omit<
  NonNullable<Parameters<Queue>[2]>,
  "canAdmit" | "toolAuthorityPreparation"
>;
type ReleasedQueue = (
  sessionId: string,
  text: string,
  options: ReleasedOptions | undefined,
  canInject: () => boolean,
) => ReturnType<Queue>;
expectTypeOf<ReleasedQueue>().toExtend<Queue>();
