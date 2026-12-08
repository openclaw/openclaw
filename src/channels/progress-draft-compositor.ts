import type {
  ChannelProgressDraftCompositorLine,
  ChannelProgressDraftCompositorSnapshot,
  ChannelProgressDraftCompositorParams,
  ChannelProgressDraftNoteOptions,
} from "./progress-draft-compositor.types.js";
import {
  createProgressDraftDiffStatTracker,
  formatChannelProgressDraftDiffStat,
} from "./progress-draft-diffstat.js";
import {
  createChannelProgressDraftEventHandlers,
  routePreparedProgressItem,
} from "./progress-draft-events.js";
import { createChannelProgressDraftGate } from "./progress-draft-gate.js";
import { removeChannelProgressDraftLine } from "./progress-draft-lines.js";
import {
  createProgressDraftSnapshotState,
  snapshotProgressDraftState,
} from "./progress-draft-snapshot.js";
import {
  formatReasoningProgressDisplayLine,
  createReasoningProgressAccumulator,
  normalizeCommentaryProgressText,
  resolveCommentaryLineId,
  sanitizeProgressStatusText,
} from "./progress-draft-status-text.js";
import { createProgressDraftToolRuns } from "./progress-draft-tool-runs.js";
import { projectChannelWorkStatus } from "./progress-draft-work-status.js";
import { settleProgressVisibilityCallbackResult } from "./progress-visibility.js";
import {
  type AgentPlanStep,
  type ChannelProgressDraftLine,
  formatChannelProgressDraftTextForStreaming,
  isChannelProgressAttentionLine,
  isChannelProgressPriorityLine,
  isChannelProgressDraftWorkToolName,
  mergeChannelProgressDraftLineForStreaming,
  normalizeChannelProgressDraftLineIdentity,
  resolveChannelProgressDraftMaxLineChars,
  resolveChannelProgressDraftMaxLines,
  resolveChannelStreamingProgressCommentary,
  resolveChannelStreamingPreviewToolProgress,
  resolveChannelStreamingSuppressDefaultToolProgressMessages,
} from "./streaming.js";

export { createChannelProgressWorkCounter } from "./progress-work-counter.js";

// A recent model preamble remains the primary status; utility narration fills
// the slot only after the model has been quiet for this interval. Exported for
// the narrator, deliberately not re-exported through the SDK barrels.
export const PROGRESS_STATUS_PREAMBLE_FRESH_MS = 20_000;

export type {
  ChannelProgressDraftCompositorLine,
  ChannelProgressDraftCompositorSnapshot,
} from "./progress-draft-compositor.types.js";

// Line kinds a quiet draft still stores: they need the user or report run state.
const QUIET_STORED_LINE_KINDS = new Set(["approval", "operation-status", "subagent-status"]);

