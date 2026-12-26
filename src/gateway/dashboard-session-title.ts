import { AsyncLocalStorage } from "node:async_hooks";
import { isValidBase64 } from "@openclaw/media-core/base64";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import { resolveAgentHarnessSelectionDecision } from "../agents/harness/selection-decision.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { createCrustaceanSlug } from "../agents/session-slug.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { withWorktreeSourceWait } from "../agents/worktrees/allocation.js";
import type { WorktreeSourceStage, WorktreeWaitBudget } from "../agents/worktrees/types.js";
import { stripInboundMetadata } from "../auto-reply/reply/strip-inbound-meta.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { captureSessionActorStorageOwner } from "../config/sessions/session-actor-storage-binding.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  sessionEntryCommitGuardOptions,
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withTimeout } from "../infra/fs-safe.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import {
  SESSION_TITLE_OPENING_MAX_CHARS,
  SESSION_TITLE_SOURCE_MAX_CHARS,
  resolveSessionTitleSource,
} from "../sessions/session-title-source.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { isThinTitleOpening } from "../shared/session-title-opening.js";
import type { SkillCommandSpec } from "../skills/types.js";
import type { ChatAttachment } from "./chat-attachments.js";
import { maybeReassessDashboardSessionTitle } from "./dashboard-session-title-refinement.js";
import { resolveStoredSessionKeyForAgentStore } from "./session-store-key.js";
import {
  hasExplicitSessionName,
  resolveExplicitSessionName,
  sessionTitleRequests,
} from "./session-title-state.js";
import { readSessionTitleFieldsFromTranscriptAsync } from "./session-transcript-title-reader.js";
import { resolveSessionUtilityPrimary } from "./session-utility-route.js";

type DashboardSessionTitleModelEntry = Pick<
  SessionEntry,
  | "agentHarnessId"
  | "agentRuntimeOverride"
  | "agentRuntimeOverrideSource"
  | "authProfileOverride"
  | "model"
  | "modelOverride"
  | "modelProvider"
  | "modelSelectionLocked"
  | "providerOverride"
>;

const DASHBOARD_SESSION_TITLE_MAX_CHARS = 60;
const WORKTREE_SESSION_TITLE_WAIT_MS = 30_000;
const DASHBOARD_SESSION_TITLE_PROMPT =
  "Generate a concise session title (3-6 words, max 60 characters) from the supplied source message. Use the language the message is written in, not the language of quoted literals, in sentence case: capitalize only the first word and words that language always capitalizes. No emoji. Return only the title.";

function decodeTextAttachmentPrefix(attachment: ChatAttachment, maxChars: number): string | null {
  const mimeType = attachment.mimeType?.trim().toLowerCase();
  const content = attachment.content;
  if (!mimeType?.startsWith("text/") || typeof content !== "string" || !content) {
    return null;
  }
  if (!isValidBase64(content)) {
    return null;
  }
  const maxBase64Chars = Math.ceil((maxChars * 3 + 3) / 3) * 4;
  const truncated = content.length > maxBase64Chars;
  const prefixLength = truncated ? maxBase64Chars : content.length;
  const prefix = content.slice(0, prefixLength);
  const bytes = Buffer.from(prefix, "base64");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    return null;
  }
}

export function buildDashboardSessionTitleSource(params: {
  message: string;
  attachments?: readonly ChatAttachment[];
}): string {
  const visibleMessage = params.message.trim();
  const slashCommand = visibleMessage.startsWith("/") && !resolveSessionTitleSource(visibleMessage);
  let source = slashCommand ? "" : visibleMessage;
  for (const attachment of params.attachments ?? []) {
    const separatorLength = source ? 1 : 0;
    const remaining = SESSION_TITLE_SOURCE_MAX_CHARS - source.length - separatorLength;
    if (remaining <= 0) {
      break;
    }
    const text = decodeTextAttachmentPrefix(attachment, remaining)?.trim();
    if (!text) {
      continue;
    }
    source += `${source ? "\n" : ""}${truncateUtf16Safe(text, remaining)}`;
  }
  if (!source && slashCommand) {
    return truncateUtf16Safe(visibleMessage, SESSION_TITLE_SOURCE_MAX_CHARS);
  }
  return truncateUtf16Safe(source.trim(), SESSION_TITLE_SOURCE_MAX_CHARS);
}

