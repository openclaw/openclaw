import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type {
  PreparedSessionEntryWorkerRead,
  SessionEntryWorkerRead,
} from "../../config/sessions/session-entry-read-runtime.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { throwSqliteLifecycleErrors } from "../../infra/sqlite-lifecycle-errors.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import type {
  ReplyToolAuthorityOverlay,
  ReplyToolAuthorityRequester,
  ReplyToolAuthorityPreparation,
  ReplyToolAuthorityRoute,
} from "../../sessions/session-controller.contracts.js";
import type { ReplyIncomingExecutionSelection } from "../../sessions/session-controller.execution-selection.js";
import type { ReplyMessageJoinObservation } from "../../sessions/session-controller.message-join-observation.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { AsyncContext } from "../../shared/async-context.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import type { CronScheduledToolProjectionRequest } from "../exec-tool-target-pinning.js";
import type { AnyAgentTool } from "../tools/common.js";
import type { AgentHarnessHostCapabilities } from "./host-capability-types.js";

export type ReplyQueueInputAdapter = "human-and-question-permission" | "legacy-question-category";

const replyQueueInputAdapters = new WeakMap<object, ReplyQueueInputAdapter>();

const replyInputChannel = resolveGlobalSingleton(Symbol.for("openclaw.replyInputChannel"), () =>
  Symbol("replyInputChannel"),
);

export function bindReplyInputChannel(input: object, channel: string | undefined): void {
  Object.assign(input, { [replyInputChannel]: channel });
}

export function readReplyInputChannel(input: object): string | undefined {
  const channel: unknown = Reflect.get(input, replyInputChannel);
  return typeof channel === "string" ? channel : undefined;
}

const sharedGatewayOwnerSources = resolveGlobalSingleton(
  Symbol.for("openclaw.sharedGatewayOwnerSources"),
  () => new WeakSet<object>(),
);

export function bindSharedGatewayOwnerRunAuthority(authority: AdmittedRunOperatorAuthority): void {
  if (authority.source) {
    sharedGatewayOwnerSources.add(authority.source);
  }
}

export function isSharedGatewayOwnerRunAuthority(
  authority: AdmittedRunOperatorAuthority | undefined,
): boolean {
  return Boolean(
    authority?.profileId === GATEWAY_OWNER_PROFILE_ID &&
    authority.source &&
    sharedGatewayOwnerSources.has(authority.source),
  );
}

export function bindReplyQueueInputAdapter<T extends object>(
  owner: T,
  adapter: ReplyQueueInputAdapter,
): T {
  replyQueueInputAdapters.set(owner, adapter);
  return owner;
}

export function readReplyQueueInputAdapter(owner: object | undefined): ReplyQueueInputAdapter {
  return (owner && replyQueueInputAdapters.get(owner)) ?? "legacy-question-category";
}

export type AgentHarnessScheduledToolProjectionFactory = (
  sourceTool: AnyAgentTool,
  projection: CronScheduledToolProjectionRequest,
) => AnyAgentTool;

export type AgentHarnessTtsProvenanceTransfer = <T extends object>(
  toolResult: unknown,
  attemptResult: T,
  eligibleMediaUrls: readonly string[],
) => T;

export type PreparedQuestionCallerRead = {
  reads: readonly SessionEntryWorkerRead[];
  prepareCurrent: () => Promise<void>;
  assertLegacyCurrent?: () => void;
  assertPrepared: (reads: readonly PreparedSessionEntryWorkerRead[]) => void;
  retainCurrent: () => { assertCurrent: () => void; release: () => void };
};

export type QuestionInputAuthority = {
  kind: "run" | "source-bound";
  assertCurrent: () => void;
  prepareCurrent?: () => Promise<void>;
  toolAuthorityPreparation?: ReplyToolAuthorityPreparation;
};

type QuestionDispatchCapability = {
  assertCompatibilityCurrent: () => void;
  callerRead?: PreparedQuestionCallerRead;
};
type QuestionDispatchCallback = () => void | Promise<void>;
const questionDispatchCapabilities = new WeakMap<
  QuestionDispatchCallback,
  QuestionDispatchCapability
>();