export function createChannelProgressDraftCompositor(params: ChannelProgressDraftCompositorParams) {
  const now = params.now ?? Date.now;
  const setTimeoutFn = params.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = params.clearTimeoutFn ?? clearTimeout;
  const reasoningLinePrefix = params.reasoningLinePrefix ?? "";
  const commentaryLinePrefix = params.commentaryLinePrefix ?? "";
  const commentaryItalics = params.commentaryItalics ?? true;
  const stripLaneItalics = (text: string): string =>
    text
      .split("\n")
      .map((line) => line.replace(/^_(.*)_$/su, "$1"))
      .join("\n");
  const previewToolProgressEnabled =
    params.active &&
    resolveChannelStreamingPreviewToolProgress(
      params.entry,
      params.mode !== "progress",
      params.mode,
    );
  const quietProgress = params.presentation === "summary" || !previewToolProgressEnabled;
  const commentaryProgressEnabled =
    params.active && resolveChannelStreamingProgressCommentary(params.entry, false, params.mode);
  // Reasoning is authored text, not tool telemetry: a quiet draft keeps it.
  const thinkingProgressEnabled = params.active && (params.reasoningGate ?? true);
  const suppressDefaultToolProgressMessages =
    params.active &&
    resolveChannelStreamingSuppressDefaultToolProgressMessages(params.entry, {
      draftStreamActive: true,
      mode: params.mode,
      previewToolProgressEnabled,
    });
  let {
    displayEntry,
    transferredStatus,
    transferredDiffStat,
    lines,
    planSteps,
    planExplanation,
    planExplanationFormat,
  } = createProgressDraftSnapshotState(params);
  const replacedProgressItemIds = new Set<string>();
  let progressSuppressed = false;
  let lastRenderedText = "";
  let lastRenderedStatusFormat: "plain" | undefined;
  let lastRenderedLines = lines;
  let lastRenderedDiffStat: ChannelProgressDraftCompositorSnapshot["diffStat"] | null = null;
  const hasDiffStatChanged = (next: ChannelProgressDraftCompositorSnapshot["diffStat"]) =>
    lastRenderedDiffStat === null ||
    next?.files !== lastRenderedDiffStat?.files ||
    next?.added !== lastRenderedDiffStat?.added ||
    next?.removed !== lastRenderedDiffStat?.removed;
  const reasoningProgress = createReasoningProgressAccumulator();
  let lastReasoningLine: string | undefined;
  let lastReasoningSnapshot: { text: string; normalized: string } | undefined;
  let reasoningBeforeWork: typeof lastReasoningSnapshot;
  // Id-less commentary streams as cumulative snapshots ("Checking" → "Checking
  // the workspace"). Remember the open line so successive snapshots replace in
  // place instead of appending one line per growing prefix.
  let lastIdLessCommentaryId: string | undefined;
  let lastIdLessCommentaryBare = "";
  // Model preambles and narration share the status slot while tool lines keep
  // accumulating underneath for turns where neither source is available.
  let preambleText = "";
  let preambleItemId: string | undefined;
  let preambleAt: number | undefined;
  let narrationText = "";
  let modelWaitText = "";
  let finalReplyStarted = false;
  const isTurnActive = () => params.active && !finalReplyStarted;
  const canUpdateProgress = () =>
    isTurnActive() && params.mode === "progress" && !progressSuppressed;
  const diffStatTracker = createProgressDraftDiffStatTracker({
    canStage: () => canUpdateProgress() && !transferredDiffStat,
  });
  let preambleExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastStartRendered = false;
  const mergeUncompactedLine = (
    currentLines: ChannelProgressDraftCompositorLine[],
    line: ChannelProgressDraftCompositorLine,
  ) =>
    mergeChannelProgressDraftLineForStreaming(currentLines, line, {
      maxLines: resolveChannelProgressDraftMaxLines(params.entry),
    });
  const toolRuns = createProgressDraftToolRuns(params, quietProgress, mergeUncompactedLine);

  const clearPreambleExpiryTimer = () => {
    if (preambleExpiryTimer !== undefined) {
      clearTimeoutFn(preambleExpiryTimer);
      preambleExpiryTimer = undefined;
    }
  };

  const resolveStatusText = (): { text: string; format?: "plain" } => {
    if (modelWaitText) {
      return { text: modelWaitText, format: "plain" };
    }
    if (transferredStatus) {
      return transferredStatus;
    }
    const preambleIsFresh =
      preambleAt !== undefined && now() - preambleAt < PROGRESS_STATUS_PREAMBLE_FRESH_MS;
    if (preambleText && (preambleIsFresh || !(narrationText || planExplanation))) {
      return { text: preambleText };
    }
    return narrationText
      ? { text: narrationText }
      : { text: planExplanation, format: planExplanationFormat };
  };

  const formatDraftText = (
    draftLines = lines,
    options?: {
      formatted?: boolean;
      onPreparedBlocks?: (blocks: Array<{ text: string; format: "plain" | "markdown" }>) => void;
    },
  ) => {
    const status = resolveStatusText();
    const narration = status.text || undefined;
    // Channels that render the rolling lines themselves (from `update`'s
    // `lines`) would print them twice if they also appeared in this text.
    const linesRenderedByChannel =
      params.rendersRollingLinesNatively === true && Boolean(narration || planSteps?.length);
    return formatChannelProgressDraftTextForStreaming({
      presentation: params.presentation,
      entry: displayEntry,
      lines: linesRenderedByChannel ? [] : draftLines,
      seed: params.seed,
      formatLine: options?.formatted === false ? undefined : params.formatLine,
      formatPlainText: options?.formatted === false ? (text) => text : params.formatPlainText,
      onPreparedBlocks: options?.onPreparedBlocks,
      narration,
      narrationFormat: status.format,
      plan: planSteps,
      diffStat: resolveDiffStat(),
    });
  };

  const resolveDiffStat = () => transferredDiffStat ?? diffStatTracker.resolve();

  const getSnapshot = (): ChannelProgressDraftCompositorSnapshot =>
    snapshotProgressDraftState({
      entry: displayEntry,
      seed: params.seed,
      status: resolveStatusText(),
      lines,
      plan: planSteps,
      planExplanation,
      planExplanationFormat,
      diffStat: resolveDiffStat(),
    });

  const clearActivityState = (suppressed: boolean) => {
    clearPreambleExpiryTimer();
    progressSuppressed = suppressed;
    displayEntry = params.entry;
    transferredStatus = undefined;
    transferredDiffStat = undefined;
    lines = [];
    replacedProgressItemIds.clear();
    toolRuns?.reset();
    lastRenderedText = "";
    lastRenderedStatusFormat = undefined;
    lastRenderedLines = lines;
    lastRenderedDiffStat = null;
    reasoningProgress.reset();
    lastReasoningLine = undefined;
    lastReasoningSnapshot = undefined;
    reasoningBeforeWork = undefined;
    lastIdLessCommentaryId = undefined;
    lastIdLessCommentaryBare = "";
    preambleText = "";
    preambleItemId = undefined;
    preambleAt = undefined;
    narrationText = "";
    modelWaitText = "";
    diffStatTracker.reset();
    lastStartRendered = false;
  };
  const clearProgressState = (suppressed: boolean) => {
    clearActivityState(suppressed);
    planSteps = undefined;
    planExplanation = "";
    planExplanationFormat = undefined;
  };

  const publish = async (options?: { flush?: boolean }): Promise<boolean> => {
    if (!params.update) {
      return false;
    }
    let blocks: Array<{ text: string; format: "plain" | "markdown" }> = [];
    const text = formatDraftText(lines, {
      onPreparedBlocks: (prepared) => {
        blocks = prepared;
      },
    });
    const statusFormat = resolveStatusText().format;
    const diffStat = resolveDiffStat();
    const structuredStateChanged =
      params.updateOnLineChange === true &&
      (lines !== lastRenderedLines || hasDiffStatChanged(diffStat));
    if (
      !text ||
      (text === lastRenderedText &&
        statusFormat === lastRenderedStatusFormat &&
        !structuredStateChanged)
    ) {
      return false;
    }
    // Capture transferred totals before the transport callback can change its source snapshot.
    const renderedDiffStat = diffStat && {
      files: diffStat.files,
      added: diffStat.added,
      removed: diffStat.removed,
    };
    const observed = await settleProgressVisibilityCallbackResult(
      params.update(text, {
        ...options,
        lines,
        snapshot: {
          ...getSnapshot(),
          ...(blocks.some((block) => block.format === "plain") ? { preparedBlocks: blocks } : {}),
        },
      }),
    );
    if (observed.visible) {
      lastRenderedText = text;
      lastRenderedStatusFormat = statusFormat;
      lastRenderedLines = lines;
      lastRenderedDiffStat = renderedDiffStat;
    }
    return observed.visible;
  };

  const render = async (options?: { flush?: boolean }): Promise<boolean> => {
    if (!isTurnActive() || params.mode !== "progress") {
      return false;
    }
    return await publish(options);
  };

  const schedulePreambleExpiryRefresh = () => {
    clearPreambleExpiryTimer();
    if (
      !preambleText ||
      !narrationText ||
      preambleAt === undefined ||
      !gate?.hasStarted ||
      finalReplyStarted
    ) {
      return;
    }
    const remaining = PROGRESS_STATUS_PREAMBLE_FRESH_MS - (now() - preambleAt);
    if (remaining <= 0) {
      return;
    }
    preambleExpiryTimer = setTimeoutFn(() => {
      preambleExpiryTimer = undefined;
      void render().catch((err: unknown) => {
        console.warn(`[progress-draft] channel progress status refresh failed: ${String(err)}`);
      });
    }, remaining);
  };

  const gate =
    params.update &&
    createChannelProgressDraftGate({
      onStart: async () => {
        lastStartRendered = await render({ flush: true });
        schedulePreambleExpiryRefresh();
      },
      setTimeoutFn,
      clearTimeoutFn,
    });

  const startAndRender = async (options?: { flush?: boolean }): Promise<boolean> => {
    const alreadyStarted = gate?.hasStarted;
    if (!alreadyStarted) {
      lastStartRendered = false;
    }
    await gate?.startNow();
    if (!gate?.hasStarted) {
      return false;
    }
    // Startup already rendered; preserve its acceptance without publishing twice.
    return alreadyStarted ? await render(options) : lastStartRendered;
  };

  const noteWorkAndRender = async (): Promise<boolean> => {
    const alreadyStarted = gate?.hasStarted;
    const progressActive = await gate?.noteWork();
    return (alreadyStarted || progressActive) && gate?.hasStarted ? await render() : false;
  };

  const renderAfterRetraction = async (): Promise<boolean> => {
    if (!isTurnActive() || !params.update || (params.mode === "progress" && !gate?.hasStarted)) {
      return false;
    }
    // Labels decorate activity; they must not keep a retracted card alive.
    if (
      lines.length ||
      resolveStatusText().text ||
      planSteps?.length ||
      formatChannelProgressDraftDiffStat(resolveDiffStat())
    ) {
      return await publish();
    }
    if (!params.deleteCurrent) {
      // Transports without deletion replace an existing preview with its neutral label.
      return lastRenderedText ? await publish() : false;
    }
    // Release the retiring baseline before an identical replacement can publish.
    lastRenderedText = "";
    await params.deleteCurrent();
    return true;
  };

  const removeLine = (lineId: string) =>
    toolRuns?.remove(lines, lineId) ?? removeChannelProgressDraftLine(lines, lineId);

  const clearLine = async (lineId: string) => {
    const nextLines = removeLine(lineId);
    if (nextLines === lines) {
      return false;
    }
    lines = nextLines;
    return await renderAfterRetraction();
  };

  const mergeLine = (line: ChannelProgressDraftCompositorLine, previous = lines) =>
    toolRuns ? toolRuns.merge(previous, line) : mergeUncompactedLine(previous, line);

  const noteProgress = async (
    line?: ChannelProgressDraftCompositorLine,
    options?: ChannelProgressDraftNoteOptions,
  ) => {
    if (!isTurnActive()) {
      return false;
    }
    if (options?.toolName !== undefined && !isChannelProgressDraftWorkToolName(options.toolName)) {
      return false;
    }
    if (params.isEmptyLine?.(line)) {
      return false;
    }
    const normalized = normalizeChannelProgressDraftLineIdentity(line);
    if (!normalized || progressSuppressed) {
      return false;
    }
    if (params.mode !== "progress" && !previewToolProgressEnabled) {
      return false;
    }
    const progressLine = typeof line === "object" ? line : normalized;
    // Keep the dispatcher's lifecycle available to work trackers without reviving its draft row.
    if (
      typeof progressLine === "object" &&
      progressLine.id &&
      replacedProgressItemIds.has(progressLine.id) &&
      (progressLine.status === "running" || progressLine.status === "completed")
    ) {
      return false;
    }
    // Approvals require a user decision; intermediate tool failures belong to the tool log.
    // A channel's reasoning rows are authored text, not tool telemetry: a quiet draft keeps them.
    const shouldStoreLine =
      !quietProgress ||
      options?.reasoningLine === true ||
      (typeof progressLine === "object" && QUIET_STORED_LINE_KINDS.has(progressLine.kind));
    // Failure visibility does not grant protected capacity in the rolling tool log.
    const needsAttention =
      shouldStoreLine &&
      (isChannelProgressPriorityLine(progressLine) ||
        (typeof progressLine === "object" && progressLine.status?.toLowerCase() === "failed"));
    const shouldStartImmediately = shouldStoreLine && isChannelProgressAttentionLine(progressLine);
    // Replace the wrapper and admit the target together, even on a one-line draft.
    const replacesId = shouldStoreLine ? options?.replacesProgressItemId : undefined;
    let previous = lines;
    if (replacesId && !replacedProgressItemIds.has(replacesId)) {
      replacedProgressItemIds.add(replacesId);
      previous = removeLine(replacesId);
    }
    const nextLines = shouldStoreLine ? mergeLine(progressLine, previous) : lines;
    const lineChanged = nextLines !== lines;
    const hasUnconfirmedRender = params.update && formatDraftText(nextLines) !== lastRenderedText;
    const diffStatChanged =
      params.updateOnLineChange === true && hasDiffStatChanged(resolveDiffStat());
    if (shouldStoreLine && !lineChanged && !hasUnconfirmedRender && !diffStatChanged) {
      return false;
    }
    // Hidden work still delimits reasoning bursts so unrelated thoughts do not
    // concatenate; a row that is the reasoning's own projection does not.
    if (!options?.reasoningLine && (quietProgress || (shouldStoreLine && lineChanged))) {
      reasoningBeforeWork = lastReasoningSnapshot;
      reasoningProgress.reset();
      lastReasoningLine = undefined;
    }
    if (shouldStoreLine && params.update && params.tryNativeUpdate) {
      // Native draft updates get unformatted text; if the channel accepts it,
      // keep local state aligned without sending a generic draft message.
      const text = formatDraftText(nextLines, { formatted: false });
      if (text && (await params.tryNativeUpdate(text))) {
        lines = nextLines;
        lastRenderedText = text;
        lastRenderedLines = lines;
        return true;
      }
    }
    lines = nextLines;
    if (params.mode !== "progress") {
      return shouldStoreLine ? await publish() : false;
    }
    // Attention bypasses startup delay and adapter batching even with the tool log enabled.
    if (options?.startImmediately || params.shouldStartNow?.(line) || shouldStartImmediately) {
      const flush = options?.flush === true || needsAttention;
      return await startAndRender(flush ? { flush: true } : undefined);
    }
    return await noteWorkAndRender();
  };

  const progressEventHandlers = createChannelProgressDraftEventHandlers({
    entry: params.entry,
    preparedItems: params.preparedItems,
    toolIcons: params.toolIcons,
    pushLine: noteProgress,
    onTool: diffStatTracker.stageToolEvent,
    onItem: diffStatTracker.commitItemEvent,
    ...(params.buildProgressEventLine ? { buildLine: params.buildProgressEventLine } : {}),
  });

  const compositor = {
    get previewToolProgressEnabled() {
      return previewToolProgressEnabled;
    },
    get commentaryProgressEnabled() {
      return commentaryProgressEnabled;
    },
    get suppressDefaultToolProgressMessages() {
      return suppressDefaultToolProgressMessages;
    },
    get hasStarted() {
      return gate?.hasStarted ?? false;
    },
    get isVisible() {
      return Boolean(lastRenderedText) && !finalReplyStarted;
    },
    get hasStatusHeadline() {
      return Boolean(resolveStatusText().text);
    },
    get hasPlanProgress() {
      return Boolean(planSteps?.length);
    },
    getSnapshot,
    getText: () => formatDraftText(),
    markFinalReplyStarted() {
      finalReplyStarted = true;
      modelWaitText = "";
      // Final delivery must disarm the delayed start before async delivery work.
      // Queued turns reopen the gate through beginNewTurn().
      gate?.cancel();
      clearPreambleExpiryTimer();
    },
    markFinalReplyDelivered() {
      finalReplyStarted = true;
      modelWaitText = "";
      clearPreambleExpiryTimer();
    },
    // Authoritative queued admission may force reset after a silent turn;
    // ordinary assistant boundaries still require a settled final.
    beginNewTurn(options?: { force?: boolean }) {
      if (options?.force !== true && !finalReplyStarted) {
        return false;
      }
      finalReplyStarted = false;
      gate?.reset();
      clearProgressState(false);
      return true;
    },
    reset() {
      clearProgressState(false);
    },
    resetActivity(options?: { suppressed?: boolean }) {
      clearActivityState(options?.suppressed === true);
    },
    beginAssistantMessage() {
      // Model messages delimit cumulative text, not the task's card or tool history.
      if (progressSuppressed) {
        clearActivityState(false);
      }
      reasoningProgress.reset();
    },
    resetReasoningProgress(this: void) {
      reasoningProgress.reset();
    },
    mergeReasoningProgress: reasoningProgress.merge,
    suppress() {
      clearProgressState(true);
    },
    cancel() {
      modelWaitText = "";
      gate?.cancel();
      clearPreambleExpiryTimer();
    },
    async start() {
      await gate?.startNow();
    },
    async noteActivity(options?: { startImmediately?: boolean }) {
      if (!canUpdateProgress()) {
        return false;
      }
      if (options?.startImmediately) {
        // Explicit activity flushes even after startup; other updates can batch.
        return await startAndRender({ flush: true });
      }
      return await noteWorkAndRender();
    },
    pushToolProgress: noteProgress,
    ...progressEventHandlers,
    pushItemEvent: async (payload: Parameters<typeof progressEventHandlers.pushItemEvent>[0]) => {
      if (payload.kind === "model-wait") {
        if (!canUpdateProgress()) {
          return false;
        }
        // Backend waits override the headline only; the prior work status stays intact.
        // A wait renders no tool row, so it must not split a consecutive tool run.
        modelWaitText = payload.phase === "end" ? "" : (payload.progressText ?? "");
        return modelWaitText
          ? await startAndRender({ flush: true })
          : await renderAfterRetraction();
      }
      if (params.showWorkStatus && quietProgress && canUpdateProgress()) {
        const status = projectChannelWorkStatus(payload, { toolIcons: params.toolIcons });
        const current = lines.find(
          (line) => typeof line === "object" && line.kind === "operation-status",
        );
        // A late result for another operation must not replace the operation
        // the user is currently watching. Retractions still use the real item id.
        if (
          status &&
          (payload.kind === "subagent" ||
            payload.phase !== "end" ||
            !current ||
            (typeof current === "object" && current.id === status.id))
        ) {
          diffStatTracker.commitItemEvent(payload);
          if (payload.kind !== "subagent") {
            lines = lines.filter(
              (line) => typeof line !== "object" || line.kind !== "operation-status",
            );
          }
          return await noteProgress(status);
        }
      }
      return await routePreparedProgressItem({
        payload,
        progressMode: params.mode === "progress",
        commentary: commentaryProgressEnabled,
        handlers: progressEventHandlers,
        clearLine,
        pushCommentary: (text, options) => compositor.pushCommentaryProgress(text, options),
        pushHeadline: (text, options) => compositor.pushPreambleHeadline(text, options),
      });
    },
    async pushApprovalEvent(
      payload: Parameters<typeof progressEventHandlers.pushApprovalEvent>[0],
    ) {
      if (payload.phase === "resolved" && payload.approvalId) {
        toolRuns?.breakRun();
        return await clearLine(`approval:${payload.approvalId}`);
      }
      return await progressEventHandlers.pushApprovalEvent(payload);
    },
    async pushPlanProgress(
      steps?: AgentPlanStep[],
      options?: { explanation?: string; explanationFormat?: "plain" },
    ): Promise<boolean> {
      if (!isTurnActive() || progressSuppressed) {
        return false;
      }
      if (params.mode !== "progress" && !previewToolProgressEnabled) {
        return false;
      }
      transferredStatus = undefined;
      toolRuns?.breakRun();
      planSteps = steps?.length ? steps : undefined;
      planExplanation = (options?.explanation ?? "").replace(/\s+/g, " ").trim();
      planExplanationFormat = options?.explanationFormat;
      if (!planSteps && !planExplanation) {
        return await renderAfterRetraction();
      }
      return params.mode === "progress" ? await startAndRender() : await publish({ flush: true });
    },
    async pushPreambleHeadline(text?: string, options?: { itemId?: string }) {
      if (!canUpdateProgress()) {
        return false;
      }
      // The opt-in commentary lane already renders every preamble as an
      // interleaved 💬 line; letting the headline also consume it would
      // replace those documented lines with a duplicate status paragraph.
      // Deliberate: the headline itself is default-on presentation of the
      // typed preamble; `commentary` only picks the
      // interleaved-lane presentation, it is not a preamble kill switch.
      if (commentaryProgressEnabled) {
        return false;
      }
      const itemId = options?.itemId?.trim() || undefined;
      const normalized = sanitizeProgressStatusText(text ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (!normalized) {
        // Retractions must identify the currently displayed preamble. A late
        // retraction for an older item must not clear a newer headline.
        if (!itemId || itemId !== preambleItemId) {
          return false;
        }
        preambleText = "";
        preambleItemId = undefined;
        preambleAt = undefined;
        clearPreambleExpiryTimer();
        return await renderAfterRetraction();
      }
      const isNewPreambleItem = Boolean(itemId && itemId !== preambleItemId);
      preambleItemId = itemId;
      if (normalized === preambleText && !isNewPreambleItem) {
        return false;
      }
      transferredStatus = undefined;
      toolRuns?.breakRun();
      preambleText = normalized;
      preambleAt = now();
      schedulePreambleExpiryRefresh();
      // Work activity owns the delayed start gate. Retain preambles from fast
      // turns without making their draft visible.
      return gate?.hasStarted ? await render() : false;
    },
    async pushNarrationProgress(text?: string) {
      if (!canUpdateProgress()) {
        return false;
      }
      const normalized = (text ?? "").replace(/\s+/g, " ").trim();
      if (normalized === narrationText) {
        return false;
      }
      transferredStatus = undefined;
      if (!normalized) {
        // Release stopped narration without retracting the model's headline;
        // raw tool lines return only when no preamble remains.
        narrationText = "";
        clearPreambleExpiryTimer();
        return await render();
      }
      narrationText = normalized;
      schedulePreambleExpiryRefresh();
      // Tool activity owns the delayed start gate. Narration may arrive while
      // that timer is pending; retain the newest text without flashing a draft
      // for a turn that finishes inside the grace period.
      return gate?.hasStarted ? await render() : false;
    },
    async pushReasoningProgress(text?: string, options?: { snapshot?: boolean }) {
      if (!canUpdateProgress() || !text || !thinkingProgressEnabled) {
        return false;
      }
      let normalized = reasoningProgress.merge(text, options);
      lastReasoningSnapshot = options?.snapshot ? { text, normalized } : undefined;
      // Codex joins reasoning items with a blank line. Match the full prior item,
      // not a shared opening phrase, and slice only text the normalizer admitted.
      if (
        options?.snapshot &&
        reasoningBeforeWork &&
        (text === reasoningBeforeWork.text || text.startsWith(`${reasoningBeforeWork.text}\n\n`)) &&
        normalized.startsWith(reasoningBeforeWork.normalized)
      ) {
        normalized = normalized.slice(reasoningBeforeWork.normalized.length).trimStart();
      }
      if (!normalized) {
        return false;
      }
      const compactLine = formatReasoningProgressDisplayLine(
        normalized,
        resolveChannelProgressDraftMaxLineChars(params.entry),
      );
      if (!compactLine) {
        return false;
      }
      const displayLine = `${reasoningLinePrefix}${compactLine}`;
      // Reasoning streams usually arrive as deltas. Replace the previous
      // reasoning line so the draft stays compact instead of appending noise.
      const priorIndex =
        lastReasoningLine === undefined ? -1 : lines.lastIndexOf(lastReasoningLine);
      if (params.presentation === "summary") {
        lines = mergeLine({
          id: "reasoning",
          kind: "item",
          text: stripLaneItalics(compactLine),
          label: "Reasoning",
          prefix: false,
        });
      } else if (priorIndex >= 0) {
        lines = [...lines];
        lines[priorIndex] = displayLine;
      } else {
        lines = mergeLine(displayLine);
      }
      lastReasoningLine = displayLine;
      const progressActive = await gate?.noteWork();
      if (progressActive && gate?.hasStarted) {
        return await render();
      }
      return false;
    },
    async pushCommentaryProgress(text?: string, options?: { itemId?: string; complete?: boolean }) {
      if (!isTurnActive() || params.mode !== "progress" || !commentaryProgressEnabled) {
        return false;
      }
      const itemId = options?.itemId?.trim();
      if (!text && !itemId) {
        return false;
      }
      const normalized = normalizeCommentaryProgressText(text ?? "");
      // Compare bare (de-italicized) text so cumulative snapshots still match
      // after normalizeCommentaryProgressText wraps each line in _…_.
      const bareNormalized = stripLaneItalics(normalized);
      const lineId = resolveCommentaryLineId({
        itemId,
        normalized,
        bareNormalized,
        lastIdLessCommentaryId,
        lastIdLessCommentaryBare,
      });
      if (!normalized) {
        // Empty commentary with an item id means the producer retracted that
        // item; remove its draft line if it was already rendered.
        if (lineId) {
          await clearLine(lineId);
        }
        return false;
      }
      const line: ChannelProgressDraftLine = {
        id: lineId,
        // The lane marker (such as 💬 for commentary) is a per-channel
        // presentation choice supplied via commentaryLinePrefix; default none.
        text: `${commentaryLinePrefix}${commentaryItalics ? normalized : bareNormalized}`,
        kind: "item",
        label: "Commentary",
        prefix: false,
        ...(options?.complete !== undefined ? { complete: options.complete } : {}),
      };
      lines = mergeLine(line);
      if (!itemId) {
        lastIdLessCommentaryId = lineId;
        lastIdLessCommentaryBare = bareNormalized;
      }
      return await startAndRender();
    },
  };
  return compositor;
}
