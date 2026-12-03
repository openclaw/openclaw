import { AsyncLocalStorage } from "node:async_hooks";
import { isValidBase64 } from "@openclaw/media-core/base64";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveSessionRuntimeOverrideForProvider } from "../agents/session-runtime-compat.js";
import { createCrustaceanSlug } from "../agents/session-slug.js";
import { resolveUtilityModelSelectionForAgent } from "../agents/utility-model.js";
import { withWorktreeSourceWait } from "../agents/worktrees/allocation.js";
import type { WorktreeSourceStage, WorktreeWaitBudget } from "../agents/worktrees/types.js";
import { settledOpeningTitle } from "../config/sessions/opening-title.js";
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
  CHECK_REFINED_TITLE_PROMPT,
  DASHBOARD_SESSION_TITLE_MAX_CHARS,
  DASHBOARD_SESSION_TITLE_PROMPT,
  normalizeDashboardSessionTitle,
  normalizeTitleDecision,
  isUnspecifiedTitleOpening,
  REFINE_TITLE_PROMPT,
} from "../sessions/session-title-generation.js";
import {
  SESSION_TITLE_SOURCE_MAX_CHARS,
  resolveSessionTitleSource,
} from "../sessions/session-title-source.js";
import { runWithAsyncWorkResources } from "../shared/async-work-resources.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import type { SkillCommandSpec } from "../skills/types.js";
import type { ChatAttachment } from "./chat-attachments.js";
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
  | "authProfileOverride"
  | "model"
  | "modelOverride"
  | "modelProvider"
  | "modelSelectionLocked"
  | "providerOverride"
>;

const WORKTREE_SESSION_TITLE_WAIT_MS = 30_000;

function decodeTextAttachmentPrefix(attachment: ChatAttachment, maxChars: number): string | null {
  const mimeType = attachment.mimeType?.trim().toLowerCase();
  const content = attachment.content;
  if (!mimeType?.startsWith("text/") || typeof content !== "string" || !content) {
    return null;
  }
  if (!isValidBase64(content)) {
    return null;
  }
  // Three UTF-8 bytes per UTF-16 code unit plus one partial code point is sufficient
  // to fill the title cap without decoding a multi-megabyte pasted attachment.
  const maxBase64Chars = Math.ceil((maxChars * 3 + 3) / 3) * 4;
  const truncated = content.length > maxBase64Chars;
  const prefixLength = truncated ? maxBase64Chars : content.length;
  const prefix = content.slice(0, prefixLength);
  const bytes = Buffer.from(prefix, "base64");
  try {
    // Streaming mode withholds an incomplete trailing code point while still
    // rejecting malformed UTF-8 inside the bounded prefix.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated });
  } catch {
    return null;
  }
}

/** Builds the bounded model source shared by dashboard and worktree titles. */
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
  sessionId: string;
  sessionKey: string;
  storePath: string;
  currentUserMessage?: string;
  messageId?: string;
  openingContext?: string;
  refineOnly?: boolean;
  userMessage: string;
  commitGuard?: SessionSourceAssertion;
  withSource?: WorktreeSourceStage;
  retryFailedJoin?: boolean;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  /** Settles with the turn this title overlapped; a failed label retries once after it. */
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