function bindQuestionDispatchCapability(
  assertCurrent: () => void,
  capability: QuestionDispatchCapability,
  prepareCurrent?: () => Promise<void>,
): void {
  questionDispatchCapabilities.set(assertCurrent, capability);
  if (prepareCurrent) {
    questionDispatchCapabilities.set(prepareCurrent, capability);
  }
}

export function readQuestionDispatchCapability(assertCurrent?: QuestionDispatchCallback) {
  return assertCurrent ? questionDispatchCapabilities.get(assertCurrent) : undefined;
}

export function bindQuestionDispatchGuard(
  assertCurrent: () => void,
  authority: QuestionInputAuthority | undefined,
  refuse: (error: unknown) => never,
) {
  const prepareCurrent =
    authority?.prepareCurrent &&
    (async () => {
      try {
        assertCurrent();
        await authority?.prepareCurrent?.();
        assertCurrent();
      } catch (error) {
        refuse(error);
      }
    });
  const guard = (check: () => void) => {
    try {
      assertCurrent();
      check();
      assertCurrent();
    } catch (error) {
      refuse(error);
    }
  };
  const capability = readQuestionDispatchCapability(authority?.assertCurrent);
  const callerRead = capability?.callerRead;
  const assertCallerLegacyCurrent = callerRead?.assertLegacyCurrent;
  bindQuestionDispatchCapability(
    assertCurrent,
    {
      assertCompatibilityCurrent: () =>
        guard(capability?.assertCompatibilityCurrent ?? assertCurrent),
      callerRead: callerRead && {
        reads: callerRead.reads,
        prepareCurrent: prepareCurrent!,
        assertLegacyCurrent: assertCallerLegacyCurrent && (() => guard(assertCallerLegacyCurrent)),
        assertPrepared: (reads: Parameters<PreparedQuestionCallerRead["assertPrepared"]>[0]) =>
          guard(() => callerRead.assertPrepared(reads)),
        retainCurrent: () => {
          let retained: ReturnType<PreparedQuestionCallerRead["retainCurrent"]>;
          try {
            retained = callerRead.retainCurrent();
          } catch (error) {
            return refuse(error);
          }
          return {
            release: retained.release,
            assertCurrent: () => guard(retained.assertCurrent),
          };
        },
      },
    },
    prepareCurrent,
  );
  return prepareCurrent;
}

export function prepareQuestionGatewayDispatch(
  authority?: { version: 2 } & QuestionInputAuthority,
  inProcess = false,
) {
  const capability = readQuestionDispatchCapability(authority?.assertCurrent);
  return {
    assertDispatchCurrent: inProcess
      ? authority?.assertCurrent
      : (capability?.assertCompatibilityCurrent ?? authority?.assertCurrent),
    prepareDispatchCurrent: authority?.prepareCurrent,
  };
}

export type ReplyToolAuthorityContinuation = Readonly<{
  kind: "continuation";
  caller: Omit<ReplyToolAuthorityOverlay, "traceAuthorized" | "allowCollaborativeSteering">;
  config: OpenClawConfig;
  executionSelection: ReplyIncomingExecutionSelection;
}>;

export type ReplyToolAuthorityCaller =
  | ReplyToolAuthorityOverlay
  | ReplyToolAuthorityRequester
  | ReplyToolAuthorityContinuation;

export type ReplyToolAuthorityCallerBinding = {
  assertCurrent(): void;
  continuationKind?:
    | "verified-profile"
    | "shared-owner"
    | "owner-guidance"
    | "completion-requester";
  allowPendingUserInputAnswer?: false;
  joinObservation?: ReplyMessageJoinObservation;
  prepare(): Promise<PreparedQuestionCallerRead | undefined>;
};

type CallerBindingSelector = (
  caller: ReplyToolAuthorityCaller | undefined,
  fingerprint: string,
  route: ReplyToolAuthorityRoute | undefined,
  assertCurrent: () => void,
) => ReplyToolAuthorityCallerBinding | undefined;
const callerReadPreparers = new WeakMap<object, CallerBindingSelector>();

export type PreparedToolAuthorityRead = {
  reads: readonly SessionEntryWorkerRead[];
  assertPrepared: (reads: readonly PreparedSessionEntryWorkerRead[]) => void;
  assertLegacyCurrent: () => void;
  retainCurrent?: PreparedQuestionCallerRead["retainCurrent"];
};
const toolAuthorityReadScope = new AsyncContext<{
  reads: PreparedToolAuthorityRead[];
  complete: boolean;
}>(Symbol("toolAuthorityReads"));
const workerToolPreparations = new WeakMap<() => Promise<void>, { complete: boolean }>();