type SessionTitleParams = {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: SessionEntry;
  sessionId: string;
  lifecycleRevision?: string;
  sessionKey: string;
  storePath: string;
  currentUserMessage?: string;
  approvedOpeningText?: string;
  messageId?: string;
  allowReassessment?: boolean;
  awaitingFirstMessage?: boolean;
  userMessage: string;
  commitGuard?: SessionSourceAssertion;
  withSource?: WorktreeSourceStage;
  retryFailedJoin?: boolean;
  openingReply?: Promise<string | void>;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  retryAfter?: Promise<unknown>;
  onFallback?: () => void;
  onTitleStateChanged?: () => void;
};

function autoTitleSessionKind(sessionKey: string): "dashboard" | "native" | undefined {
  const rest = parseAgentSessionKey(sessionKey)?.rest ?? "";
  if (rest.startsWith("dashboard:")) {
    return "dashboard";
  }
  return rest.startsWith("ios-") || rest.startsWith("node-") ? "native" : undefined;
}

export function isDashboardSessionTitleCandidate(params: {
  sessionKey: string;
  userMessage: string;
  openingReply?: SessionTitleParams["openingReply"];
}): boolean {
  return Boolean(
    (params.userMessage.trim() || params.openingReply) && autoTitleSessionKind(params.sessionKey),
  );
}

const TITLE_LEAD_IN =
  /^(?:(?:concise|short|suggested|proposed|final|correct|session|chat|conversation|kurzer|kürzester|passender|richtiger|vorgeschlagener)\s+)?(?:(?:sitzungs|session-?|chat-?)?(?:title|titel)|label|título)(?:\s+(?:for|für)\s[^:：]*)?\s*[:：]\s*/iu;

function stripTitleLeadIn(line: string): { text: string; introduced: boolean } {
  const collapsed = line.replace(/\s+/g, " ").trim();
  const title = collapsed.replace(TITLE_LEAD_IN, "");
  const text = (/^\*\*([^*]+)\*\*$/u.exec(title)?.[1] ?? title).trim();
  return { text, introduced: title !== collapsed };
}

const TITLE_QUOTE_PAIRS: Record<string, string> = {
  '"': '"',
  "'": "'",
  "`": "`",
  "„": "“",
  "“": "”",
  "«": "»",
  "»": "«",
  "‘": "’",
};

function quotesExactly(line: string, text: string): boolean {
  return Object.entries(TITLE_QUOTE_PAIRS).some(([open, close]) =>
    line.includes(`${open}${text}${close}`),
  );
}

