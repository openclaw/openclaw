import { createHash } from "node:crypto";
import {
  type AgentMessage,
  type ContextEngineProjection,
  embeddedAgentLog,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ContextHandoffRecord } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import {
  CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import {
  readContextEngineThreadBootstrapProjection,
  resolveContextEngineBootstrapProjectionDecision,
} from "./attempt-context.js";
import { projectCodexModelHistory } from "./codex-model-history.js";
import { buildCodexSelectedHistoryItems } from "./context-engine-history-items.js";
import {
  CodexContextAttachmentError,
  isCodexDurableCustomMessage,
  projectContextEngineAssemblyForCodex,
  truncateText,
} from "./context-engine-projection.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import type { CodexAttemptContext } from "./run-attempt-context.js";
import {
  hashCodexAppServerBindingFingerprint,
  type CodexAppServerBindingIdentity,
  type CodexBindingAuthority,
} from "./session-binding.js";
import {
  buildContextEngineBinding,
  type CodexContextEngineThreadBootstrapProjection,
} from "./thread-context-engine.js";
import { codexLegacyDynamicToolsFingerprint } from "./thread-fingerprints.js";
import { CodexThreadBindingConflictError } from "./thread-lifecycle-errors.js";
import type { CodexThreadRequestContext } from "./thread-lifecycle-preflight.js";
import type {
  CodexAppServerThreadLifecycleBinding,
  CodexStartOrResumeThreadParams,
} from "./thread-lifecycle-types.js";

type ProjectionParams = Parameters<typeof projectContextEngineAssemblyForCodex>[0];

const MIN_SHORTENED_TEXT_CHARS = 200;

function readMessageParts(row: AgentMessage) {
  if (row.role !== "user" && row.role !== "assistant" && row.role !== "custom") {
    return [];
  }
  return typeof row.content === "string"
    ? [{ type: "text" as const, text: row.content }]
    : row.content;
}

function hasMessage(row: AgentMessage) {
  return readMessageParts(row).some(
    (part) => part.type === "image" || (part.type === "text" && part.text.trim() !== ""),
  );
}

function keepToolWork(row: AgentMessage): AgentMessage[] {
  if (row.role === "toolResult") {
    return [row];
  }
  if (row.role !== "assistant") {
    return [];
  }
  const content = row.content.filter((part) => part.type === "toolCall");
  return content.length ? [{ ...row, content }] : [];
}

function shortenMessageText(row: AgentMessage, maxChars: number): AgentMessage {
  if (row.role !== "user" && row.role !== "assistant" && row.role !== "custom") {
    return row;
  }
  const parts = readMessageParts(row);
  const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const shortened = truncateText(
    text,
    keepToolWork(row).length ? maxChars : Math.max(maxChars, MIN_SHORTENED_TEXT_CHARS),
  );
  const shortenedPart = { type: "text" as const, text: shortened };
  const isShorter = shortened.length < text.length;
  if (row.role === "assistant") {
    return {
      ...row,
      content: isShorter
        ? [shortenedPart, ...row.content.filter((part) => part.type === "toolCall")]
        : row.content.filter((part) => part.type !== "thinking"),
    };
  }
  return isShorter
    ? { ...row, content: [shortenedPart, ...parts.filter((part) => part.type === "image")] }
    : row;
}

function selectHistoryPrefix(
  messages: AgentMessage[],
  source: ContextEngineProjection | undefined,
  previous: string | undefined,
) {
  const hash = createHash("sha256").update(
    JSON.stringify([source?.mode ?? "per_turn", source?.epoch, source?.fingerprint]),
  );
  const fingerprint = () => `selection-v1:${hash.copy().digest("hex")}`;
  let prefixLength = fingerprint() === previous ? 0 : undefined;
  for (let index = 0; index < messages.length; index++) {
    const serialized = JSON.stringify(messages[index]);
    hash.update(`${Buffer.byteLength(serialized)}:`).update(serialized);
    if (fingerprint() === previous) {
      prefixLength = index + 1;
    }
  }
  const deliveredFingerprint = fingerprint();
  const projection: CodexContextEngineThreadBootstrapProjection = {
    mode: "thread_bootstrap",
    epoch: source?.epoch?.trim() || "selected-history",
    fingerprint: prefixLength === undefined ? deliveredFingerprint : previous,
    deliveredFingerprint,
  };
  return { projection, prefixLength };
}

export async function prepareCodexContextEngineHistory(params: {
  assembled: {
    messages: AgentMessage[];
    contextProjection?: ContextEngineProjection;
    systemPromptAddition?: string;
  };
  runtimeParams: CodexAttemptContext["runtime"]["runtimeParams"];
  startupBinding: CodexAttemptContext["runtime"]["connection"]["mutable"]["startupBinding"];
  toolSpecs: Parameters<typeof codexLegacyDynamicToolsFingerprint>[0];
  hasContinuation: boolean;
  continuationMessages: AgentMessage[] | undefined;
  preserveToolPayload: boolean;
  projectionParams: Omit<
    ProjectionParams,
    "assembledMessages" | "systemPromptAddition" | "toolPayloadMode"
  >;
  historyTokenBudget?: number;
  /** A switch or fallback into Codex: the bounded history it seeds instead of the host seed. */
  switchHistory?: (
    messages: AgentMessage[],
    maxBytes?: number,
  ) => { messages: AgentMessage[]; maxBytes: number; record?: ContextHandoffRecord } | undefined;
  /** Records the switch view the delivered history carries; undefined when it carries none. */
  recordSwitch?: (record: ContextHandoffRecord | undefined) => void;
  /** Rows recorded outside the reused native thread since its last covered turn. */
  missedHistory?: (messages: AgentMessage[]) => AgentMessage[] | undefined;
  baseDeveloperInstructions: string;
  assertCurrent: () => void;
}) {
  const { assembled, projectionParams, startupBinding, assertCurrent } = params;
  const prepareSeed = params.runtimeParams.hostCapabilities.prepareBoundedSeed;
  const includeMessage = (message: AgentMessage) =>
    (message.role !== "custom" || isCodexDurableCustomMessage(message)) &&
    !(
      message.role === "user" &&
      projectionParams.currentUserTurnIdempotencyKey &&
      Reflect.get(message, "idempotencyKey") === projectionParams.currentUserTurnIdempotencyKey
    );
  const transcript = [...assembled.messages, ...(params.continuationMessages ?? [])];
  const messages = projectCodexModelHistory(transcript, projectionParams.currentUserMessage).filter(
    includeMessage,
  );
  const configured = params.historyTokenBudget !== undefined;
  const selection =
    configured && !prepareSeed
      ? selectHistoryPrefix(
          messages,
          assembled.contextProjection,
          startupBinding?.contextEngine?.projection?.fingerprint,
        )
      : undefined;
  const contextEngineProjection = prepareSeed
    ? undefined
    : (selection?.projection ??
      readContextEngineThreadBootstrapProjection(assembled.contextProjection));
  let projectionDecision;
  if (contextEngineProjection && !params.hasContinuation) {
    const legacyDynamicToolsFingerprint = codexLegacyDynamicToolsFingerprint(params.toolSpecs);
    projectionDecision = resolveContextEngineBootstrapProjectionDecision({
      startupBinding,
      expectedBinding: buildContextEngineBinding(params.runtimeParams, contextEngineProjection),
      dynamicToolsFingerprint: hashCodexAppServerBindingFingerprint(legacyDynamicToolsFingerprint),
      legacyDynamicToolsFingerprint,
    });
  } else {
    projectionDecision = { project: true, reason: "per-turn-projection" };
  }
  const renderProjection = (includeAttachments: boolean) =>
    projectContextEngineAssemblyForCodex({
      ...projectionParams,
      assembledMessages: configured ? [] : messages,
      sourceReplyHistory: transcript,
      systemPromptAddition: assembled.systemPromptAddition,
      toolPayloadMode: contextEngineProjection || params.preserveToolPayload ? "preserve" : "elide",
      prepareFileContext: includeAttachments ? projectionParams.prepareFileContext : undefined,
    });
  const projection = await renderProjection(projectionDecision.project);
  const buildSeed = (
    seedMessages: AgentMessage[],
    options: { tokenBudget?: number; attachments?: boolean } = {},
  ) =>
    buildCodexSelectedHistoryItems({
      messages: seedMessages,
      tokenBudget: options.tokenBudget ?? params.historyTokenBudget,
      prepareFileContext:
        options.attachments === false ? undefined : projectionParams.prepareFileContext,
    });
  // A switch view is delivered only when the renderer fits it, restored media included, within
  // the selector's allowance; otherwise the caller keeps its own bounded history.
  const buildSwitchSeed = async (seedMessages: AgentMessage[], attachments = true) => {
    const view = params.switchHistory?.(
      seedMessages,
      params.historyTokenBudget === undefined ? undefined : params.historyTokenBudget * 4,
    );
    if (!view || view.messages.length === 0) {
      return undefined;
    }
    try {
      const items = await buildSeed(view.messages, {
        tokenBudget: Math.ceil(view.maxBytes / 4),
        attachments,
      });
      params.recordSwitch?.(view.record);
      return items;
    } catch (error) {
      if (error instanceof CodexContextAttachmentError) {
        return undefined;
      }
      throw error;
    }
  };
  const historyBootstrapItems = !configured
    ? undefined
    : prepareSeed
      ? async (assertSeedCurrent: () => void) => {
          params.recordSwitch?.(undefined);
          const switched = await buildSwitchSeed(messages);
          const items =
            switched ??
            (await buildSeed(
              projectCodexModelHistory(
                await prepareSeed({
                  assertCurrent: assertSeedCurrent,
                  signal: params.runtimeParams.abortSignal,
                  tokenBudget: params.historyTokenBudget,
                }),
                projectionParams.currentUserMessage,
              ).filter(includeMessage),
            ));
          assertSeedCurrent();
          return items;
        }
      : await buildSeed(messages);
  const tryBuildSeed = (...args: Parameters<typeof buildSeed>) =>
    buildSeed(...args).catch((error: unknown) => {
      if (error instanceof CodexContextAttachmentError) {
        return undefined;
      }
      throw error;
    });
  const buildFittedSeed = async (rows: AgentMessage[]) => {
    const textOnly = { attachments: false };
    const minChars = rows.some((row) => hasMessage(row) && keepToolWork(row).length)
      ? 0
      : MIN_SHORTENED_TEXT_CHARS;
    let shortest = rows;
    for (
      let maxChars = (params.historyTokenBudget ?? 0) * 4;
      ;
      maxChars = Math.floor(maxChars / 2)
    ) {
      const shortened = rows.map((row) => shortenMessageText(row, maxChars));
      const text = await tryBuildSeed(shortened, textOnly);
      if (text) {
        return (await tryBuildSeed(shortened)) ?? text;
      }
      if (maxChars <= minChars) {
        shortest = shortened;
        break;
      }
    }
    const droppable = shortest.filter(hasMessage);
    const withoutOldest = (count: number) => {
      const dropped = new Set(droppable.slice(0, count));
      return shortest.flatMap((row) => (dropped.has(row) ? keepToolWork(row) : [row]));
    };
    let omitted = droppable.length;
    if (!(await tryBuildSeed(withoutOldest(omitted), textOnly))) {
      return undefined;
    }
    for (let low = 1; low < omitted;) {
      const count = Math.floor((low + omitted) / 2);
      if (await tryBuildSeed(withoutOldest(count), textOnly)) {
        omitted = count;
      } else {
        low = count + 1;
      }
    }
    embeddedAgentLog.warn("codex app-server left out chat messages that do not fit", {
      sessionId: params.runtimeParams.sessionId,
      messages: omitted,
    });
    const kept = withoutOldest(omitted);
    const notice: AgentMessage = {
      role: "user",
      content: `${omitted} earlier ${omitted === 1 ? "message was" : "messages were"} left out and can be read in the session history.`,
      timestamp: 0,
    };
    return (
      (await tryBuildSeed([notice, ...kept])) ??
      (await tryBuildSeed(kept)) ??
      (await tryBuildSeed([notice, ...kept], textOnly)) ??
      (await tryBuildSeed(kept, textOnly))
    );
  };
  // A reused thread under the host seed gets the rows it missed: whole or as a switch view, with
  // attachments when they fit and as text otherwise. Messages that still do not fit are shortened,
  // then left out from the oldest side. Tool work that does not fit fails the turn before its
  // coverage advances.
  params.recordSwitch?.(undefined);
  const missed =
    configured && prepareSeed && !params.hasContinuation
      ? params.missedHistory?.(messages)
      : undefined;
  const historyDeltaItems = missed?.length
    ? ((await buildSwitchSeed(missed)) ??
      (await tryBuildSeed(missed)) ??
      (await buildSwitchSeed(missed, false)) ??
      (await tryBuildSeed(missed, { attachments: false })) ??
      (await buildFittedSeed(missed)) ??
      (await buildSeed(missed, { attachments: false })))
    : configured && selection?.prefixLength !== undefined && !projectionDecision.project
      ? await buildSeed(messages.slice(selection.prefixLength))
      : undefined;
  assertCurrent();
  return {
    projection,
    projectionDecision,
    preparedBootstrapProjection:
      !configured && contextEngineProjection ? () => renderProjection(true) : undefined,
    promptState: {
      contextEngineProjection,
      historyBootstrapItems,
      historyDeltaItems,
      promptText:
        configured || projectionDecision.project ? projection.promptText : projectionParams.prompt,
      promptContextRange:
        !configured && projectionDecision.project ? projection.promptContextRange : undefined,
      developerInstructions: joinPresentSections(
        params.baseDeveloperInstructions,
        projection.developerInstructionAddition,
      ),
    },
  };
}

export async function injectCodexHistoryDelta(
  params: CodexStartOrResumeThreadParams,
  options: {
    thread: CodexAppServerThreadLifecycleBinding;
    context: CodexThreadRequestContext;
    bindingIdentity: CodexAppServerBindingIdentity;
    authority: CodexBindingAuthority;
  },
): Promise<void> {
  const items = params.historyDeltaItems;
  if (!items?.length) {
    return;
  }
  const { thread, context, bindingIdentity, authority } = options;
  const { contextEngineBinding, lifecycleTiming, throwIfAborted } = context;
  const assert = authority.assertCurrent;
  throwIfAborted();
  assert();
  if (
    thread.model !== context.startModelSelection.model ||
    (context.startModelProvider && thread.modelProvider !== context.startModelProvider)
  ) {
    throw new Error(
      "Codex selected a different model than the assembled context policy; retry with that model's configured budget.",
    );
  }
  try {
    const pendingContextEngine = contextEngineBinding?.projection
      ? {
          ...contextEngineBinding,
          projection: {
            ...contextEngineBinding.projection,
            fingerprint: `pending:${params.contextEngineProjection?.deliveredFingerprint}`,
          },
        }
      : undefined;
    const marked = await params.bindingStore.mutate(
      bindingIdentity,
      { kind: "patch", threadId: thread.threadId, patch: { contextEngine: pendingContextEngine } },
      assert,
      authority,
    );
    if (!marked) {
      throw new CodexThreadBindingConflictError(thread.threadId, "marking history delivery");
    }
    await lifecycleTiming.measure("thread-reuse-seed-history", () =>
      params.client.request(
        "thread/inject_items",
        { threadId: thread.threadId, items },
        {
          signal: params.signal,
          assertCurrent: () => {
            throwIfAborted();
            params.params.hostCapabilities.assertActive();
            assert();
          },
          withCurrent: authority.withCurrent,
        },
      ),
    );
    const acknowledged = buildContextEngineBinding(
      params.params,
      params.contextEngineProjection,
      true,
    );
    const committed = await params.bindingStore.mutate(
      bindingIdentity,
      { kind: "patch", threadId: thread.threadId, patch: { contextEngine: acknowledged } },
      assert,
      authority,
    );
    if (!committed) {
      throw new CodexThreadBindingConflictError(thread.threadId, "acknowledging history delivery");
    }
    thread.contextEngine = acknowledged;
  } catch (error) {
    await params.bindingStore.mutate(
      bindingIdentity,
      { kind: "clear", threadId: thread.threadId, clientId: thread.clientId },
      assert,
      authority,
    );
    if (!thread.liveThreadOwnership) {
      const released = await unsubscribeCodexThreadBestEffort(params.client, {
        threadId: thread.threadId,
        timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
        assertCurrent: assert,
        withCurrent: authority.withCurrent,
      });
      if (!released) {
        await (params.abandonClient ?? (() => closeCodexStartupClientBestEffort(params.client)))();
        throw new CodexAppServerUnsafeSubscriptionError("Codex reused history cleanup failed", {
          cause: error,
        });
      }
    }
    throw error;
  }
  throwIfAborted();
  assert();
}

export async function seedCodexHistory(
  params: CodexStartOrResumeThreadParams,
  options: {
    response: { thread: { id: string }; model?: string | null; modelProvider?: string | null };
    expectedModel: string | null | undefined;
    expectedProvider: string | null | undefined;
    lifecycleTiming: CodexThreadRequestContext["lifecycleTiming"];
    assertCurrent: () => void;
  },
): Promise<void> {
  if (params.historyBootstrapItems === undefined) {
    return;
  }
  const { response, expectedModel, expectedProvider, lifecycleTiming, assertCurrent } = options;
  assertCurrent();
  if (
    !response.model ||
    response.model !== expectedModel ||
    (expectedProvider && response.modelProvider !== expectedProvider)
  ) {
    throw new Error(
      "Codex selected a different model than the assembled context policy; retry with that model's configured budget.",
    );
  }
  const items =
    typeof params.historyBootstrapItems === "function"
      ? await params.historyBootstrapItems(assertCurrent)
      : params.historyBootstrapItems;
  if (items.length) {
    await lifecycleTiming.measure("thread-start-seed-history", () =>
      params.client.request(
        "thread/inject_items",
        { threadId: response.thread.id, items },
        { signal: params.signal, assertCurrent, withCurrent: params.authority?.withCurrent },
      ),
    );
  }
  assertCurrent();
}
