import { AsyncLocalStorage } from "node:async_hooks";
import { isValidBase64 } from "@openclaw/media-core/base64";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveAgentHarnessSelectionDecision } from "../agents/harness/selection-decision.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { createCrustaceanSlug } from "../agents/session-slug.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { withWorktreeSourceWait } from "../agents/worktrees/allocation.js";
import type { WorktreeSourceStage, WorktreeWaitBudget } from "../agents/worktrees/types.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import { captureSessionActorStorageOwner } from "../config/sessions/session-actor-storage-binding.js";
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
  SESSION_TITLE_SOURCE_MAX_CHARS,
  resolveSessionTitleSource,
} from "../sessions/session-title-source.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { truncateSessionTitleInput } from "../shared/session-title-input.js";
import type { SkillCommandSpec } from "../skills/types.js";
import type { ChatAttachment } from "./chat-attachments.js";
import { resolveStoredSessionKeyForAgentStore } from "./session-store-key.js";
import { formatSessionTitleContext, type TitleMessage } from "./session-title-context.js";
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
const DASHBOARD_SESSION_TITLE_PROMPT = [
  "Generate a concise session title that identifies the subject and intended outcome so the user can recognize this chat weeks later.",
  "Aim for 2–4 words (about 24 characters), preferably under 40. Use up to 60 characters when needed to preserve meaning. Never cut a word short.",
  "Name the affected platform or feature, not the working one. Only use “vs” when the goal is a comparison; then keep both names. For reviews, name the specific concern rather than the review process.",
  "Drop greetings, generic verbs, tool choices, formatting requests and workflow steps unless they are the topic. Do not imply the work is done.",
  "Use only supplied details. Do not open links or guess their contents. If the subject is unclear, use the known action and any relevant identifier.",
  "Use sentence case in the user's language, not the language of quoted material. Preserve proper names. No emoji, trailing punctuation or labels.",
].join(" ");
const TITLE_RESULT_INSTRUCTION =
  'Return just a JSON object with a string "title" and a boolean "needsRefinement". Set needsRefinement to true only when the subject cannot yet be identified, for example an unexplained attachment or “fix this” without context. Missing implementation details do not make the subject unclear.';
const HISTORY_INSTRUCTION =
  "Read the user messages in order. Name their shared goal, or the new goal if the user explicitly changed direction. Use assistant replies only to clarify the subject. Ignore progress reports and incidental requests.";
const AUTOMATION_NAME_PROMPT =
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
  const slashCommand = visibleMessage.startsWith("/");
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
    source += `${source ? "\n" : ""}${truncateSessionTitleInput(text, remaining)}`;
  }
  if (!source && slashCommand) {
    return truncateSessionTitleInput(visibleMessage);
  }
  return truncateSessionTitleInput(source.trim());
}