function normalizeDashboardSessionTitle(raw: string): string | null {
  const lines = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => stripTitleLeadIn(line))
    .filter(({ text }) => text && !text.startsWith("```"));
  const candidates = lines.filter(({ text }) => !/[:：]$/u.test(text));
  const [first] = candidates;
  const chosen = (
    candidates.find(({ introduced }) => introduced) ??
    (first && first.text.length > DASHBOARD_SESSION_TITLE_MAX_CHARS
      ? candidates.slice(1).find(({ text }) => quotesExactly(first.text, text))
      : undefined) ??
    first ??
    lines[0]
  )?.text;
  if (!chosen || /[:：]$/u.test(chosen)) {
    return null;
  }
  const title = truncateUtf16Safe(chosen, DASHBOARD_SESSION_TITLE_MAX_CHARS);
  const quotes = /["'`„“”«»‘’]/gu;
  const pending: Array<{ index: number; close: string }> = [];
  const removed = new Set<number>();
  for (const match of title.matchAll(quotes)) {
    const character = match[0];
    const index = match.index;
    const opening = pending.at(-1);
    const before = title.slice(0, index);
    const after = title.slice(index + 1);
    if (/['’]/u.test(character) && /[\p{L}\p{M}\p{N}]$/u.test(before)) {
      if (/^[\p{L}\p{M}\p{N}]/u.test(after)) {
        continue;
      }
      if (after || /s$/iu.test(before)) {
        const nextDelimiter = /‘|(?<![\p{L}\p{M}\p{N}])['’]|['’](?![\p{L}\p{M}\p{N}])/u.exec(after);
        if (
          opening?.close !== character ||
          (nextDelimiter?.[0] === character &&
            !/^[\p{L}\p{M}\p{N}]/u.test(after.slice(nextDelimiter.index + 1)))
        ) {
          continue;
        }
      }
    }
    if (opening?.close === character) {
      pending.pop();
      removed.delete(opening.index);
      if (/^[\s"'`„“”«»‘’]*$/u.test(title.slice(0, opening.index) + title.slice(index + 1))) {
        removed.add(opening.index);
        removed.add(index);
      }
    } else if (TITLE_QUOTE_PAIRS[character]) {
      pending.push({ index, close: TITLE_QUOTE_PAIRS[character] });
      removed.add(index);
    } else if (/[”’]/u.test(character)) {
      removed.add(index);
    }
  }
  const normalized = title
    .replace(quotes, (quote, index) => (removed.has(index) ? "" : quote))
    .trim();
  return /[^\s"'`„“”«»‘’]/u.test(normalized) ? normalized : null;
}

async function prepareTitleSkillCommands(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: SessionEntry;
  sessionKey?: string;
  assertCurrent?: () => void;
}): Promise<SkillCommandSpec[]> {
  const { prepareSkillCommandsForWorkspace } = await import("../skills/discovery/chat-commands.js");
  return await prepareSkillCommandsForWorkspace(
    {
      cfg: params.cfg,
      agentId: params.agentId,
      workspaceDir: resolveAgentWorkspaceDir(params.cfg, params.agentId),
      sessionEntry: params.entry,
      sessionKey: params.sessionKey,
    },
    params.assertCurrent,
  );
}

function runsChatsOnly(
  cfg: OpenClawConfig,
  agentId: string,
  primary: { primaryProvider: string; primaryModelId: string },
  agentHarnessRuntimeOverride?: string,
): boolean {
  try {
    const selection = resolveAgentHarnessSelectionDecision({
      provider: primary.primaryProvider,
      modelId: primary.primaryModelId,
      config: cfg,
      agentId,
      agentHarnessRuntimeOverride,
    });
    return (
      !selection.builtIn &&
      !selection.harness.runIsolatedCompletionV2 &&
      !selection.harness.runIsolatedCompletion
    );
  } catch {
    return false;
  }
}

async function generateDashboardSessionTitle(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: DashboardSessionTitleModelEntry;
  sourceText: string;
  streamParamsMode?: "preferred";
  utilityOnly?: boolean;
  prompt?: string;
  currentName?: string;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  retryAfter?: Promise<unknown>;
  onFallback?: () => void;
}): Promise<string | null> {
  const sourceText = params.sourceText;
  const sessionPrimary = resolveSessionUtilityPrimary(params.cfg, params.agentId, params.entry);
  if (!sessionPrimary) {
    params.onFallback?.();
    return null;
  }
  const sessionRuntime = resolveSessionRuntimeOverrideForProvider({
    provider: sessionPrimary.primaryProvider,
    entry:
      params.entry?.agentRuntimeOverrideSource === "user" || params.entry?.modelSelectionLocked
        ? params.entry
        : { ...params.entry, agentRuntimeOverride: undefined },
    cfg: params.cfg,
  });
  const agentPrimary = runsChatsOnly(params.cfg, params.agentId, sessionPrimary, sessionRuntime)
    ? resolveSessionUtilityPrimary(params.cfg, params.agentId)
    : undefined;
  const useAgentRoute =
    agentPrimary !== undefined && !runsChatsOnly(params.cfg, params.agentId, agentPrimary);
  const primary = useAgentRoute ? agentPrimary : sessionPrimary;
  const agentHarnessRuntimeOverride = useAgentRoute ? undefined : sessionRuntime;
  const { preferredProfile, primaryModelRef: regularModelRef } = primary;
  const utility = resolveUtilityModelSelectionForAgent({
    cfg: params.cfg,
    agentId: params.agentId,
    ...primary,
    modelPolicy: params.operatorAuthority?.modelPolicy,
  });
  const utilityModelRef = "modelRef" in utility ? utility.modelRef : undefined;
  let retryAfter = params.retryAfter;
  const generateLabel = async (): Promise<string | null> => {
    try {
      const { generateConversationLabelWithFallback } =
        await import("../auto-reply/reply/conversation-label-generator.js");
      params.assertCurrent?.();
      params.abortSignal?.throwIfAborted();
      return await generateConversationLabelWithFallback({
        userMessage: sourceText,
        prompt: params.prompt ?? DASHBOARD_SESSION_TITLE_PROMPT,
        cfg: params.cfg,
        agentId: params.agentId,
        ...(agentHarnessRuntimeOverride ? { agentHarnessRuntimeOverride } : {}),
        ...(utilityModelRef ? { utilityModelRef } : {}),
        regularModelRef,
        ...(preferredProfile ? { preferredProfile } : {}),
        streamParamsMode: params.streamParamsMode,
        normalizeLabel: (raw) =>
          params.currentName && raw.trim() === params.currentName
            ? params.currentName
            : normalizeDashboardSessionTitle(raw),
        maxLength: Math.max(DASHBOARD_SESSION_TITLE_MAX_CHARS, params.currentName?.length ?? 0),
        abortSignal: params.abortSignal,
        assertCurrent: params.assertCurrent,
        operatorAuthority: params.operatorAuthority,
        ...(params.utilityOnly ? { utilityOnly: true } : {}),
      });
    } catch (error) {
      params.assertCurrent?.();
      params.abortSignal?.throwIfAborted();
      if (error instanceof AgentHarnessModelRequestPolicyError) {
        retryAfter = undefined;
      }
    }
    return null;
  };
  let title = await generateLabel();
  if (!title && retryAfter) {
    await retryAfter;
    params.assertCurrent?.();
    params.abortSignal?.throwIfAborted();
    title = await generateLabel();
  }
  if (title) {
    return title;
  }
  params.onFallback?.();
  return null;
}

export async function prepareDashboardSessionTitle(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: DashboardSessionTitleModelEntry;
  userMessage: string;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}): Promise<string | null> {
  try {
    const sourceText =
      resolveSessionTitleSource(params.userMessage) ??
      resolveSessionTitleSource(
        params.userMessage,
        await prepareTitleSkillCommands({
          cfg: params.cfg,
          agentId: params.agentId,
          assertCurrent: params.assertCurrent,
        }),
      );
    return sourceText
      ? await generateDashboardSessionTitle({
          ...params,
          sourceText,
          utilityOnly: true,
          streamParamsMode: "preferred",
        })
      : null;
  } catch {
    params.assertCurrent?.();
    params.abortSignal?.throwIfAborted();
    return null;
  }
}