/** True when this interactive chat key should receive an automatic topic title. */
export function isDashboardSessionTitleCandidate(params: {
  sessionKey: string;
  userMessage: string;
}): boolean {
  const sourceText = params.userMessage.trim();
  return Boolean(sourceText && autoTitleSessionKind(params.sessionKey));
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

async function generateDashboardSessionTitle(params: {
  cfg: OpenClawConfig;
  agentId: string;
  entry?: DashboardSessionTitleModelEntry;
  sourceText: string;
  response?: { prompt: string; normalizeLabel: (raw: string) => string | null; maxLength?: number };
  utilityOnly?: boolean;
  abortSignal?: AbortSignal;
  assertCurrent?: () => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  retryAfter?: Promise<void>;
  onFallback?: () => void;
}): Promise<string | null> {
  const sourceText = params.sourceText;
  const sourceSignal = params.operatorAuthority?.signal;
  const abortSignal =
    params.abortSignal && sourceSignal
      ? AbortSignal.any([params.abortSignal, sourceSignal])
      : (params.abortSignal ?? sourceSignal);
  const primary = resolveSessionUtilityPrimary(params.cfg, params.agentId, params.entry);
  if (!primary) {
    // No configured model can write a title; report it like a failed model.
    params.onFallback?.();
    return null;
  }
  const agentHarnessRuntimeOverride = resolveSessionRuntimeOverrideForProvider({
    provider: primary.primaryProvider,
    entry: params.entry,
    cfg: params.cfg,
  });
  const { preferredProfile, primaryModelRef: regularModelRef } = primary;
  // A role that refuses every utility model skips the utility pass without an attempt;
  // the regular pass below is the session's own permitted model.
  const utility = resolveUtilityModelSelectionForAgent({
    cfg: params.cfg,
    agentId: params.agentId,
    ...primary,
    modelPolicy: params.operatorAuthority?.modelPolicy,
  });
  const utilityModelRef = "modelRef" in utility ? utility.modelRef : undefined;
  const generateLabel = async (): Promise<string | null> => {
    try {
      const { generateConversationLabelWithFallback } =
        await import("../auto-reply/reply/conversation-label-generator.js");
      params.assertCurrent?.();
      abortSignal?.throwIfAborted();
      return await generateConversationLabelWithFallback({
        userMessage: sourceText,
        prompt: params.response?.prompt ?? DASHBOARD_SESSION_TITLE_PROMPT,
        ...(params.response
          ? {
              outputInstruction:
                "Return exactly the plain-text output format requested above, without JSON, explanation or code fences.",
            }
          : {}),
        cfg: params.cfg,
        agentId: params.agentId,
        ...(agentHarnessRuntimeOverride ? { agentHarnessRuntimeOverride } : {}),
        ...(utilityModelRef ? { utilityModelRef } : {}),
        regularModelRef,
        ...(preferredProfile ? { preferredProfile } : {}),
        normalizeLabel: params.response?.normalizeLabel ?? normalizeDashboardSessionTitle,
        maxLength: params.response?.maxLength ?? DASHBOARD_SESSION_TITLE_MAX_CHARS,
        abortSignal,
        assertCurrent: params.assertCurrent,
        operatorAuthority: params.operatorAuthority,
        ...(params.utilityOnly ? { utilityOnly: true } : {}),
      });
    } catch {
      params.assertCurrent?.();
      abortSignal?.throwIfAborted();
    }
    return null;
  };
  let title = await generateLabel();
  // A model that serves one request at a time queues this label behind the reply it
  // overlapped, so the label can time out before that slot frees. Retry once after it.
  if (!title && params.retryAfter) {
    await params.retryAfter;
    params.assertCurrent?.();
    abortSignal?.throwIfAborted();
    title = await generateLabel();
  }
  if (title) {
    return title;
  }
  // The caller decides how to present an exhausted attempt. Never turn a raw prompt into a branch name.
  params.onFallback?.();
  return null;
}

/** Prepares a creation draft's title without creating or updating a session. */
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
    // Passing a speculative result as displayName makes it indistinguishable from
    // an explicit name. Leave only a known social opening to the committed writer.
    return sourceText && !isUnspecifiedTitleOpening(sourceText)
      ? await generateDashboardSessionTitle({ ...params, sourceText, utilityOnly: true })
      : null;
  } catch {
    params.assertCurrent?.();
    params.abortSignal?.throwIfAborted();
    // Speculation is optional; a failed utility pass must not invent a title.
    return null;
  }
}

/** Names a new automation from its prompt with the session title models, or null to keep the caller's name. */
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

/** Worktree callers bound their own wait without cancelling another naming owner's request. */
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

/** A channel passes its admitted request, not the quoted thread body. This operation
 * never opens a window or names a previously unnamed row. */
