import { randomBytes } from "node:crypto";
import type { QuestionWaitAnswerResult } from "../../../packages/gateway-protocol/src/schema/questions.js";
import {
  MessageInjectionRequesterMismatchError,
  withQuestionInputAssertion,
} from "../../auto-reply/reply/message-injection-authority.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ReplyToolAuthorityOverlay } from "../../sessions/session-controller.contracts.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import { log } from "../embedded-agent-runner/logger.js";
import { reserveMcpFormQuestion } from "../mcp-form-resource-context.js";
import { resolveRequesterPrincipalKey } from "../requester-origin.js";
import { getGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";
import {
  createQuestionPromptLifetime,
  isTerminalQuestionResolveError,
  readQuestionRejection,
  type GatewayQuestionCall,
} from "../tools/gateway-question-lifecycle.js";
import {
  buildAgentQuestionAnswers,
  buildAgentQuestionRequestQuestions,
  PreparedQuestionAnswerRefusedError,
  QuestionAnswerUnconfirmedError,
  QuestionDispatchRefusedError,
  QuestionDispatchUnsupportedError,
  refuseQuestionDispatch,
  prepareQuestionDispatchAuthority,
  resolveAgentQuestionGatewayCall,
  withQuestionDispatchAuthority,
  type AgentHarnessQuestionGatewayCall,
  type AgentQuestionDispatcher,
} from "./gateway-question-dispatch.js";
import {
  captureAgentQuestionAnswerAuthority,
  prepareQuestionCallerAuthority,
  type QuestionInputAuthority,
  bindQuestionDispatchGuard,
  resolveAgentQuestionAnswerAuthority,
  withAgentQuestionAnswerAuthority,
  type PreparedQuestionAnswerAuthority,
} from "./host-private-capabilities.js";
import {
  buildAgentHarnessUserInputAnswers,
  buildAskUserAnswers,
  deliverAgentHarnessQuestionPrompt,
  deliverAgentHarnessUserInputPrompt,
  parseAgentHarnessUserInput,
  type RunAgentHarnessGatewayQuestionParams,
} from "./user-input-bridge.js";
import type { AgentHarnessUserInputQuestion } from "./user-input-types.js";

const QUESTION_RPC_GRACE_MS = 10_000;

type PendingAgentGatewayQuestion = {
  kind: "gateway";
  questionId: string;
  sessionKey: string;
  runId?: string;
  answerAuthority?: PreparedQuestionAnswerAuthority;

  questions: readonly AgentHarnessUserInputQuestion[];
  gatewayCall: GatewayQuestionCall;
  supportsSourceBound: boolean;
  registration: Promise<unknown>;
  rejectRegistration: (error: unknown) => void;
  attachRegistration: (promise: Promise<unknown>) => void;
  answer?: Promise<QuestionWaitAnswerResult>;
  answerSettlement?: { resolutionId: string; ready: Promise<void> };
  cancelRequested: boolean;
  onCancel?: (resolvedBy: string) => void;
  isAskUser?: boolean;
  resolving: boolean;
};

type PendingAgentSecretInput = {
  kind: "secret";
  sessionKey: string;
  answerAuthority?: PreparedQuestionAnswerAuthority;
  resolving: boolean;
  settle: (text?: string) => boolean;
};

type PendingAgentQuestion = (PendingAgentGatewayQuestion | PendingAgentSecretInput) & {
  channelAnswerScope?: string;
};

const pendingAgentQuestions = resolveGlobalMap<string, PendingAgentQuestion>(
  Symbol.for("openclaw.pendingAgentQuestions"),
  (questions) => {
    const error = new Error("gateway lifecycle ended before question registration completed");
    for (const state of questions.values()) {
      if (state.kind === "gateway") {
        state.rejectRegistration(error);
      } else {
        state.settle();
      }
    }
    questions.clear();
  },
);

function reserveQuestionInput(state: PendingAgentQuestion, authority?: QuestionInputAuthority) {
  let refused = false;
  const refuse = (error: unknown): never => {
    refused = true;
    return refuseQuestionDispatch(error);
  };
  const assertCurrent = () => {
    try {
      withQuestionInputAssertion(() => authority?.assertCurrent());
      state.answerAuthority?.assertActive();
      if (pendingAgentQuestions.get(state.sessionKey) !== state) {
        throw new Error("pending question is no longer current");
      }
    } catch (error) {
      refuse(error);
    }
  };
  assertCurrent();
  if (
    state.kind === "gateway" &&
    authority?.kind === "source-bound" &&
    !state.supportsSourceBound
  ) {
    throw new QuestionDispatchUnsupportedError(
      "source-bound question input requires the default or a version 2 dispatcher",
    );
  }
  state.resolving = true;
  const prepareCurrent = bindQuestionDispatchGuard(assertCurrent, authority, refuse);
  return {
    assertCurrent,
    prepareCurrent,
    wasRefused: () => refused,
    extra:
      state.kind === "gateway"
        ? {
            dispatchAuthority: {
              version: 2 as const,
              kind: authority?.kind ?? ("run" as const),
              assertCurrent,
              prepareCurrent,
            },
          }
        : undefined,
    finish: (consumed: boolean) => {
      state.resolving = consumed;
      if (state.kind === "gateway" && !consumed) {
        state.cancelRequested = false;
      }
    },
  };
}

export function registerPendingAgentQuestion(params: {
  channelAnswerScope?: string;
  questionId: string;
  sessionKey: string;
  runId?: string;
  agentId?: string;
  questions: readonly AgentHarnessUserInputQuestion[];
  gatewayCall?: AgentHarnessQuestionGatewayCall | AgentQuestionDispatcher;
  answer?: Promise<QuestionWaitAnswerResult>;
  onCancel?: (resolvedBy: string) => void;
  isAskUser?: boolean;
}): {
  attachRegistration: (promise: Promise<unknown>) => void;
  setAnswer: (answer: Promise<QuestionWaitAnswerResult>) => Promise<QuestionWaitAnswerResult>;
  settleAnswer: (answer: QuestionWaitAnswerResult) => Promise<QuestionWaitAnswerResult>;
  isCancellationRequested: () => boolean;
  dispose: () => void;
} {
  const sessionKey = params.sessionKey.trim();
  const answerAuthority = captureAgentQuestionAnswerAuthority(sessionKey);
  const existing = pendingAgentQuestions.get(sessionKey);
  if (existing) {
    throw new Error(`session already has a pending agent input request: ${sessionKey}`);
  }
  const {
    promise: registration,
    resolve: resolveRegistration,
    reject: rejectRegistration,
  } = createDeferredCore<unknown>();
  void registration.catch(() => undefined);
  const state: PendingAgentQuestion = {
    kind: "gateway",
    ...params,
    sessionKey,
    answerAuthority,
    gatewayCall: resolveAgentQuestionGatewayCall(params.gatewayCall),
    supportsSourceBound: typeof params.gatewayCall !== "function",
    registration,
    rejectRegistration,
    attachRegistration: (promise) => {
      promise.then(resolveRegistration, rejectRegistration);
    },
    cancelRequested: false,
    resolving: false,
  };
  const releaseFormResources = reserveMcpFormQuestion({ ...params, sessionKey });
  pendingAgentQuestions.set(sessionKey, state);
  const settleAnswer = async (result: QuestionWaitAnswerResult) => {
    const settlement = state.answerSettlement;
    if (
      settlement &&
      result.status === "answered" &&
      result.resolutionId === settlement.resolutionId
    ) {
      await settlement.ready;
    }
    return result;
  };
  return {
    attachRegistration: state.attachRegistration,
    setAnswer: (answer) => {
      state.answer = answer;
      const settledAnswer = answer.then(settleAnswer);
      void settledAnswer.catch(() => undefined);
      return settledAnswer;
    },
    settleAnswer,
    isCancellationRequested: () => state.cancelRequested,
    dispose: () => {
      releaseFormResources();
      if (pendingAgentQuestions.get(sessionKey) === state) {
        pendingAgentQuestions.delete(sessionKey);
      }
    },
  };
}

export type ChannelQuestionCaller = Readonly<{
  channelId: string;
  accountId: string;
  senderId: string | null;
}>;

export async function authorizePendingAgentQuestionChannelAnswer(params: {
  cfg: OpenClawConfig;
  questionId: string;
  sessionKey?: string;
  caller: ChannelQuestionCaller;
}): Promise<boolean> {
  const state = params.sessionKey ? pendingAgentQuestions.get(params.sessionKey.trim()) : undefined;
  if (!state || state.kind !== "gateway" || state.questionId !== params.questionId) {
    return true;
  }
  const authority = state.answerAuthority;
  const principalKey = authority?.questionAnswerPrincipalKey;
  if (principalKey === undefined) {
    return true;
  }
  authority?.assertActive();
  const senderId = params.caller.senderId?.trim();
  if (!principalKey || !senderId) {
    return false;
  }
  const sender = { ...params.caller, senderId };
  const { prepareChannelSenderAdmission, decideChannelOwnerPrincipal } =
    await import("../../gateway/operator-admission.js");
  const admitted = await prepareChannelSenderAdmission(
    { ...sender, authentication: "verified" },
    () => params.cfg,
  );
  const operatorProfileId =
    decideChannelOwnerPrincipal(params.cfg, sender)?.profileId ??
    (admitted.operatorAuthority?.state === "linked"
      ? admitted.operatorAuthority.operatorProfile.profileId
      : undefined);
  authority?.assertActive();
  return (
    pendingAgentQuestions.get(state.sessionKey) === state &&
    principalKey ===
      resolveRequesterPrincipalKey({
        messageProvider: sender.channelId,
        accountId: sender.accountId,
        senderId,
        operatorProfileId,
      })
  );
}

export async function claimPendingAgentQuestionAnswerFromCaller(params: {
  sessionKey?: string;
  text: string;
  persist?: () => Promise<void>;
  sourceRecorder?: UserTurnTranscriptRecorder;
  caller: ReplyToolAuthorityOverlay;
  assertSourceCurrent: () => void;
  onAnswerProcessed?: () => void;
}): Promise<boolean | "requester-mismatch"> {
  const state = params.sessionKey ? pendingAgentQuestions.get(params.sessionKey.trim()) : undefined;
  if (!state || state.resolving) {
    return false;
  }
  const assertActive = () => {
    params.assertSourceCurrent();
    state.answerAuthority?.assertActive();
    if (!state.answerAuthority) {
      throw new QuestionDispatchRefusedError("pending question has no prepared creator authority");
    }
    if (pendingAgentQuestions.get(state.sessionKey) !== state) {
      throw new QuestionDispatchRefusedError("pending question is no longer current");
    }
  };
  let authority: QuestionInputAuthority;
  try {
    authority = await prepareQuestionCallerAuthority(
      state.answerAuthority!,
      params.caller,
      assertActive,
    );
  } catch (error) {
    if (error instanceof MessageInjectionRequesterMismatchError) {
      try {
        assertActive();
      } catch (stale) {
        return refuseQuestionDispatch(stale);
      }
      return "requester-mismatch";
    }
    return refuseQuestionDispatch(error);
  }
  const { sessionKey, text, persist, sourceRecorder, onAnswerProcessed } = params;
  return claimQuestionAnswer(
    { sessionKey, text, persist, sourceRecorder, authority },
    { onAnswerProcessed },
  );
}

export async function claimPendingAgentQuestionAnswer(params: {
  channelAnswerScope?: string;
  sessionKey?: string;
  text: string;
  persist?: () => Promise<void>;
  sourceRecorder?: UserTurnTranscriptRecorder;
  authority?: QuestionInputAuthority;
}): Promise<boolean> {
  return claimQuestionAnswer(params);
}

function readClaimableQuestion(key: string | undefined) {
  const state = key ? pendingAgentQuestions.get(key) : undefined;
  return state && !state.resolving && !(state.kind === "gateway" && state.cancelRequested)
    ? state
    : undefined;
}

export function capturePendingChannelQuestion(sessionKey: string, scope: string) {
  const key = sessionKey.trim();
  const captured = readClaimableQuestion(key);
  if (captured?.channelAnswerScope !== scope) {
    return undefined;
  }
  return (
    params: Omit<
      Parameters<typeof claimPreparedPendingAgentQuestionAnswer>[0],
      "sessionKey" | "channelAnswerScope"
    >,
    assertCurrent: () => Promise<void>,
    settleBeforeCreator?: () => void,
  ) =>
    pendingAgentQuestions.get(key) === captured &&
    claimQuestionAnswer(
      { ...params, sessionKey: key, channelAnswerScope: scope },
      {
        assertPreparedCurrent: assertCurrent,
        onAnswerProcessed: settleBeforeCreator,
        onSourcePersistenceFailed: settleBeforeCreator,
      },
    );
}

export async function claimPreparedPendingAgentQuestionAnswer(
  params: Parameters<typeof claimPendingAgentQuestionAnswer>[0],
  assertPreparedCurrent: () => Promise<void>,
): Promise<boolean> {
  return claimQuestionAnswer(params, { assertPreparedCurrent });
}

async function claimQuestionAnswer(
  params: Parameters<typeof claimPendingAgentQuestionAnswer>[0],
  options: {
    onAnswerProcessed?: () => void;
    assertPreparedCurrent?: () => Promise<void>;
    onSourcePersistenceFailed?: () => void;
  } = {},
): Promise<boolean> {
  const sessionKey = params.sessionKey?.trim();
  const state = readClaimableQuestion(sessionKey);
  if (
    !state ||
    (state.channelAnswerScope !== undefined &&
      state.channelAnswerScope !== params.channelAnswerScope)
  ) {
    return false;
  }
  let authority = params.authority;
  if (authority?.toolAuthorityPreparation || authority?.prepareCurrent) {
    authority = await prepareQuestionDispatchAuthority(authority);
  }
  if (readClaimableQuestion(sessionKey) !== state) {
    return false;
  }
  withQuestionInputAssertion(() => authority?.assertCurrent());
  const sourceRecorder = params.sourceRecorder;
  const stagedSource = sourceRecorder?.getPendingInputMessage?.() !== undefined;
  const reservation = reserveQuestionInput(state, authority);
  let consumed = false;
  let retainReservation = false;
  try {
    if (state.kind === "gateway" && !state.answer) {
      try {
        await state.registration;
      } catch {
        return false;
      }
      if (pendingAgentQuestions.get(state.sessionKey) !== state) {
        return false;
      }
    }
    if (reservation.prepareCurrent) {
      await reservation.prepareCurrent();
    }
    reservation.assertCurrent();
    if (state.kind !== "secret" || stagedSource) {
      try {
        if (sourceRecorder) {
          await sourceRecorder.persistApproved();
          if (stagedSource && !sourceRecorder.hasPersisted()) {
            throw new Error("staged question source was not committed");
          }
        } else {
          await params.persist?.();
        }
      } catch (error) {
        options.onSourcePersistenceFailed?.();
        if (stagedSource) {
          throw new QuestionDispatchRefusedError("Question answer source was not persisted", {
            cause: error,
          });
        }
        throw error;
      }
    }
    if (options.assertPreparedCurrent) {
      try {
        await options.assertPreparedCurrent();
        reservation.assertCurrent();
      } catch (error) {
        throw new PreparedQuestionAnswerRefusedError(error);
      }
    }
    reservation.assertCurrent();
    if (state.kind === "secret") {
      consumed = await withQuestionDispatchAuthority(reservation, () => state.settle(params.text));
      return consumed;
    }
    state.answerAuthority?.admitTranscriptAnswer?.(sourceRecorder);
    const parseAnswers = state.isAskUser ? buildAskUserAnswers : parseAgentHarnessUserInput;
    const parsed = parseAnswers(state.questions, params.text);
    const answers = buildAgentQuestionAnswers(parsed);
    const resolutionId = randomBytes(16).toString("hex");
    const markRunId = parsed.usedWholeText ? state.runId : undefined;
    const settlement =
      markRunId && sourceRecorder?.confirmSteerTargetRunIdForPersistence
        ? createDeferredCore()
        : undefined;
    if (settlement) {
      state.answerSettlement = { resolutionId, ready: settlement.promise };
    }
    try {
      try {
        await state.gatewayCall(
          "question.resolve",
          {},
          { id: state.questionId, answers, resolvedBy: "plain-text", resolutionId },
          ...(reservation.extra ? ([reservation.extra] as const) : []),
        );
        consumed = true;
      } catch (error) {
        if (reservation.wasRefused()) {
          throw error;
        }
        if (isTerminalQuestionResolveError(error)) {
          retainReservation = true;
          return false;
        }
        const rejection = readQuestionRejection(error);
        if (rejection?.code === "INVALID_REQUEST" || rejection?.code === "FORBIDDEN") {
          if (
            rejection.code === "INVALID_REQUEST" &&
            rejection.reason === "QUESTION_INVALID_ANSWER"
          ) {
            options.onAnswerProcessed?.();
          }
          throw error;
        }
        const answer = await state.answer?.catch(() => undefined);
        retainReservation = true;
        if (
          !answer ||
          answer.status === "pending" ||
          (answer.status === "answered" && answer.resolutionId === undefined)
        ) {
          throw new QuestionAnswerUnconfirmedError(error);
        }
        consumed = answer.status === "answered" && answer.resolutionId === resolutionId;
      }
      if (consumed) {
        if (markRunId) {
          await sourceRecorder?.confirmSteerTargetRunIdForPersistence?.(markRunId);
        }
        options.onAnswerProcessed?.();
      }
      return consumed;
    } finally {
      state.answerSettlement = undefined;
      settlement?.resolve();
    }
  } finally {
    reservation.finish(consumed || retainReservation);
  }
}

export async function cancelPendingAgentQuestionForSession(params: {
  sessionKey?: string;
  resolvedBy: string;
  authority?: QuestionInputAuthority;
}): Promise<boolean> {
  const sessionKey = params.sessionKey?.trim();
  const state = sessionKey ? pendingAgentQuestions.get(sessionKey) : undefined;
  if (!state || state.resolving) {
    return false;
  }
  let authority = params.authority;
  if (authority?.toolAuthorityPreparation || authority?.prepareCurrent) {
    authority = await prepareQuestionDispatchAuthority(authority);
  }
  if (pendingAgentQuestions.get(state.sessionKey) !== state || state.resolving) {
    return false;
  }
  const reservation = reserveQuestionInput(state, authority);
  const sourceBound = params.authority?.kind === "source-bound";
  let consumed = false;
  try {
    if (state.kind === "secret") {
      consumed = await withQuestionDispatchAuthority(reservation, () => state.settle());
      return consumed;
    }
    state.cancelRequested = !sourceBound;
    if (sourceBound && !state.answer) {
      try {
        await state.registration;
      } catch {
        return false;
      }
    }
    if (reservation.prepareCurrent) {
      await reservation.prepareCurrent();
    }
    reservation.assertCurrent();
    try {
      await state.gatewayCall(
        "question.resolve",
        { timeoutMs: QUESTION_RPC_GRACE_MS },
        { id: state.questionId, cancel: true, resolvedBy: params.resolvedBy },
        ...(reservation.extra ? ([reservation.extra] as const) : []),
      );
    } catch (error) {
      if (reservation.wasRefused() || !isTerminalQuestionResolveError(error)) {
        throw error;
      }
    }
    consumed = true;
    state.onCancel?.(params.resolvedBy);
    return true;
  } finally {
    reservation.finish(consumed);
  }
}

function runAgentHarnessSecretInput(
  params: RunAgentHarnessGatewayQuestionParams,
): Promise<string | undefined> {
  params.signal?.throwIfAborted();
  const sessionKey = params.sessionKey.trim();
  const answerAuthority = captureAgentQuestionAnswerAuthority(sessionKey);
  if (!sessionKey) {
    throw new Error("secret input requires a session key");
  }
  if (pendingAgentQuestions.has(sessionKey)) {
    throw new Error(`session already has a pending agent input request: ${sessionKey}`);
  }
  return new Promise((resolve) => {
    const finish = (text?: string): boolean => {
      if (pendingAgentQuestions.get(sessionKey) !== state) {
        return false;
      }
      pendingAgentQuestions.delete(sessionKey);
      clearTimeout(timeout);
      params.signal?.removeEventListener("abort", onAbort);
      resolve(text);
      return true;
    };
    const onAbort = () => finish();
    const timeout = setTimeout(onAbort, params.timeoutMs);
    timeout.unref();
    const state: PendingAgentQuestion = {
      channelAnswerScope: params.delivery.channelAnswerScope,
      kind: "secret",
      sessionKey,
      answerAuthority,
      resolving: false,
      settle: finish,
    };
    pendingAgentQuestions.set(sessionKey, state);
    params.signal?.addEventListener("abort", onAbort, { once: true });
    if (params.signal?.aborted) {
      onAbort();
      return;
    }
    void deliverAgentHarnessUserInputPrompt(
      params.delivery,
      params.questions,
      params.promptOptions,
    ).catch(() => {
      if (finish()) {
        log.warn("Secret input prompt delivery failed; the pending input request was cancelled.");
      }
    });
  });
}

export async function runAgentHarnessGatewayQuestion(
  params: RunAgentHarnessGatewayQuestionParams,
): Promise<QuestionWaitAnswerResult> {
  const authority = resolveAgentQuestionAnswerAuthority(params.delivery.hostCapabilities);
  return await withAgentQuestionAnswerAuthority(authority, () =>
    runScopedAgentHarnessQuestion(params),
  );
}

async function runScopedAgentHarnessQuestion(
  params: RunAgentHarnessGatewayQuestionParams,
): Promise<QuestionWaitAnswerResult> {
  if (params.questions.some((question) => question.isSecret)) {
    const text = await runAgentHarnessSecretInput(params);
    if (text === undefined) {
      return { status: "cancelled" };
    }
    const parsed = buildAgentHarnessUserInputAnswers(params.questions, text);
    return {
      status: "answered",
      answers: buildAgentQuestionAnswers(parsed),
    };
  }
  const gatewayCall = resolveAgentQuestionGatewayCall(params.gatewayCall);
  const questionId = params.questionId ?? `ask_${randomBytes(16).toString("hex")}`;
  const questions = buildAgentQuestionRequestQuestions(params.questions);
  const watchdogAttempt = getGatewayToolCallerIdentity()?.watchdogAttempt;
  let watchdogWait: ReturnType<NonNullable<typeof watchdogAttempt>["beginWait"]> | undefined;
  params.signal?.throwIfAborted();
  using prompt = createQuestionPromptLifetime(params.signal);
  const claim = registerPendingAgentQuestion({
    channelAnswerScope: params.delivery.channelAnswerScope,
    questionId,
    sessionKey: params.sessionKey,
    runId: params.runId,
    agentId: params.agentId,
    questions: params.questions,
    gatewayCall: params.gatewayCall,
    onCancel: prompt.close,
  });
  const registration = Promise.resolve().then(
    () =>
      gatewayCall(
        "question.request",
        {},
        {
          id: questionId,
          ...(params.promptOptions?.message ? { message: params.promptOptions.message } : {}),
          questions,
          sessionKey: params.sessionKey,
          ...(params.agentId ? { agentId: params.agentId } : {}),
          ...(params.runId ? { runId: params.runId } : {}),
          timeoutMs: params.timeoutMs,
        },
        params.signal ? { signal: params.signal } : undefined,
      ) as Promise<{ id?: unknown; expiresAtMs?: number }>,
  );
  claim.attachRegistration(registration);
  const cancel = async (resolvedBy: string): Promise<QuestionWaitAnswerResult | undefined> => {
    prompt.close();
    try {
      const result = (await gatewayCall(
        "question.resolve",
        { timeoutMs: QUESTION_RPC_GRACE_MS },
        { id: questionId, cancel: true, resolvedBy },
      )) as QuestionWaitAnswerResult;
      return await claim.settleAnswer(result);
    } catch (error) {
      if (!isTerminalQuestionResolveError(error)) {
        throw error;
      }
      try {
        const result = (await gatewayCall(
          "question.waitAnswer",
          { timeoutMs: QUESTION_RPC_GRACE_MS },
          { id: questionId, timeoutMs: 1_000, includeResolutionId: true },
        )) as QuestionWaitAnswerResult;
        return result.status === "answered" ? await claim.settleAnswer(result) : undefined;
      } catch {
        return undefined;
      }
    }
  };
  const onAbort = () => {
    prompt.close();
    claim.dispose();
    void cancel("run-abort").catch(() => undefined);
  };

  try {
    params.signal?.addEventListener("abort", onAbort, { once: true });
    if (params.signal?.aborted) {
      onAbort();
      params.signal.throwIfAborted();
    }
    const request = await registration;
    if (request.id !== questionId) {
      throw new Error("question.request returned an unexpected question id");
    }
    if (claim.isCancellationRequested() || params.signal?.aborted) {
      const terminal = await cancel(params.signal?.aborted ? "run-abort" : "superseded-input");
      if (terminal?.status === "answered") {
        return terminal;
      }
      return { status: "cancelled" };
    }
    watchdogWait = watchdogAttempt?.beginWait({
      kind: "human_question",
      deadlineAtMs: request.expiresAtMs,
      isCurrent: () => {
        params.signal?.throwIfAborted();
        return !claim.isCancellationRequested();
      },
    });
    const answer = claim.setAnswer(
      gatewayCall(
        "question.waitAnswer",
        { timeoutMs: params.timeoutMs + QUESTION_RPC_GRACE_MS },
        { id: questionId, timeoutMs: params.timeoutMs, includeResolutionId: true },
        params.signal ? { signal: params.signal } : undefined,
      ).finally(prompt.close) as Promise<QuestionWaitAnswerResult>,
    );
    const answerOutcome = answer.then((result) => ({ kind: "answer" as const, result }));
    const finishAnswer = async (result: QuestionWaitAnswerResult) => {
      const terminal =
        result.status === "pending"
          ? ((await cancel("wait-timeout")) ?? ({ status: "cancelled" } as const))
          : result;
      if (terminal.status === "answered") {
        watchdogAttempt?.progress("semantic", "human_input:resolved");
      }
      return terminal.status === "answered"
        ? { status: terminal.status, answers: terminal.answers }
        : terminal;
    };
    const delivery = deliverAgentHarnessQuestionPrompt(
      params.delivery,
      questionId,
      params.questions,
      params.promptOptions,
      prompt.signal,
    );
    const deliveryOutcome = delivery.then(
      () => ({ kind: "delivery" as const }),
      (error: unknown) => ({ kind: "delivery-error" as const, error }),
    );
    const first = await Promise.race([answerOutcome, deliveryOutcome]);
    if (first.kind === "answer") {
      return await finishAnswer(first.result);
    }
    if (first.kind === "delivery-error") {
      const terminal = await cancel("prompt-delivery-failed");
      if (terminal?.status === "answered") {
        return terminal;
      }
      throw new Error("harness question prompt delivery failed", { cause: first.error });
    }
    return await finishAnswer(await answer);
  } catch (error) {
    try {
      const terminal = await cancel(params.signal?.aborted ? "run-abort" : "harness-error");
      if (terminal?.status === "answered") {
        return terminal;
      }
    } catch {}
    if (params.signal?.aborted) {
      return { status: "cancelled" };
    }
    throw error;
  } finally {
    watchdogWait?.close();
    params.signal?.removeEventListener("abort", onAbort);
    claim.dispose();
  }
}