export async function generateAutomationName(params: {
  cfg: OpenClawConfig;
  agentId: string;
  message: string;
  abortSignal?: AbortSignal;
  operatorAuthority: AdmittedRunOperatorAuthority;
}): Promise<string | null> {
  const sourceText = resolveSessionTitleSource(params.message);
  return sourceText ? await generateDashboardSessionTitle({ ...params, sourceText }) : null;
}

export async function generateWorktreeSessionTitle(
  params: SessionTitleParams & {
    onError: (error: unknown) => void;
    waitBudget?: WorktreeWaitBudget;
  },
): Promise<string | undefined> {
  const scope = {
    agentId: params.agentId,
    sessionKey: resolveStoredSessionKeyForAgentStore(params),
    storePath: params.storePath,
  };
  const { waitBudget, ...titleParams } = params;
  const request =
    autoTitleSessionKind(scope.sessionKey) &&
    params.currentUserMessage !== undefined &&
    isThinTitleOpening(stripInboundMetadata(params.currentUserMessage))
      ? Promise.resolve(false)
      : maybeGenerateSessionTitle(titleParams);
  try {
    await withTimeout(request, WORKTREE_SESSION_TITLE_WAIT_MS, "worktree title generation");
  } catch (error) {
    params.onError(error);
  }
  const readCurrent = async (assertSourceCurrent?: () => void) => {
    params.commitGuard?.();
    assertSourceCurrent?.();
    const current = await readSessionEntryReadOnlyInWorker(scope, () => {
      params.commitGuard?.();
      assertSourceCurrent?.();
    });
    if (current?.sessionId !== params.sessionId) {
      throw new Error("Session changed while naming its worktree; retry from the current session.");
    }
    return resolveExplicitSessionName(current);
  };
  return params.withSource
    ? await withWorktreeSourceWait(params.withSource, waitBudget, (source) =>
        readCurrent(source.assertCurrent),
      )
    : readCurrent();
}

