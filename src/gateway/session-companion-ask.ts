import type { SessionCompanionExchange } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { SESSION_COMPANION_MAX_MS } from "../../packages/gateway-protocol/src/session-companion-contract.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { listReadOnlyCoreToolIds } from "../agents/core-tool-facts.js";
import { isTimeoutError } from "../agents/failover/error.js";
import { isAgentHarnessPreflightError } from "../agents/harness/errors.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.js";
import { selectBySessionId } from "../config/sessions/session-entry-view.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveChatAttachmentMaxBytes } from "./chat-attachment-policy.js";
import { parseMessageWithAttachments, type ChatAttachment } from "./chat-attachments.js";
import { SessionCompanionAskError } from "./session-companion-errors.js";
import {
  boundSessionCompanionAnswer,
  sessionCompanionThreadKey,
  trimSessionCompanionExchanges,
  type SessionCompanionThread,
} from "./session-companion-state.js";
import { SessionMutationAuthorizationChangedError } from "./session-mutation-authorization-error.js";

const companionLog = createSubsystemLogger("gateway/session-companion");

type SessionCompanionCancellation = "explicit-reset" | "stopped" | "revoked" | "timeout";

// Each question prepares a billable fork, so bound them per Gateway and per connection.
const MAX_CONCURRENT_ASKS = 6;
const ASK_RATE_WINDOW_MS = 60_000;
const MAX_ASKS_PER_RATE_WINDOW = 12;
const MAX_ASKS_PER_CONNECTION_RATE_WINDOW = 4;

/**
 * Side chat questions run as read-only forks of the session, like /btw: the session's model,
 * system prompt, tools and history, so the parent's prompt cache serves them. Earlier exchanges of
 * this person's side thread and any selected text ride in the appended question.
 */
function formatSessionCompanionQuestion(params: {
  question: string;
  exchanges: readonly SessionCompanionExchange[];
  selectionContext?: string;
}): string {
  const history = params.exchanges.flatMap(({ question, answer }) => [
    `Q: ${question}`,
    `A: ${answer}`,
  ]);
  const selection = params.selectionContext?.trim();
  return [
    ...(history.length
      ? [
          "Earlier questions in this side chat (reference only):",
          "<side_chat_history>",
          ...history,
          "</side_chat_history>",
          "",
        ]
      : []),
    ...(selection
      ? [
          "Text the user selected in the conversation (reference only):",
          "<selection>",
          selection,
          "</selection>",
          "",
        ]
      : []),
    params.question,
  ].join("\n");
}

// Loaded on first use so Gateway startup does not pull in the agent runner. One shared
// load also covers an ask stopped before its load settled.
let sideForkLoad: Promise<typeof import("../agents/session-side-fork.js")> | undefined;
const loadSideFork = () => (sideForkLoad ??= import("../agents/session-side-fork.js"));