export async function maybeRefineSessionTitle(
  params: SessionTitleParams & { messageId: string },
): Promise<boolean> {
  return await maybeGenerateSessionTitle({ ...params, refineOnly: true });
}

/** Joins existing work; only the caller that persists a title returns true. */
export async function maybeGenerateSessionTitle(params: SessionTitleParams): Promise<boolean> {
  const sessionKey = resolveStoredSessionKeyForAgentStore(params);
  const scope = { agentId: params.agentId, sessionKey, storePath: params.storePath };
  using holds = new DisposableStack();
  const release = params.operatorAuthority?.retain?.();
  if (release) {
    holds.defer(release);
  }
  const signal = params.operatorAuthority?.signal;
  const assertCurrent = () => {
    signal?.throwIfAborted();
    params.commitGuard?.();
  };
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
    if (params.messageId) {
      // A distinct accepted message arriving during opening inference still owns its
      // place in the early window. Replays are identified by the persisted message ID.
      return await maybeGenerateSessionTitle({ ...params, retryFailedJoin: false });
    }
    // A failed join can retry once with fresh session state and this caller's authority.
    return !persisted && params.retryFailedJoin
      ? await maybeGenerateSessionTitle({ ...params, retryFailedJoin: false })
      : false;
  }

  let provisionalOpening: SessionEntry["openingTitle"];
  const finish = async (generation: Promise<string | null>, fallbackReady: boolean) => {
    // Shipped native clients read saved names, not the dashboard's derived title.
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
        ...(signal ? [() => signal.throwIfAborted()] : []),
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
            // Record the outcome, never the prompt or a synthetic branch name.
            return current.titleFallbackReady ? null : { titleFallbackReady: true };
          }
          persisted = true;
          return {
            displayName,
            ...(provisionalOpening ? { openingTitle: provisionalOpening } : {}),
          };
        },
        {
          // Naming is metadata, not activity that should reorder the sidebar.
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
    // Own this session's eligibility read too. Otherwise a read of the unnamed
    // row could return after the winning title is committed and its request evicted.
    const entry = await readSessionEntryReadOnlyInWorker(scope, assertMemoryCurrent);
    if (entry?.sessionId !== params.sessionId) {
      return false;
    }
    if (entry.displayName && entry.openingTitle?.remaining && params.messageId && !entry.label) {
      const currentTitle = entry.displayName;
      const window = entry.openingTitle;
      const messageId = params.messageId;
      const source = resolveSessionTitleSource(params.userMessage);
      if (window.lastMessageId === messageId) {
        return false;
      }
      // Worktree preparation can write the opening before its first chat input has an ID.
      // Match only that first delivery, not every later repetition of the same words.
      const deliversOpening = source !== null && window.openingSourceHash === sha256Hex(source);
      const options = {
        preserveActivity: true,
        requireWriteSuccess: true,
        ...sessionEntryCommitGuardOptions(
          composeSessionSourceAssertion([
            params.commitGuard,
            ...(signal ? [() => signal.throwIfAborted()] : []),
            ...(memory ? [assertMemoryCurrent] : []),
          ]),
        ),
      };
      const claim = { remaining: 0 as const, kind: window.kind, lastMessageId: messageId };
      let claimed = false;
      await patchSessionEntryCore(
        scope,
        (current) => {
          claimed =
            current.sessionId === entry.sessionId &&
            current.lifecycleRevision === entry.lifecycleRevision &&
            !current.label &&
            current.displayName === currentTitle &&
            current.openingTitle?.remaining === window.remaining &&
            current.openingTitle.lastMessageId === window.lastMessageId;
          return claimed
            ? {
                openingTitle: deliversOpening
                  ? { remaining: window.remaining, kind: window.kind, lastMessageId: messageId }
                  : claim,
              }
            : null;
        },
        options,
      );
      if (!claimed || deliversOpening) {
        return false;
      }
      // Spend before inference. A crash leaves a closed window rather than inviting a
      // later unrelated task to rename the session after restart.
      let decision: string | null = "WAIT";
      let title: string | undefined;
      if (source && !isUnspecifiedTitleOpening(source)) {
        const model = {
          cfg: params.cfg,
          agentId: params.agentId,
          entry,
          operatorAuthority: params.operatorAuthority,
          ...(memory ? { assertCurrent: assertMemoryCurrent } : {}),
        };
        const task = { currentTitle, latestUser: source };
        decision = await generateDashboardSessionTitle({
          ...model,
          sourceText: JSON.stringify({
            ...(window.kind === "thread"
              ? {
                  sourcePost: truncateUtf16Safe(
                    params.openingContext ?? currentTitle,
                    SESSION_TITLE_SOURCE_MAX_CHARS,
                  ),
                }
              : {}),
            latestUser: source,
          }),
          response: {
            prompt: REFINE_TITLE_PROMPT,
            normalizeLabel: normalizeTitleDecision,
            maxLength: DASHBOARD_SESSION_TITLE_MAX_CHARS + "RENAME: ".length,
          },
        });
        const proposal = decision?.startsWith("RENAME: ")
          ? decision.slice("RENAME: ".length)
          : undefined;
        if (
          proposal &&
          proposal.localeCompare(currentTitle, undefined, {
            sensitivity: "base",
            ignorePunctuation: true,
          }) !== 0
        ) {
          // A short answer can look like a title. Check only a proposed change, not every turn.
          decision = await generateDashboardSessionTitle({
            ...model,
            sourceText: JSON.stringify({ ...task, proposedTitle: proposal }),
            response: {
              prompt: CHECK_REFINED_TITLE_PROMPT,
              normalizeLabel: (raw) => (raw === "ACCEPT" || raw === "WAIT" ? raw : "KEEP"),
              maxLength: "ACCEPT".length,
            },
          });
          if (decision === "ACCEPT") title = proposal;
        }
      }
      let renamed = false;
      await patchSessionEntryCore(
        scope,
        (current) => {
          if (
            current.sessionId !== entry.sessionId ||
            current.lifecycleRevision !== entry.lifecycleRevision ||
            current.label ||
            current.displayName !== currentTitle ||
            current.openingTitle?.remaining !== 0 ||
            current.openingTitle.lastMessageId !== messageId
          ) {
            return null;
          }
          renamed = title !== undefined;
          return {
            ...(renamed ? { displayName: title } : {}),
            openingTitle:
              decision === "WAIT" && window.remaining === 2
                ? { remaining: 1, kind: window.kind, lastMessageId: messageId }
                : settledOpeningTitle(window),
          };
        },
        options,
      );
      if (renamed) {
        params.onTitleStateChanged?.();
      }
      return renamed;
    }
    if (params.refineOnly || hasExplicitSessionName(entry)) {
      return false;
    }
    markStarted();
    // Select the first usable task, not an earlier control-only turn. Carry the
    // same prepared command metadata through history selection and generation.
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
    // A first-turn transcript may win the persistence race before title work starts.
    // When it is the current turn, retain the supplied attachment-enriched source.
    const sourceText =
      resolveSessionTitleSource(entry.pendingWorktree?.titleSource ?? "", skillCommands) ??
      (!transcriptText || (currentText && currentText === transcriptText)
        ? resolveSessionTitleSource(params.userMessage, skillCommands)
        : transcriptText);
    if (!sourceText) {
      return false;
    }

    if (
      isUnspecifiedTitleOpening(sourceText) &&
      sourceText.length < SESSION_TITLE_SOURCE_MAX_CHARS &&
      resolveSessionTitleSource(params.userMessage, skillCommands) === sourceText &&
      (!transcriptText || currentText === transcriptText)
    ) {
      provisionalOpening = {
        remaining: 2,
        ...(params.messageId
          ? { lastMessageId: params.messageId }
          : { openingSourceHash: sha256Hex(sourceText) }),
      };
    }
    const generate = (abortSignal?: AbortSignal) =>
      generateDashboardSessionTitle({
        cfg: params.cfg,
        agentId: params.agentId,
        entry: params.entry ?? entry,
        sourceText,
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
          // Release source custody during inference; reacquire it only to persist.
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
