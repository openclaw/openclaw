import type { SessionCompanionExchange } from "../../packages/gateway-protocol/src/schema/sessions.js";
import { SESSION_COMPANION_MAX_MS } from "../../packages/gateway-protocol/src/session-companion-contract.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { listReadOnlyCoreToolIds } from "../agents/core-tool-facts.js";
import { isTimeoutError } from "../agents/failover/error.js";
import { resolveSessionModelRef } from "../agents/session-model-ref.js";
import { normalizeThinkLevel } from "../auto-reply/thinking.js";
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

export function createSessionCompanionAskRuntime(params: {
  getConfig: () => OpenClawConfig;
  threads: Map<string, SessionCompanionThread>;
  now: () => number;
}) {
  const active = new Map<
    string,
    { askId?: string; controller: AbortController; cancellation?: SessionCompanionCancellation }
  >();

  const ask = async (request: {
    agentId: string;
    sessionKey: string;
    storePath: string;
    entry: SessionEntry | undefined;
    question: string;
    askId?: string;
    selectionContext?: string;
    attachments?: ChatAttachment[];
    model?: { provider: string; model: string };
    ownerId: string;
    operatorAuthority?: AdmittedRunOperatorAuthority;
    /** Viewers and invited participants get conversation-only answers; see companionAllowsTools. */
    readOnlyViewer: boolean;
    modelSupportsImages: (model: { provider: string; model: string }) => Promise<boolean>;
    assertSourceCurrent: () => void;
    assertInputCurrent?: () => void;
    signal?: AbortSignal;
  }): Promise<{ answer: string; ts: number }> => {
    const { agentId, sessionKey, entry } = request;
    const question = request.question.trim();
    if (!entry?.sessionId) {
      throw new SessionCompanionAskError(
        "session-missing",
        "The selected session is no longer available.",
      );
    }
    const sessionId = entry.sessionId;
    const threadKey = sessionCompanionThreadKey(sessionKey, agentId, request.ownerId);
    // Loaded on first use so Gateway startup does not pull in the agent runner.
    const sideFork = await import("../agents/session-side-fork.js");
    if (active.has(threadKey)) {
      throw new SessionCompanionAskError("busy", "Side chat is answering another question.");
    }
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
    try {
      let thread = params.threads.get(threadKey);
      if (!thread || thread.sessionId !== sessionId) {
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
      const model = request.model ?? resolveSessionModelRef(cfg, entry, agentId);
      if (!model) {
        throw new SessionCompanionAskError(
          "model-unavailable",
          "This session has no model. Choose one in the Side chat model picker.",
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
      const result = await sideFork.runSessionSideFork({
        owner: "side-chat",
        concurrentOwner: true,
        prompt: { sideQuestion },
        question: sideQuestion,
        tools: [],
        optionalTools: request.readOnlyViewer ? [] : listReadOnlyCoreToolIds(),
        requester: { senderIsOwner: request.operatorAuthority?.grant.owner === true },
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
      });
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
      if (error instanceof sideFork.SideQuestionUnavailableError) {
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