export function createSessionCompanionAskRuntime(params: {
  getConfig: () => OpenClawConfig;
  threads: Map<string, SessionCompanionThread>;
  now: () => number;
}) {
  const active = new Map<
    string,
    { askId?: string; controller: AbortController; cancellation?: SessionCompanionCancellation }
  >();
  const admissions: { connId: string; admittedAt: number }[] = [];

  const ask = async (request: {
    agentId: string;
    sessionKey: string;
    storePath: string;
    /** Read after the ask registers, so Stop and the deadline cover a stalled read. */
    readEntry: () => Promise<SessionEntry | undefined>;
    question: string;
    askId?: string;
    selectionContext?: string;
    attachments?: ChatAttachment[];
    /** Resolves an explicit model override after the ask registers (it may load the catalog). */
    resolveModel?: () => Promise<{ provider: string; model: string }>;
    ownerId: string;
    connId: string;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    requesterOrigin?: RequesterOrigin;
    /** Viewers and invited participants get conversation-only answers; see companionAllowsTools. */
    readOnlyViewer: boolean;
    modelSupportsImages: (model: { provider: string; model: string }) => Promise<boolean>;
    assertSourceCurrent: () => void;
    assertInputCurrent?: () => void;
    signal?: AbortSignal;
  }): Promise<{ answer: string; ts: number }> => {
    const { agentId, sessionKey } = request;
    const question = request.question.trim();
    const threadKey = sessionCompanionThreadKey(sessionKey, agentId, request.ownerId);
    if (active.has(threadKey)) {
      throw new SessionCompanionAskError("busy", "Side chat is answering another question.");
    }
    const admittedAt = params.now();
    while ((admissions[0]?.admittedAt ?? admittedAt) <= admittedAt - ASK_RATE_WINDOW_MS) {
      admissions.shift();
    }
    const connectionAdmissions = admissions.filter(({ connId }) => connId === request.connId);
    const retryAfter = (oldest: number | undefined) =>
      Math.max(1, (oldest ?? admittedAt) + ASK_RATE_WINDOW_MS - admittedAt);
    const retryAfterMs = Math.max(
      active.size >= MAX_CONCURRENT_ASKS ? ASK_RATE_WINDOW_MS : 0,
      admissions.length >= MAX_ASKS_PER_RATE_WINDOW ? retryAfter(admissions[0]?.admittedAt) : 0,
      connectionAdmissions.length >= MAX_ASKS_PER_CONNECTION_RATE_WINDOW
        ? retryAfter(connectionAdmissions[0]?.admittedAt)
        : 0,
    );
    if (retryAfterMs > 0) {
      throw new SessionCompanionAskError(
        "rate-limited",
        "Side chat has reached its question limit. Try again shortly.",
        retryAfterMs,
      );
    }
    admissions.push({ connId: request.connId, admittedAt });
    const controller = new AbortController();
    const run: {
      askId?: string;
      controller: AbortController;
      cancellation?: SessionCompanionCancellation;
    } = { askId: request.askId, controller };
    active.set(threadKey, run);
    const signal = AbortSignal.any(
      [controller.signal, request.signal, request.operatorAuthority?.signal].filter(
        (candidate): candidate is AbortSignal => candidate !== undefined,
      ),
    );
    const timeout = setTimeout(() => {
      run.cancellation ??= "timeout";
      controller.abort();
    }, SESSION_COMPANION_MAX_MS);
    const sideForkModule = loadSideFork();
    let sideFork: Awaited<typeof sideForkModule> | undefined;
    try {
      const entry = await racePromiseWithAbortSignal(request.readEntry(), signal);
      if (!entry?.sessionId) {
        throw new SessionCompanionAskError(
          "session-missing",
          "The selected session is no longer available.",
        );
      }
      const sessionId = entry.sessionId;
      sideFork = await racePromiseWithAbortSignal(sideForkModule, signal);
      let thread = selectBySessionId(params.threads.get(threadKey), sessionId);
      if (!thread) {
        thread = { sessionId, exchanges: [], lastUsedAt: params.now() };
        params.threads.set(threadKey, thread);
      }
      const cfg = params.getConfig();
      const assertCurrent = () => {
        signal.throwIfAborted();
        request.assertSourceCurrent();
        request.assertInputCurrent?.();
      };
      const input = await parseMessageWithAttachments(question, request.attachments, {
        maxBytes: resolveChatAttachmentMaxBytes(cfg),
        acceptNonImage: false,
        imageStorage: "inline",
        signal,
        assertCurrent,
      });
      const model = request.resolveModel
        ? await racePromiseWithAbortSignal(request.resolveModel(), signal)
        : resolveSessionModelRef(cfg, entry, agentId);
      if (!model) {
        throw new SessionCompanionAskError(
          "model-unavailable",
          "This session has no model. Choose one in the Side chat model picker.",
        );
      }
      // The asker's role can forbid the session's model or the override; retrying would not help.
      if (request.operatorAuthority?.modelPolicy?.allows(model) === false) {
        throw new SessionCompanionAskError(
          "model-unavailable",
          "Your role can't use this model. Choose an allowed model in the Side chat model picker.",
        );
      }
      const sideQuestion = formatSessionCompanionQuestion({
        question,
        exchanges: thread.exchanges,
        selectionContext: request.selectionContext,
      });
      // The fork would silently drop images on a text-only model, so refuse before it runs.
      // Same decision chat.send uses; Stop and the timeout must not wait on a slow catalog.
      if (
        input.images.length &&
        !(await racePromiseWithAbortSignal(request.modelSupportsImages(model), signal))
      ) {
        throw new SessionCompanionAskError(
          "image-input-unsupported",
          "This model can't read images. Choose an image-capable model in the Side chat model picker.",
        );
      }
      assertCurrent();
      // Stop and the timeout must settle even when the fork stalls before it watches the signal
      // (for example while acquiring the prepared runtime); a late answer is then dropped.
      const result = await racePromiseWithAbortSignal(
        sideFork.runSessionSideFork({
          owner: "side-chat",
          concurrentOwner: true,
          readOnly: true,
          ...(request.resolveModel ? { explicitModel: true } : {}),
          prompt: { sideQuestion },
          question: sideQuestion,
          tools: [],
          optionalTools: request.readOnlyViewer ? [] : listReadOnlyCoreToolIds(),
          requester: {
            senderIsOwner: request.operatorAuthority?.grant.owner === true,
            messageProvider: request.requesterOrigin?.messageProvider ?? undefined,
            requesterOrigin: request.requesterOrigin,
          },
          cfg,
          agentId,
          agentDir: resolveAgentDir(cfg, agentId),
          provider: model.provider,
          model: model.model,
          ...(input.images.length ? { images: input.images } : {}),
          sessionEntry: entry,
          sessionKey,
          storePath: request.storePath,
          isNewSession: false,
          resolvedThinkLevel: normalizeThinkLevel(entry.thinkingLevel),
          resolvedReasoningLevel: "off",
          allowGatewaySubagentBinding: true,
          assertCurrent,
          operatorAuthority: request.operatorAuthority,
          opts: { abortSignal: signal, timeoutOverrideMs: SESSION_COMPANION_MAX_MS },
        }),
        signal,
      );
      assertCurrent();
      if (params.threads.get(threadKey) !== thread) {
        throw new SessionCompanionAskError(
          "context-unavailable",
          "The selected session changed before Side chat could answer.",
        );
      }
      const ts = params.now();
      const answer = boundSessionCompanionAnswer(result.text, question);
      thread.exchanges.push({ question, answer, ts });
      trimSessionCompanionExchanges(thread.exchanges);
      thread.lastUsedAt = ts;
      return { answer, ts };
    } catch (error) {
      if (
        error instanceof SessionCompanionAskError ||
        error instanceof SessionMutationAuthorizationChangedError
      ) {
        throw error;
      }
      if (run.cancellation === "stopped") {
        throw new SessionCompanionAskError("stopped", "Side chat answer stopped.");
      }
      if (run.cancellation === "timeout" || (!run.cancellation && isTimeoutError(error))) {
        throw new SessionCompanionAskError("timeout", "Side chat timed out. Try again.");
      }
      if (run.cancellation === "revoked") {
        throw new SessionCompanionAskError(
          "context-unavailable",
          "The selected session changed before Side chat could answer.",
        );
      }
      if (sideFork && error instanceof sideFork.SideQuestionUnavailableError) {
        if (error.reason === "context-limit") {
          throw new SessionCompanionAskError("context-unavailable", error.message);
        }
        throw new SessionCompanionAskError(
          error.reason === "no-context"
            ? "context-unavailable"
            : error.reason === "empty-answer"
              ? "unavailable"
              : "model-unavailable",
          error.reason === "no-context"
            ? "Nothing in this session is saved yet. Send a message first, then ask again."
            : error.reason === "empty-answer"
              ? "Side chat produced no answer. Try again."
              : "This session's model can't answer side questions. Choose another model in the Side chat model picker.",
        );
      }
      companionLog.warn("session companion ask failed", { sessionKey, error });
      if (!run.cancellation && isAgentHarnessPreflightError(error) && error.userMessage) {
        throw new SessionCompanionAskError("unavailable", error.userMessage);
      }
      throw new SessionCompanionAskError(
        "unavailable",
        run.cancellation === "explicit-reset"
          ? "The Side chat request was cancelled."
          : "Side chat could not answer right now.",
      );
    } finally {
      clearTimeout(timeout);
      if (active.get(threadKey) === run) {
        active.delete(threadKey);
      }
    }
  };

  return {
    ask,
    activeKeys: () => active.keys(),
    /** Stops the running question of a thread; `stopped` only matches the named ask. */
    cancel(
      threadKey: string,
      cancellation: Exclude<SessionCompanionCancellation, "timeout">,
      askId?: string,
    ) {
      const run = active.get(threadKey);
      if (!run || (cancellation === "stopped" && run.askId !== askId)) {
        return false;
      }
      run.cancellation ??= cancellation;
      run.controller.abort();
      return run.cancellation === cancellation;
    },
    dispose() {
      for (const run of active.values()) {
        run.cancellation ??= "explicit-reset";
        run.controller.abort();
      }
      active.clear();
    },
  };
}