type SessionTitleParams = {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: SessionEntry;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  currentUserMessage?: string;
  titleLinkSource?: string;
  userMessage: string;
  commitGuard?: SessionSourceAssertion;
  withSource?: WorktreeSourceStage;
  retryFailedJoin?: boolean;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  retryAfter?: Promise<void>;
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
}): boolean {
  const sourceText = params.userMessage.trim();
  return Boolean(sourceText && autoTitleSessionKind(params.sessionKey));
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
  const candidates = lines.filter(({ text }) => !text.endsWith(":"));
  const [first] = candidates;
  const chosen = (
    candidates.find(({ introduced }) => introduced) ??
    (first && first.text.length > DASHBOARD_SESSION_TITLE_MAX_CHARS
      ? candidates.slice(1).find(({ text }) => quotesExactly(first.text, text))
      : undefined) ??
    first ??
    lines[0]
  )?.text;
  if (!chosen || chosen.endsWith(":")) {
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

function normalizeTitleResult(raw: string, onRefinement?: (needed: boolean) => void) {
  const value = raw
    .trim()
    .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, "$1")
    .trim();
  const start = value.search(/\{\s*"/u);
  if (start < 0) {
    if (value.startsWith("{") || /^\[\s*(?:"|\{|\[|\])/u.test(value)) {
      return null;
    }
    return normalizeDashboardSessionTitle(value);
  }
  const end = value.lastIndexOf("}");
  if (end <= start || /^\[\s*$/u.test(value.slice(0, start))) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value.slice(start, end + 1));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("title" in parsed) ||
      typeof parsed.title !== "string"
    ) {
      return null;
    }
    const title = normalizeDashboardSessionTitle(parsed.title);
    if (title) {
      onRefinement?.("needsRefinement" in parsed && parsed.needsRefinement === true);
    }
    return title;
  } catch {
    return null;
  }
}

async function generateDashboardSessionTitle(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: DashboardSessionTitleModelEntry;
  sourceText: string;
  task?: "automation" | "history";
  onRefinement?: (needed: boolean) => void;
  linkSource?: string;
  streamParamsMode?: "preferred";
  utilityOnly?: boolean;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  retryAfter?: Promise<void>;
  onFallback?: () => void;
}): Promise<string | null> {
  let sourceText = params.sourceText;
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
  if (params.linkSource && /https:\/\/github\.com\//iu.test(params.linkSource)) {
    const { resolveSessionTitleLinks } = await import("./session-title-links.js");
    params.assertCurrent?.();
    params.abortSignal?.throwIfAborted();
    const links = await resolveSessionTitleLinks(params.linkSource, params.abortSignal);
    if (links) {
      sourceText = JSON.stringify({ request: sourceText, linkedIssues: links });
    }
  }
  const automation = params.task === "automation";
  const generateLabel = async (): Promise<string | null> => {
    try {
      const { generateConversationLabelWithFallback } =
        await import("../auto-reply/reply/conversation-label-generator.js");
      params.assertCurrent?.();
      params.abortSignal?.throwIfAborted();
      return await generateConversationLabelWithFallback({
        userMessage: sourceText,
        prompt: automation
          ? AUTOMATION_NAME_PROMPT
          : params.task === "history"
            ? `${DASHBOARD_SESSION_TITLE_PROMPT} ${HISTORY_INSTRUCTION}`
            : DASHBOARD_SESSION_TITLE_PROMPT,
        ...(!automation ? { outputInstruction: TITLE_RESULT_INSTRUCTION } : {}),
        cfg: params.cfg,
        agentId: params.agentId,
        ...(agentHarnessRuntimeOverride ? { agentHarnessRuntimeOverride } : {}),
        ...(utilityModelRef ? { utilityModelRef } : {}),
        regularModelRef,
        ...(preferredProfile ? { preferredProfile } : {}),
        streamParamsMode: params.streamParamsMode,
        normalizeLabel: automation
          ? normalizeDashboardSessionTitle
          : (raw) => normalizeTitleResult(raw, params.onRefinement),
        maxLength: DASHBOARD_SESSION_TITLE_MAX_CHARS,
        abortSignal: params.abortSignal,
        assertCurrent: params.assertCurrent,
        operatorAuthority: params.operatorAuthority,
        ...(params.utilityOnly ? { utilityOnly: true } : {}),
      });
    } catch {
      params.assertCurrent?.();
      params.abortSignal?.throwIfAborted();
    }
    return null;
  };
  let title = await generateLabel();
  if (!title && params.retryAfter) {
    await params.retryAfter;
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

export async function suggestSessionTitleFromHistory(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry: DashboardSessionTitleModelEntry;
  messages: readonly TitleMessage[];
  abortSignal?: AbortSignal;
  assertCurrent: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}) {
  const sourceText = formatSessionTitleContext(params.messages);
  if (!sourceText) {
    return null;
  }
  let needsRefinement = false;
  const title = await generateDashboardSessionTitle({
    ...params,
    sourceText,
    task: "history",
    streamParamsMode: "preferred",
    onRefinement: (needed) => {
      needsRefinement = needed;
    },
  });
  params.assertCurrent();
  params.abortSignal?.throwIfAborted();
  return title ? { title, needsRefinement } : null;
}

export async function prepareDashboardSessionTitle(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: DashboardSessionTitleModelEntry;
  userMessage: string;
  onRefinement?: (needed: boolean) => void;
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
    if (
      sourceText &&
      params.cfg.gateway?.controlUi?.automaticallyFetchFavicons !== false &&
      /https:\/\/github\.com\//iu.test(sourceText)
    ) {
      const { sessionTitleLinks } = await import("./session-title-links.js");
      if (sessionTitleLinks(sourceText).size) {
        return null;
      }
    }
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
  return sourceText
    ? await generateDashboardSessionTitle({ ...params, sourceText, task: "automation" })
    : null;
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
  const request = maybeGenerateSessionTitle(titleParams);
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
  const requestTarget = {
    ...scope,
    sessionId: params.sessionId,
  };
  const existing = sessionTitleRequests.get(requestTarget);
  if (existing) {
    const persisted = await (params.retryFailedJoin ? existing.catch(() => false) : existing);
    assertMemoryCurrent();
    return !persisted && params.retryFailedJoin
      ? await maybeGenerateSessionTitle({ ...params, retryFailedJoin: false })
      : false;
  }

  const finish = async (generation: Promise<string | null>, fallbackReady: boolean) => {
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
          if (current.sessionId !== params.sessionId || hasExplicitSessionName(current)) {
            return null;
          }
          if (!displayName) {
            return current.titleFallbackReady ? null : { titleFallbackReady: true };
          }
          persisted = true;
          return { displayName };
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

  const run = async (markStarted: () => void) => {
    const entry = await readSessionEntryReadOnlyInWorker(scope, assertMemoryCurrent);
    if (entry?.sessionId !== params.sessionId || hasExplicitSessionName(entry)) {
      return false;
    }
    markStarted();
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
    const transcriptSource = (
      await readSessionTitleFieldsFromTranscriptAsync(transcriptScope, { skillCommands })
    ).firstUserMessage;
    assertMemoryCurrent();
    const transcriptText = transcriptSource ?? "";
    const currentText = resolveSessionTitleSource(params.currentUserMessage ?? "", skillCommands);
    const sourceText =
      resolveSessionTitleSource(entry.pendingWorktree?.titleSource ?? "", skillCommands) ??
      (!transcriptText || (currentText && currentText === transcriptText)
        ? resolveSessionTitleSource(params.userMessage, skillCommands)
        : transcriptText);
    if (!sourceText) {
      return false;
    }

    const linkText =
      params.titleLinkSource && resolveSessionTitleSource(params.titleLinkSource, skillCommands);
    const normalizedSource = linkText ? sourceText.normalize("NFC") : undefined;
    const generate = (abortSignal?: AbortSignal) =>
      generateDashboardSessionTitle({
        cfg: params.cfg,
        agentId: params.agentId,
        entry: params.entry ?? entry,
        sourceText,
        linkSource:
          linkText &&
          (normalizedSource === linkText || normalizedSource?.startsWith(`${linkText}\n`)) &&
          !memory &&
          !entry.incognito &&
          autoTitleSessionKind(sessionKey) === "dashboard" &&
          params.cfg.gateway?.controlUi?.automaticallyFetchFavicons !== false
            ? linkText
            : undefined,
        streamParamsMode:
          autoTitleSessionKind(sessionKey) === "dashboard" ? "preferred" : undefined,
        operatorAuthority: params.operatorAuthority,
        ...(abortSignal ? { abortSignal } : {}),
        ...(params.retryAfter ? { retryAfter: params.retryAfter } : {}),
        onFallback: params.onFallback,
        ...(memory ? { assertCurrent: assertMemoryCurrent } : {}),
      });
    const withSource = params.withSource;
    if (!withSource) {
      params.commitGuard?.();
      return await finish(generate(), entry.titleFallbackReady === true);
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
        return await finish(pending.completion, entry.titleFallbackReady === true);
      },
      { cancelOnError: true },
    );
  };
  return await sessionTitleRequests.run(requestTarget, run, params.onTitleStateChanged);
}