export function bindWorkerToolPreparation<
  T extends Pick<ReplyToolAuthorityPreparation, "prepareCurrent">,
>(
  preparation: T,
  dependencies: readonly Pick<ReplyToolAuthorityPreparation, "prepareCurrent">[] = [],
): T {
  workerToolPreparations.set(preparation.prepareCurrent, {
    complete: dependencies.every(
      (dependency) => workerToolPreparations.get(dependency.prepareCurrent)?.complete === true,
    ),
  });
  return preparation;
}

export function isToolAuthorityReadCaptureActive(): boolean {
  return toolAuthorityReadScope.getStore() !== undefined;
}

export function recordPreparedToolAuthorityRead(read: PreparedToolAuthorityRead): void {
  toolAuthorityReadScope.getStore()?.reads.push(read);
}

export async function capturePreparedToolAuthorityReads(
  preparation: ReplyToolAuthorityPreparation,
) {
  const metadata = workerToolPreparations.get(preparation.prepareCurrent);
  const scope: { reads: PreparedToolAuthorityRead[]; complete: boolean } = {
    reads: [],
    complete: metadata?.complete ?? false,
  };
  if (metadata) {
    await toolAuthorityReadScope.run(scope, preparation.prepareCurrent);
  } else {
    await preparation.prepareCurrent();
  }
  preparation.assertCurrent();
  return {
    reads: scope.reads,
    assertCompatibility:
      !scope.complete || !scope.reads.length ? preparation.compatAssertCurrent : undefined,
  };
}

export function bindReplyToolAuthorityCallerRead(
  projector: object,
  select: CallerBindingSelector,
): void {
  callerReadPreparers.set(projector, select);
}

export function captureReplyToolAuthorityCallerBinding(
  projector: object | undefined,
  caller: ReplyToolAuthorityCaller | undefined,
  fingerprint: string | undefined,
  route: ReplyToolAuthorityRoute | undefined,
  assertCurrent: () => void,
): ReplyToolAuthorityCallerBinding | undefined {
  assertCurrent();
  const selected =
    projector && fingerprint
      ? callerReadPreparers.get(projector)?.(caller, fingerprint, route, assertCurrent)
      : undefined;
  if (!selected) {
    const scope = toolAuthorityReadScope.getStore();
    if (scope) {
      scope.complete = false;
    }
    return undefined;
  }
  selected.assertCurrent();
  return {
    assertCurrent: () => selected.assertCurrent(),
    continuationKind: selected.continuationKind,
    allowPendingUserInputAnswer: selected.allowPendingUserInputAnswer,
    joinObservation: selected.joinObservation,
    prepare: async () => {
      selected.assertCurrent();
      try {
        const prepared = await selected.prepare();
        const scope = toolAuthorityReadScope.getStore();
        if (scope && !prepared) {
          scope.complete = false;
        }
        return prepared;
      } finally {
        selected.assertCurrent();
      }
    },
  };
}

export async function prepareReplyToolAuthorityCallerRead(
  projector: object | undefined,
  caller: ReplyToolAuthorityCaller | undefined,
  fingerprint: string | undefined,
  route: ReplyToolAuthorityRoute | undefined,
  assertCurrent: () => void,
) {
  return captureReplyToolAuthorityCallerBinding(
    projector,
    caller,
    fingerprint,
    route,
    assertCurrent,
  )?.prepare();
}

function assertQuestionCompatibilityCurrent(
  assertActive: () => void,
  callerRead: PreparedQuestionCallerRead | undefined,
  fallback: () => void,
) {
  assertActive();
  callerRead?.assertLegacyCurrent?.();
  const retained = callerRead?.retainCurrent();
  try {
    if (retained) {
      retained.assertCurrent();
    } else {
      warnPluginSdkDeprecation({
        family: "reply-tool-authority-sync-preparation",
        method: "question dispatcher authority.assertCurrent synchronous preparation",
        replacement: "await authority.assertCurrentAsync() before the final effect assertion",
      });
      fallback();
    }
  } finally {
    retained?.release();
  }
  assertActive();
}

