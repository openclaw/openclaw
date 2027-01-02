import { AsyncLocalStorage } from "node:async_hooks";
import { isValidBase64 } from "@openclaw/media-core/base64";
import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { racePromiseWithAbortSignal } from "../../packages/retry/src/index.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { AgentHarnessModelRequestPolicyError } from "../agents/harness/errors.js";
import { resolveAgentHarnessSelectionDecision } from "../agents/harness/selection-decision.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { createCrustaceanSlug } from "../agents/session-slug.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { withWorktreeSourceWait } from "../agents/worktrees/allocation.js";
import type { WorktreeSourceStage, WorktreeWaitBudget } from "../agents/worktrees/types.js";
import { getStandaloneSlashCommandName } from "../auto-reply/reply/reply-inline.js";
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
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDiagnosticsEnabled } from "../infra/diagnostic-events.js";
import { runWithBackgroundCompletionTrace } from "../infra/diagnostic-trace-propagation.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withTimeout } from "../infra/fs-safe.js";
import { runWithRetainedGatewayRootWork } from "../process/gateway-work-admission.js";
import { isDashboardSessionKey, parseAgentSessionKey } from "../sessions/session-key-utils.js";
import {
  SESSION_TITLE_OPENING_MAX_CHARS,
  SESSION_TITLE_SOURCE_MAX_CHARS,
  resolveSessionTitleSource,
  resolveTaskTitleSource,
} from "../sessions/session-title-source.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import {
  monotonicDeadlineAfter,
  monotonicNow,
  remainingMonotonicMs,
} from "../shared/monotonic-time.js";
import { isThinTitleOpening } from "../shared/session-title-opening.js";
import type { SkillCommandSpec } from "../skills/types.js";
import {
  ABSOLUTE_DEADLINE_EXPIRED,
  awaitWithinDeadline,
  scheduleAbsoluteDeadline,
} from "../utils/absolute-deadline.js";
import type { ChatAttachment } from "./chat-attachments.js";
import { sessionLog } from "./session-log.js";
import { resolveStoredSessionKeyForAgentStore } from "./session-store-key.js";
import {
  hasExplicitSessionName,
  resolveExplicitSessionName,
  sessionTitleRequests,
} from "./session-title-state.js";
import { readRecentSessionConversationTextAsync } from "./session-transcript-readers.js";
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
const SESSION_TITLE_REVIEW_AT_MESSAGE = 7;
const SESSION_TITLE_REFINE_PROMPT =
  "Decide whether a chat title still fits. The input has the current title and the user's messages, oldest first. If the title still covers the subject, even broadly, return it unchanged. Otherwise return a new title (3-6 words, max 60 characters) in the language of the messages, in sentence case, without emoji. Return only the title.";

export function sessionTitleModelDeadline(cfg: OpenClawConfig): number | undefined {
  const configured = resolveTimeoutMs("session-title", 0, cfg);
  return configured ? monotonicDeadlineAfter(configured) : undefined;
}

class SessionTitleBudget {
  readonly deadline: number | undefined;

  constructor(deadline: number | undefined) {
    this.deadline = deadline;
  }

  get remainingMs() {
    return this.deadline === undefined
      ? undefined
      : Math.max(0, Math.ceil(remainingMonotonicMs(this.deadline)));
  }

  get expired() {
    return this.remainingMs === 0;
  }

  wait<T>(start: () => Promise<T>) {
    return awaitWithinDeadline(start, this.deadline, monotonicNow);
  }
}

function sessionTitleWaitMs(cfg: OpenClawConfig, defaultWaitMs: number): number {
  const configured = resolveTimeoutMs("session-title", 0, cfg);
  return configured ? (addTimerTimeoutGraceMs(configured) ?? configured) : defaultWaitMs;
}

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
  expectedOccurrence?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  currentUserMessage?: string;
  userMessage: string;
  commitGuard?: SessionSourceAssertion;
  withSource?: WorktreeSourceStage;
  retryFailedJoin?: boolean;
  deadline?: number;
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

class SkillPreparationExpired extends Error {}