export async function maybeGenerateDashboardSessionTitle(
  params: SessionTitleParams,
): Promise<boolean> {
  if (!isDashboardSessionTitleCandidate(params)) {
    return false;
  }
  return await maybeGenerateSessionTitle({
    ...params,
    retryFailedJoin: true,
    allowReassessment: true,
  });
}

export async function maybeGenerateSessionTitle(params: SessionTitleParams): Promise<boolean> {
  const sessionKey = resolveStoredSessionKeyForAgentStore(params);
  const scope = { agentId: params.agentId, sessionKey, storePath: params.storePath };
  const assertCurrent = () => params.commitGuard?.();
  const memory = captureSessionActorStorageOwner(scope, {
    assertCurrent,
    authorize: assertCurrent,
  });
  if (memory && !memory.owner?.readSession(sessionKey, memory.authority)?.entry) {
    return false;
  }
  const assertMemorySessionCurrent = memory?.owner?.captureSessionReadGuard(sessionKey);
  const assertMemoryCurrent = () => {
    assertMemorySessionCurrent?.();
    memory?.binding?.actor.assertReadable();
    memory?.authority.assertCurrent();
  };
  const initialEntry = await readSessionEntryReadOnlyInWorker(scope, assertMemoryCurrent);
  if (
    initialEntry?.sessionId !== params.sessionId ||
    (Object.hasOwn(params, "lifecycleRevision") &&
      initialEntry.lifecycleRevision !== params.lifecycleRevision)
  ) {
    return false;
  }
  if (hasExplicitSessionName(initialEntry)) {
    if (!params.allowReassessment) {
      return false;
    }
    return maybeReassessDashboardSessionTitle({
      ...scope,
      sessionId: params.sessionId,
      lifecycleRevision: initialEntry.lifecycleRevision,
      userMessage: params.currentUserMessage?.trim()
        ? params.currentUserMessage
        : params.userMessage,
      messageId: params.messageId,
      skillCommands: await prepareTitleSkillCommands({
        cfg: params.cfg,
        agentId: params.agentId,
        entry: initialEntry,
        sessionKey,
        assertCurrent: assertMemoryCurrent,
      }),
      basePrompt: DASHBOARD_SESSION_TITLE_PROMPT,
      assertCurrent: assertMemoryCurrent,
      commitGuard: params.commitGuard,
      onTitleStateChanged: params.onTitleStateChanged,
      generate: (sourceText, prompt, currentName) =>
        generateDashboardSessionTitle({
          cfg: params.cfg,
          agentId: params.agentId,
          entry: initialEntry,
          sourceText,
          prompt,
          currentName,
          // This input is committed. Use the same fallback chain as the opening title.
          operatorAuthority: params.operatorAuthority,
          assertCurrent: assertMemoryCurrent,
        }),
    });
  }
  const requestTarget = {
    ...scope,
    sessionId: params.sessionId,
    lifecycleRevision: initialEntry.lifecycleRevision,
  };
  const existing = sessionTitleRequests.get(requestTarget);
  if (existing) {
    const persisted = await (params.retryFailedJoin ? existing.catch(() => false) : existing);
    assertMemoryCurrent();
    // A failed join can retry once with fresh session state and this caller's authority.
    return (!persisted && params.retryFailedJoin) ||
      (persisted && params.allowReassessment && params.messageId)
      ? await maybeGenerateSessionTitle({
          ...params,
          lifecycleRevision: initialEntry.lifecycleRevision,
          retryFailedJoin: false,
        })
      : false;
  }

  const finish = async (
    entry: SessionEntry,
    generation: Promise<string | null>,
    fallbackReady: boolean,
    approvedOpeningSource?: string,
  ) => {
    const displayName =
      (await generation) ??
      (autoTitleSessionKind(sessionKey) === "native" ? createCrustaceanSlug() : null);
    if (!displayName && fallbackReady) {
      return false;
    }
    const persist = async (assertSourceCurrent?: SessionSourceAssertion) => {
      const assertCommitAllowed = composeSessionSourceAssertion([
        params.commitGuard,
        assertSourceCurrent,
        ...(memory ? [assertMemoryCurrent] : []),
      ]);
      if (assertSourceCurrent) {
        assertCommitAllowed?.();
      }
      let persisted = false;
      await patchSessionEntryCore(
        scope,
        (current) => {
          if (!isSameSessionOccurrence(current, entry) || hasExplicitSessionName(current)) {
            return null;
          }
          if (!displayName) {
            return current.titleFallbackReady ? null : { titleFallbackReady: true };
          }
          persisted = true;
          return {
            displayName,
            ...(params.allowReassessment
              ? {
                  conversationLabelRefinement: {
                    sessionId: params.sessionId,
                    ...(entry.lifecycleRevision
                      ? { lifecycleRevision: entry.lifecycleRevision }
                      : {}),
                    remainingMessages: 6,
                    ...(approvedOpeningSource ? { inputMessages: [approvedOpeningSource] } : {}),
                    ...(params.awaitingFirstMessage ? { awaitingFirstMessage: true } : {}),
                    ...(params.messageId ? { lastMessageId: params.messageId } : {}),
                  },
                }
              : {}),
          };
        },
        {
          preserveActivity: true,
          requireWriteSuccess: true,
          ...sessionEntryCommitGuardOptions(assertCommitAllowed),
        },
      );
      return persisted;
    };
    return params.withSource
      ? await params.withSource((source) => persist(source.assertCurrent))
      : await persist();
  };

  const run = async (markStarted: (started?: boolean) => void) => {
    const entry = await readSessionEntryReadOnlyInWorker(scope, assertMemoryCurrent);
    if (!entry || !isSameSessionOccurrence(entry, requestTarget) || hasExplicitSessionName(entry)) {
      return false;
    }
    const deferred = Boolean(params.openingReply);
    const preview = deferred && autoTitleSessionKind(sessionKey) === "dashboard";
    if (preview && !entry.titleFallbackReady) {
      await finish(entry, Promise.resolve(null), false);
    }
    markStarted(!deferred);
    const skillCommands = await prepareTitleSkillCommands({
      cfg: params.cfg,
      agentId: params.agentId,
      entry,
      sessionKey,
      assertCurrent: assertMemoryCurrent,
    });
    const transcriptScope = {
      agentId: params.agentId,
      sessionEntry: entry,
      sessionId: params.sessionId,
      sessionKey,
      storePath: params.storePath,
    };
    const replyOnly = deferred && !params.userMessage.trim();
    const transcriptSource = replyOnly
      ? null
      : (await readSessionTitleFieldsFromTranscriptAsync(transcriptScope, { skillCommands }))
          .firstUserMessage;
    assertMemoryCurrent();
    const transcriptText = transcriptSource ?? "";
    const currentText = resolveSessionTitleSource(params.currentUserMessage ?? "", skillCommands);
    const worktreeSource = replyOnly
      ? null
      : resolveSessionTitleSource(entry.pendingWorktree?.titleSource ?? "", skillCommands);
    const sourceText =
      (deferred &&
      transcriptText &&
      worktreeSource &&
      worktreeSource !== transcriptText &&
      !worktreeSource.startsWith(`${transcriptText}\n`)
        ? transcriptText
        : worktreeSource) ??
      (!transcriptText || (currentText && currentText === transcriptText)
        ? resolveSessionTitleSource(params.userMessage, skillCommands)
        : transcriptText);
    if (!sourceText && !deferred) {
      return false;
    }
    const approvedOpeningSource = params.awaitingFirstMessage
      ? undefined
      : (resolveSessionTitleSource(params.approvedOpeningText ?? "", skillCommands) ?? undefined);
    const capturedOpening =
      approvedOpeningSource === sourceText ? approvedOpeningSource : undefined;

    let titleSource = sourceText ?? "";
    if (deferred) {
      const reply = await params.openingReply;
      const current = await readSessionEntryReadOnlyInWorker(scope, assertMemoryCurrent);
      if (!current || !isSameSessionOccurrence(entry, current) || hasExplicitSessionName(current)) {
        return false;
      }
      if (!reply && (preview || !sourceText)) {
        return false;
      }
      markStarted();
      if (reply) {
        titleSource = truncateUtf16Safe(
          sourceText
            ? `User: ${truncateUtf16Safe(sourceText, SESSION_TITLE_OPENING_MAX_CHARS)}\nAssistant: ${reply}`
            : `Assistant: ${reply}`,
          SESSION_TITLE_SOURCE_MAX_CHARS,
        );
      }
    }

    const generate = (abortSignal?: AbortSignal) =>
      generateDashboardSessionTitle({
        cfg: params.cfg,
        agentId: params.agentId,
        entry: params.entry ?? entry,
        sourceText: titleSource,
        streamParamsMode:
          autoTitleSessionKind(sessionKey) === "dashboard" ? "preferred" : undefined,
        operatorAuthority: params.operatorAuthority,
        ...(abortSignal ? { abortSignal } : {}),
        ...(!deferred && params.retryAfter ? { retryAfter: params.retryAfter } : {}),
        onFallback: params.onFallback,
        ...(memory ? { assertCurrent: assertMemoryCurrent } : {}),
      });
    const withSource = params.withSource;
    if (!withSource) {
      params.commitGuard?.();
      return await finish(
        entry,
        generate(),
        preview || entry.titleFallbackReady === true,
        capturedOpening,
      );
    }
    return await runWithAsyncWorkResources(
      async () => {
        const runInGenerationContext = AsyncLocalStorage.snapshot();
        const pending = await withSource((source) => {
          params.commitGuard?.();
          source.assertCurrent();
          const completion = runInGenerationContext(() =>
            trackAsyncWork(() => generate(getAsyncWorkSignal())),
          );
          void completion.catch(() => undefined);
          return { completion };
        });
        return await finish(
          entry,
          pending.completion,
          preview || entry.titleFallbackReady === true,
          capturedOpening,
        );
      },
      { cancelOnError: true },
    );
  };
  return await sessionTitleRequests.run(requestTarget, run, params.onTitleStateChanged);
}