export async function prepareQuestionInputAuthority(authority: QuestionInputAuthority) {
  const preparation = authority.toolAuthorityPreparation;
  if (!preparation) {
    return authority;
  }
  const assertActive = () => {
    authority.assertCurrent();
    preparation.assertCurrent();
  };
  assertActive();
  const captured = await capturePreparedToolAuthorityReads(preparation);
  assertActive();
  const supported =
    !captured.assertCompatibility &&
    captured.reads.length > 0 &&
    captured.reads.every((read) => read.retainCurrent);
  const assertLegacyReads = () => {
    for (const read of captured.reads) {
      read.assertLegacyCurrent();
    }
  };
  const prepareCurrent = async () => {
    assertActive();
    await preparation.prepareCurrent();
    if (!supported) {
      assertLegacyReads();
    }
    assertActive();
  };
  const callerRead: PreparedQuestionCallerRead | undefined = supported
    ? {
        reads: captured.reads.flatMap((read) => read.reads),
        prepareCurrent,
        assertLegacyCurrent: assertLegacyReads,
        assertPrepared: (reads) => {
          assertActive();
          let offset = 0;
          for (const read of captured.reads) {
            read.assertPrepared(reads.slice(offset, offset + read.reads.length));
            offset += read.reads.length;
          }
          assertActive();
        },
        retainCurrent: () => {
          const retained: ReturnType<PreparedQuestionCallerRead["retainCurrent"]>[] = [];
          const release = () => {
            const errors: unknown[] = [];
            for (const read of retained.toReversed()) {
              try {
                read.release();
              } catch (error) {
                errors.push(error);
              }
            }
            throwSqliteLifecycleErrors(errors, "Question authority reader release failed");
          };
          try {
            for (const read of captured.reads) {
              retained.push(read.retainCurrent!());
            }
            return {
              release,
              assertCurrent: () => {
                assertActive();
                retained.forEach((read) => read.assertCurrent());
                assertActive();
              },
            };
          } catch (error) {
            release();
            throw error;
          }
        },
      }
    : undefined;
  const assertCompatibilityCurrent = () =>
    assertQuestionCompatibilityCurrent(assertActive, callerRead, () => {
      preparation.compatAssertCurrent();
      assertLegacyReads();
    });
  const assertCurrent = supported
    ? assertActive
    : () => {
        assertActive();
        preparation.compatAssertCurrent();
        assertActive();
      };
  bindQuestionDispatchCapability(assertCurrent, { assertCompatibilityCurrent, callerRead });
  return { kind: authority.kind, assertCurrent, prepareCurrent };
}

export async function prepareQuestionCallerAuthority(
  authority: PreparedQuestionAnswerAuthority,
  caller: ReplyToolAuthorityOverlay,
  assertActive: () => void,
): Promise<QuestionInputAuthority> {
  assertActive();
  const callerRead = await authority.prepareCaller?.(caller);
  assertActive();
  const assertCompatibilityCurrent = () =>
    assertQuestionCompatibilityCurrent(assertActive, callerRead, () =>
      authority.assertCaller(caller),
    );
  const assertCurrent = callerRead ? assertActive : assertCompatibilityCurrent;
  bindQuestionDispatchCapability(assertCurrent, { assertCompatibilityCurrent, callerRead });
  return {
    kind: "source-bound",
    assertCurrent,
    prepareCurrent: async () => {
      assertActive();
      if (callerRead) {
        await callerRead.prepareCurrent();
      } else {
        authority.assertCaller(caller);
      }
      assertActive();
    },
  };
}

export type PreparedQuestionAnswerAuthority = Readonly<{
  sessionKey: string;
  requesterProfileId?: string;
  questionAnswerPrincipalKey?: string | null;
  assertActive: () => void;
  assertCaller: (caller: ReplyToolAuthorityOverlay) => void;
  prepareCaller?: (
    caller: ReplyToolAuthorityOverlay,
  ) => Promise<PreparedQuestionCallerRead | undefined>;
  admitTranscriptAnswer?: (recorder: UserTurnTranscriptRecorder | undefined) => void;
}>;