async function prepareTitleSkillCommands(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: SessionEntry;
  sessionKey?: string;
  budget: SessionTitleBudget;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<SkillCommandSpec[] | typeof ABSOLUTE_DEADLINE_EXPIRED> {
  const { prepareSkillCommandsForWorkspace } = await import("../skills/discovery/chat-commands.js");
  const assertCurrent = () => {
    params.assertCurrent?.();
    params.abortSignal?.throwIfAborted();
    if (params.budget.expired) {
      throw new SkillPreparationExpired();
    }
  };
  try {
    assertCurrent();
    return await prepareSkillCommandsForWorkspace(
      {
        cfg: params.cfg,
        agentId: params.agentId,
        workspaceDir: resolveAgentWorkspaceDir(params.cfg, params.agentId),
        sessionEntry: params.entry,
        sessionKey: params.sessionKey,
      },
      assertCurrent,
    );
  } catch (error) {
    if (error instanceof SkillPreparationExpired) {
      return ABSOLUTE_DEADLINE_EXPIRED;
    }
    throw error;
  }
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
  prompt?: string;
  streamParamsMode?: "preferred";
  utilityOnly?: boolean;
  budget: SessionTitleBudget;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  retryAfter?: Promise<unknown>;
  onBeforeRetry?: () => Promise<void>;
  onFallback?: () => void;
}): Promise<string | null> {
  const { budget } = params;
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
      const timeoutMs = budget.remainingMs ?? resolveTimeoutMs("session-title", 15_000, params.cfg);
      if (timeoutMs <= 0) {
        return null;
      }
      return await generateConversationLabelWithFallback({
        deadline: budget.deadline,
        timeoutMs,
        userMessage: sourceText,
        prompt: params.prompt ?? DASHBOARD_SESSION_TITLE_PROMPT,
        cfg: params.cfg,
        agentId: params.agentId,
        ...(agentHarnessRuntimeOverride ? { agentHarnessRuntimeOverride } : {}),
        ...(utilityModelRef ? { utilityModelRef } : {}),
        regularModelRef,
        ...(preferredProfile ? { preferredProfile } : {}),
        streamParamsMode: params.streamParamsMode,
        normalizeLabel: normalizeDashboardSessionTitle,
        maxLength: DASHBOARD_SESSION_TITLE_MAX_CHARS,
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
  const attempt = async () => {
    const result = await budget.wait(() => trackAsyncWork(generateLabel));
    params.assertCurrent?.();
    params.abortSignal?.throwIfAborted();
    return result === ABSOLUTE_DEADLINE_EXPIRED ? null : result;
  };
  const generate = async () => {
    let title = await attempt();
    if (!title && retryAfter && !budget.expired) {
      const ready = retryAfter;
      await params.onBeforeRetry?.();
      const result = await budget.wait(() =>
        racePromiseWithAbortSignal(ready, params.abortSignal, (signal) => signal.reason).then(
          () => true,
        ),
      );
      params.assertCurrent?.();
      params.abortSignal?.throwIfAborted();
      if (result !== ABSOLUTE_DEADLINE_EXPIRED) {
        title = await attempt();
      }
    }
    if (title) {
      return title;
    }
    params.onFallback?.();
    return null;
  };
  return isDiagnosticsEnabled(params.cfg)
    ? runWithBackgroundCompletionTrace("conversation-label", generate, (title) => title === null)
    : generate();
}

export async function prepareDashboardSessionTitle(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: DashboardSessionTitleModelEntry;
  userMessage: string;
  deadline?: number;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}): Promise<string | null> {
  const budget = new SessionTitleBudget(params.deadline ?? sessionTitleModelDeadline(params.cfg));
  try {
    let sourceText = resolveSessionTitleSource(params.userMessage);
    if (!sourceText) {
      const commands = await budget.wait(() =>
        prepareTitleSkillCommands({
          cfg: params.cfg,
          agentId: params.agentId,
          budget,
          abortSignal: params.abortSignal,
          assertCurrent: params.assertCurrent,
        }),
      );
      if (commands !== ABSOLUTE_DEADLINE_EXPIRED) {
        sourceText = resolveSessionTitleSource(params.userMessage, commands);
      }
    }
    return sourceText
      ? await generateDashboardSessionTitle({
          ...params,
          budget,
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
  deadline: number;
  abortSignal?: AbortSignal;
  operatorAuthority: AdmittedRunOperatorAuthority;
}): Promise<string | null> {
  const sourceText = resolveSessionTitleSource(params.message);
  const budget = new SessionTitleBudget(params.deadline);
  return sourceText ? await generateDashboardSessionTitle({ ...params, budget, sourceText }) : null;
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
    await withTimeout(
      request,
      sessionTitleWaitMs(params.cfg, WORKTREE_SESSION_TITLE_WAIT_MS),
      "worktree title generation",
    );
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

function observeOpeningReply(reply: SessionTitleParams["openingReply"]) {
  if (!reply) {
    return undefined;
  }
  let visibleAt: number | undefined;
  void reply.then(
    (text) => {
      if (text && text.trim()) {
        visibleAt = monotonicNow();
      }
    },
    () => {},
  );
  return (deadline?: number) =>
    visibleAt !== undefined && (deadline === undefined || visibleAt < deadline);
}

export async function maybeGenerateDashboardSessionTitle(
  params: SessionTitleParams,
): Promise<boolean> {
  const replyObserved = observeOpeningReply(params.openingReply);
  if (!isDashboardSessionTitleCandidate(params)) {
    return false;
  }
  return await requestSessionTitle({ ...params, retryFailedJoin: true }, replyObserved);
}

export async function maybeRefineSessionTitle(
  params: Pick<
    SessionTitleParams,
    | "cfg"
    | "agentId"
    | "sessionId"
    | "expectedOccurrence"
    | "sessionKey"
    | "storePath"
    | "onTitleStateChanged"
    | "operatorAuthority"
  >,
): Promise<boolean> {
  if (!params.cfg.session?.refineTitles || !isDashboardSessionKey(params.sessionKey)) {
    return false;
  }
  const { operatorAuthority, sessionId } = params;
  const signal = operatorAuthority?.signal;
  const sessionKey = resolveStoredSessionKeyForAgentStore(params);
  const scope = { agentId: params.agentId, sessionKey, storePath: params.storePath };
  const readPending = async (expected = params.expectedOccurrence) => {
    const entry = await readSessionEntryReadOnlyInWorker(scope, () => {});
    return entry?.sessionId === sessionId &&
      entry.$titleReviewPending &&
      (!expected || isSameSessionOccurrence(entry, expected))
      ? entry
      : undefined;
  };
  const admitted = await readPending();
  if (!admitted) {
    return false;
  }
  const recent = await readRecentSessionConversationTextAsync(
    { ...scope, sessionId },
    { role: "user", limit: 20 },
  );
  const messages = recent.flatMap(({ text }) =>
    getStandaloneSlashCommandName(stripInboundMetadata(text))
      ? []
      : (resolveTaskTitleSource(text) ?? []),
  );
  if (messages.length < SESSION_TITLE_REVIEW_AT_MESSAGE) {
    return false;
  }
  return await sessionTitleRequests.run(
    { ...scope, sessionId },
    async () => {
      const entry = await readPending(admitted);
      if (!entry) {
        return false;
      }
      const isAutomatic = (current: SessionEntry) =>
        current.displayName === entry.displayName && !current.label?.trim();
      const title =
        entry.displayName && isAutomatic(entry)
          ? await generateDashboardSessionTitle({
              cfg: params.cfg,
              agentId: params.agentId,
              entry,
              prompt: SESSION_TITLE_REFINE_PROMPT,
              utilityOnly: true,
              operatorAuthority,
              abortSignal: signal,
              sourceText: [
                `Current title: ${entry.displayName}`,
                ...messages.map((text) => `User: ${truncateUtf16Safe(text, 300)}`),
              ].join("\n"),
              budget: new SessionTitleBudget(sessionTitleModelDeadline(params.cfg)),
            })
          : undefined;
      let changed = false;
      await patchSessionEntryCore(
        scope,
        (current) => {
          if (!isSameSessionOccurrence(current, entry)) {
            return null;
          }
          changed = Boolean(title) && title !== entry.displayName && isAutomatic(current);
          return {
            $titleReviewPending: undefined,
            ...(title && changed ? { displayName: title } : {}),
          };
        },
        {
          signal,
          preserveActivity: true,
          requireWriteSuccess: true,
          ...sessionEntryCommitGuardOptions(
            composeSessionSourceAssertion([() => signal?.throwIfAborted()]),
          ),
        },
      );
      return changed;
    },
    params.onTitleStateChanged,
  );
}

export async function maybeGenerateSessionTitle(params: SessionTitleParams): Promise<boolean> {
  return await requestSessionTitle(params, observeOpeningReply(params.openingReply));
}

async function requestSessionTitle(
  params: SessionTitleParams,
  replyObserved: ReturnType<typeof observeOpeningReply>,
): Promise<boolean> {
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
  const budget = new SessionTitleBudget(
    params.deadline ??
      (!existing || params.retryFailedJoin ? sessionTitleModelDeadline(params.cfg) : undefined),
  );
  const { deadline } = budget;
  if (existing) {
    const persisted = await budget.wait(() =>
      params.retryFailedJoin ? existing.catch(() => false) : existing,
    );
    assertMemoryCurrent();
    return persisted === false && params.retryFailedJoin && !budget.expired
      ? await requestSessionTitle({ ...params, deadline, retryFailedJoin: false }, replyObserved)
      : false;
  }

  const sessionKind = autoTitleSessionKind(sessionKey);
  const dashboard = sessionKind === "dashboard";
  const native = sessionKind === "native";
  const sourceAcquisition = () => {
    const maxWaitMs = budget.remainingMs;
    return maxWaitMs === undefined ? undefined : { maxWaitMs };
  };
  const persistTitle = async (
    entry: SessionEntry,
    modelTitle: string | null,
    signal = native ? getAsyncWorkSignal() : undefined,
    canAdmitFallback?: () => boolean,
  ) => {
    if (!modelTitle && !native && entry.titleFallbackReady) {
      return false;
    }
    const persist = async (
      assertSourceCurrent?: SessionSourceAssertion,
    ): Promise<"title" | "fallback" | "expired" | false> => {
      const assertCommitAllowed = composeSessionSourceAssertion([
        params.commitGuard,
        assertSourceCurrent,
        signal ? () => signal.throwIfAborted() : undefined,
        ...(memory ? [assertMemoryCurrent] : []),
      ]);
      if (assertSourceCurrent) {
        assertCommitAllowed?.();
      }
      if (modelTitle && !sessionKind && budget.expired) {
        return false;
      }
      const guards = sessionEntryCommitGuardOptions(assertCommitAllowed);
      let awaitingAdmission = false;
      let refusal: Error | undefined;
      let persisted: "title" | "fallback" | false = false;
      try {
        const committed = await patchSessionEntryCore(
          scope,
          (current) => {
            if (!isSameSessionOccurrence(current, entry) || hasExplicitSessionName(current)) {
              return null;
            }
            const timelyTitle = modelTitle && !budget.expired ? modelTitle : null;
            awaitingAdmission = Boolean(timelyTitle || canAdmitFallback);
            const displayName = timelyTitle ?? (native ? createCrustaceanSlug() : null);
            if (displayName) {
              persisted = "title";
              return {
                displayName,
                ...(timelyTitle && dashboard && params.cfg.session?.refineTitles
                  ? { $titleReviewPending: true as const }
                  : {}),
              };
            }
            if ((modelTitle && !dashboard) || current.titleFallbackReady) {
              return null;
            }
            persisted = "fallback";
            return { titleFallbackReady: true };
          },
          {
            signal,
            preserveActivity: true,
            requireWriteSuccess: true,
            ...guards,
            workerGuard: {
              ...guards.workerGuard,
              assertMutationAllowed: () => {
                if (awaitingAdmission) {
                  if (canAdmitFallback ? !canAdmitFallback() : budget.expired) {
                    refusal = new Error("Session title no longer eligible at writer admission");
                    throw refusal;
                  }
                  awaitingAdmission = false;
                }
              },
            },
          },
        );
        return committed ? persisted : false;
      } catch (error) {
        if (refusal && error === refusal) {
          return canAdmitFallback ? false : "expired";
        }
        throw error;
      }
    };
    return params.withSource
      ? await params.withSource((source) => persist(source.assertCurrent), sourceAcquisition())
      : await persist();
  };

  const run = async (markStarted: (started?: boolean) => void) => {
    const expected = params.expectedOccurrence ?? params.entry;
    const readTarget = async () => {
      const current = await readSessionEntryReadOnlyInWorker(scope, assertMemoryCurrent);
      return current?.sessionId === params.sessionId &&
        (!expected || isSameSessionOccurrence(current, expected)) &&
        !hasExplicitSessionName(current)
        ? current
        : undefined;
    };
    let initialRead: ReturnType<typeof readTarget> | undefined;
    const entry = await budget.wait(
      () =>
        (initialRead = racePromiseWithAbortSignal(
          readTarget,
          getAsyncWorkSignal(),
          (s) => s.reason,
        )),
    );
    if (!entry) {
      return false;
    }
    const deferred = Boolean(params.openingReply);
    const replyOnly = deferred && !params.userMessage.trim();
    const openingSource = (
      target: SessionEntry,
      skillCommands?: SkillCommandSpec[],
      transcriptText = "",
    ) => {
      const worktreeSource = replyOnly
        ? null
        : resolveSessionTitleSource(target.pendingWorktree?.titleSource ?? "", skillCommands);
      if (worktreeSource) {
        return deferred &&
          transcriptText &&
          worktreeSource !== transcriptText &&
          !worktreeSource.startsWith(`${transcriptText}\n`)
          ? transcriptText
          : worktreeSource;
      }
      return transcriptText &&
        resolveSessionTitleSource(params.currentUserMessage ?? "", skillCommands) !== transcriptText
        ? transcriptText
        : resolveSessionTitleSource(params.userMessage, skillCommands);
    };
    const canFallBack = (
      target: SessionEntry,
      skillCommands?: SkillCommandSpec[],
      transcriptText = "",
    ) =>
      dashboard ||
      (native &&
        (replyObserved?.(deadline) ||
          Boolean(
            deferred && !transcriptText
              ? resolveSessionTitleSource(params.userMessage, skillCommands)
              : openingSource(target, skillCommands, transcriptText),
          )));
    const warnFallback = (error: unknown) => {
      sessionLog.warn(`Dashboard title fallback failed: ${formatErrorMessage(error)}`);
    };
    const startFallback = async () => {
      const owner = sessionTitleRequests.get(requestTarget);
      const canAdmitFallback = native
        ? () => {
            const current = sessionTitleRequests.get(requestTarget);
            return !current || current === owner;
          }
        : undefined;
      const write = trackAsyncWork(() =>
        runWithRetainedGatewayRootWork(async () => {
          const target = entry === ABSOLUTE_DEADLINE_EXPIRED ? await initialRead : entry;
          if (!target || !canFallBack(target) || canAdmitFallback?.() === false) {
            return;
          }
          if (dashboard && target.titleFallbackReady) {
            if (sessionTitleRequests.get(requestTarget) === owner) {
              markStarted(false);
            }
            return;
          }
          const signal = getAsyncWorkSignal();
          signal?.throwIfAborted();
          assertCurrent();
          assertMemoryCurrent();
          const stored = await persistTitle(target, null, signal, canAdmitFallback);
          if (
            sessionTitleRequests.get(requestTarget) === owner &&
            sessionTitleRequests.isPending(requestTarget)
          ) {
            markStarted(false);
          } else if (stored) {
            params.onTitleStateChanged?.();
          }
        }),
      );
      if ((await budget.wait(() => write)) === ABSOLUTE_DEADLINE_EXPIRED) {
        void write.catch(warnFallback);
      }
    };
    if (entry === ABSOLUTE_DEADLINE_EXPIRED) {
      if (initialRead && (dashboard || (native && expected))) {
        await startFallback();
      }
      return false;
    }
    let fallback: Promise<void> | undefined;
    const publishFallback = (beforeRetry = false) => {
      const work = (fallback ??= startFallback());
      return beforeRetry && !memory && !params.commitGuard
        ? work.catch((error: unknown) => {
            getAsyncWorkSignal()?.throwIfAborted();
            fallback = undefined;
            warnFallback(error);
          })
        : work;
    };
    const finish = async (title: string | null) => {
      if (!title && dashboard) {
        await publishFallback();
        return false;
      }
      if (!sessionKind && budget.expired) {
        return false;
      }
      const attempt = await persistTitle(entry, title);
      const stored =
        attempt === "expired" && sessionKind
          ? await persistTitle(entry, null, getAsyncWorkSignal())
          : attempt;
      if (stored === "fallback" && !sessionTitleRequests.isPending(requestTarget)) {
        params.onTitleStateChanged?.();
      }
      return stored === "title";
    };
    const finishExpired = (commands?: SkillCommandSpec[], transcriptText?: string) =>
      canFallBack(entry, commands, transcriptText) ? finish(null) : false;
    if (deferred && dashboard) {
      await publishFallback();
    } else {
      markStarted(!deferred);
    }
    const skillCommands = replyOnly
      ? []
      : await budget.wait(() =>
          prepareTitleSkillCommands({
            cfg: params.cfg,
            agentId: params.agentId,
            entry,
            sessionKey,
            budget,
            abortSignal: getAsyncWorkSignal(),
            assertCurrent: assertMemoryCurrent,
          }),
        );
    if (skillCommands === ABSOLUTE_DEADLINE_EXPIRED) {
      return await finishExpired();
    }
    const transcriptScope = {
      agentId: params.agentId,
      sessionEntry: entry,
      sessionId: params.sessionId,
      sessionKey,
      storePath: params.storePath,
    };
    const transcript = replyOnly
      ? null
      : await budget.wait(() =>
          readSessionTitleFieldsFromTranscriptAsync(transcriptScope, { skillCommands }),
        );
    if (transcript === ABSOLUTE_DEADLINE_EXPIRED) {
      return await finishExpired(skillCommands);
    }
    assertMemoryCurrent();
    const transcriptText = transcript?.firstUserMessage ?? "";
    const sourceText = openingSource(entry, skillCommands, transcriptText);
    if (!sourceText && !deferred) {
      return false;
    }

    let titleSource = sourceText ?? "";
    const openingReply = params.openingReply;
    if (openingReply) {
      const reply = await budget.wait(() => openingReply);
      if (reply === ABSOLUTE_DEADLINE_EXPIRED) {
        return await finishExpired(skillCommands, transcriptText);
      }
      if (!reply && (dashboard || !sourceText)) {
        return false;
      }
      const current = await budget.wait(() =>
        readSessionEntryReadOnlyInWorker(scope, assertMemoryCurrent),
      );
      if (current === ABSOLUTE_DEADLINE_EXPIRED) {
        return await finishExpired(skillCommands, transcriptText);
      }
      if (!current || !isSameSessionOccurrence(entry, current) || hasExplicitSessionName(current)) {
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
        budget,
        streamParamsMode: dashboard ? "preferred" : undefined,
        operatorAuthority: params.operatorAuthority,
        ...(abortSignal ? { abortSignal } : {}),
        ...(!deferred && params.retryAfter
          ? {
              retryAfter: params.retryAfter,
              onBeforeRetry:
                dashboard && !params.withSource ? () => publishFallback(true) : undefined,
            }
          : {}),
        onFallback: params.onFallback,
        ...(memory ? { assertCurrent: assertMemoryCurrent } : {}),
      });
    const withSource = params.withSource;
    if (!withSource) {
      params.commitGuard?.();
      return await finish(await generate());
    }
    return await runWithAsyncWorkResources(
      async () => {
        const runInGenerationContext = AsyncLocalStorage.snapshot();
        const acquisition = sourceAcquisition();
        if (acquisition?.maxWaitMs === 0) {
          return native && (await finishExpired(skillCommands, transcriptText));
        }
        const pending = await withSource((source) => {
          params.commitGuard?.();
          source.assertCurrent();
          const completion = runInGenerationContext(() =>
            trackAsyncWork(() => generate(getAsyncWorkSignal())),
          );
          void completion.catch(() => undefined);
          return { completion };
        }, acquisition);
        return await finish(await pending.completion);
      },
      { cancelOnError: true },
    );
  };
  return await sessionTitleRequests.run(
    requestTarget,
    async (markStarted) => {
      if (deadline === undefined) {
        return await run(markStarted);
      }
      const cancel = scheduleAbsoluteDeadline(deadline, () => markStarted(false), monotonicNow, {
        unref: true,
      });
      try {
        return await run((started = true) => markStarted(started && !budget.expired));
      } finally {
        cancel();
      }
    },
    params.onTitleStateChanged,
  );
}