const questionAnswerScope = new AsyncContext<PreparedQuestionAnswerAuthority>(
  Symbol("questionAnswerAuthority"),
);
const questionAnswerCapabilities = new WeakMap<
  AgentHarnessHostCapabilities,
  PreparedQuestionAnswerAuthority
>();

export function createAgentQuestionAnswerAuthority(params: {
  sessionKey: string;
  requesterProfileId?: string;
  questionAnswerPrincipalKey?: string | null;
  fingerprint: string | undefined;
  project: (caller: ReplyToolAuthorityOverlay) => string | undefined;
  prepareCaller?: PreparedQuestionAnswerAuthority["prepareCaller"];
  assertActive: () => void;
  admitTranscriptAnswer?: PreparedQuestionAnswerAuthority["admitTranscriptAnswer"];
}): PreparedQuestionAnswerAuthority {
  return Object.freeze({
    sessionKey: params.sessionKey.trim(),
    requesterProfileId: params.requesterProfileId,
    questionAnswerPrincipalKey: params.questionAnswerPrincipalKey,
    assertActive: params.assertActive,
    admitTranscriptAnswer: params.admitTranscriptAnswer,
    prepareCaller: params.prepareCaller,
    assertCaller: (caller: ReplyToolAuthorityOverlay) => {
      params.assertActive();
      const projected = params.project(caller);
      params.assertActive();
      if (!params.fingerprint || projected !== params.fingerprint) {
        throw new Error("question answer caller policy does not match its creator");
      }
    },
  });
}

export function withAgentQuestionAnswerAuthority<T>(
  authority: PreparedQuestionAnswerAuthority | undefined,
  run: () => T,
): T {
  return questionAnswerScope.run(authority, run);
}

export function registerAgentHarnessQuestionAnswerAuthority(
  hostCapabilities: AgentHarnessHostCapabilities,
  authority: PreparedQuestionAnswerAuthority,
): void {
  questionAnswerCapabilities.set(hostCapabilities, authority);
}

export function resolveAgentQuestionAnswerAuthority(
  hostCapabilities?: AgentHarnessHostCapabilities,
): PreparedQuestionAnswerAuthority | undefined {
  return hostCapabilities
    ? questionAnswerCapabilities.get(hostCapabilities)
    : questionAnswerScope.getStore();
}

export function captureAgentQuestionAnswerAuthority(
  sessionKey: string,
): PreparedQuestionAnswerAuthority | undefined {
  const authority = questionAnswerScope.getStore();
  authority?.assertActive();
  if (authority && authority.sessionKey !== sessionKey.trim()) {
    throw new Error("question creator authority belongs to another session");
  }
  return authority;
}

export type NativeChildApprovalHost = Pick<
  AgentHarnessHostCapabilities,
  | "assertActive"
  | "prepareMutableFileApproval"
  | "runBeforeToolCall"
  | "requestApproval"
  | "waitForApproval"
>;

type RetainedBeforeToolCallRunner = Readonly<{
  assertActive: () => void;
  release: () => void;
  runBeforeToolCall: AgentHarnessHostCapabilities["runBeforeToolCall"];
  withApproval: <T>(
    signal: AbortSignal,
    run: (host: NativeChildApprovalHost) => Promise<T>,
  ) => Promise<T | undefined>;
}>;

const retainedBeforeToolCallRunners = new WeakMap<
  AgentHarnessHostCapabilities["runBeforeToolCall"],
  () => RetainedBeforeToolCallRunner | undefined
>();

export function retainBeforeToolCallForNativeHookRelay(
  runBeforeToolCall: AgentHarnessHostCapabilities["runBeforeToolCall"],
): RetainedBeforeToolCallRunner | undefined {
  return retainedBeforeToolCallRunners.get(runBeforeToolCall)?.();
}

export function registerAgentHarnessBeforeToolCallRetention(
  runBeforeToolCall: AgentHarnessHostCapabilities["runBeforeToolCall"],
  retain: () => RetainedBeforeToolCallRunner | undefined,
): void {
  retainedBeforeToolCallRunners.set(runBeforeToolCall, retain);
}

const scheduledToolProjectionCapabilities = new WeakMap<
  AgentHarnessHostCapabilities,
  Readonly<{
    ownerPluginId: string;
    create: AgentHarnessScheduledToolProjectionFactory;
  }>
>();
type RecordingClip = Parameters<
  NonNullable<import("../sessions/tools/read.js").ReadToolOptions["onReadAudio"]>
>[0];
const recordingReaders = new WeakMap<
  AgentHarnessHostCapabilities,
  { enabled: boolean; remaining: number; take: (marker: object) => RecordingClip | undefined }
>();

export function createHarnessRecordingReader(assertActive: () => void) {
  const clips = new WeakMap<object, RecordingClip>();
  const reader = {
    enabled: true,
    remaining: MAX_AUDIO_BYTES,
    take(marker: object) {
      assertActive();
      const clip = clips.get(marker);
      if (clip) {
        clips.delete(marker);
        reader.remaining += clip.data.length;
      }
      return clip;
    },
  };
  const capture = (clip: RecordingClip) => {
    assertActive();
    if (clip.data.length > reader.remaining) {
      return {
        type: "text" as const,
        text: "Audio omitted: recording limit reached. Read a shorter clip in a new turn.",
      };
    }
    reader.remaining -= clip.data.length;
    const marker = Object.freeze({
      type: "text" as const,
      text: `Audio file (${clip.mimeType}, ${clip.data.length} bytes). Audio omitted on replay; read the file again if needed.`,
    });
    clips.set(marker, clip);
    return marker;
  };
  return {
    capture: Object.assign(capture, {
      available: () => reader.enabled,
      remainingBytes: () => reader.remaining,
    }),
    bind(host: AgentHarnessHostCapabilities) {
      recordingReaders.set(host, reader);
    },
  };
}

export function resolveHarnessRecordingReader(host: AgentHarnessHostCapabilities) {
  return recordingReaders.get(host);
}

const ttsProvenanceTransferCapabilities = new WeakMap<
  AgentHarnessHostCapabilities,
  Readonly<{ ownerPluginId: string; transfer: AgentHarnessTtsProvenanceTransfer }>
>();

export function registerAgentHarnessScheduledToolProjectionCapability(params: {
  hostCapabilities: AgentHarnessHostCapabilities;
  ownerPluginId: string;
  create: AgentHarnessScheduledToolProjectionFactory;
}): void {
  scheduledToolProjectionCapabilities.set(params.hostCapabilities, {
    ownerPluginId: params.ownerPluginId,
    create: params.create,
  });
}

export function resolveAgentHarnessScheduledToolProjectionCapability(params: {
  hostCapabilities: AgentHarnessHostCapabilities;
  ownerPluginId: string;
}): AgentHarnessScheduledToolProjectionFactory | undefined {
  const capability = scheduledToolProjectionCapabilities.get(params.hostCapabilities);
  return capability?.ownerPluginId === params.ownerPluginId ? capability.create : undefined;
}

export function registerAgentHarnessTtsProvenanceTransferCapability(params: {
  hostCapabilities: AgentHarnessHostCapabilities;
  ownerPluginId: string;
  transfer: AgentHarnessTtsProvenanceTransfer;
}): void {
  ttsProvenanceTransferCapabilities.set(params.hostCapabilities, {
    ownerPluginId: params.ownerPluginId,
    transfer: params.transfer,
  });
}

export function resolveAgentHarnessTtsProvenanceTransferCapability(params: {
  hostCapabilities: AgentHarnessHostCapabilities;
  ownerPluginId: string;
}): AgentHarnessTtsProvenanceTransfer | undefined {
  const capability = ttsProvenanceTransferCapabilities.get(params.hostCapabilities);
  return capability?.ownerPluginId === params.ownerPluginId ? capability.transfer : undefined;
}

const bootstrapConnections = resolveGlobalSingleton(
  Symbol.for("openclaw.harness.bootstrapConnections"),
  () => new WeakMap<object, () => { source: string; id: string } | undefined>(),
);

/** Keep bootstrap source facts behind the issuing harness capability's lifetime. */
export function bindHarnessBootstrapConnection(
  capabilities: AgentHarnessHostCapabilities,
  read: () => { source: string; id: string } | undefined,
): void {
  bootstrapConnections.set(capabilities, read);
}

export function readHarnessBootstrapConnection(
  capabilities: AgentHarnessHostCapabilities | undefined,
): { source: string; id: string } | undefined {
  return capabilities && bootstrapConnections.get(capabilities)?.();
}
