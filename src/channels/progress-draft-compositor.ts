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
  type ItemProgressPayload,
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
  readChannelStreamingToolProgress,
  resolveChannelStreamingSuppressDefaultToolProgressMessages,
} from "./streaming.js";

export { createChannelProgressWorkCounter } from "./progress-work-counter.js";

export const PROGRESS_STATUS_PREAMBLE_FRESH_MS = 20_000;

export type {
  ChannelProgressDraftCompositorLine,
  ChannelProgressDraftCompositorSnapshot,
} from "./progress-draft-compositor.types.js";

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
  const toolProgress = readChannelStreamingToolProgress(params.entry, params.mode);
  const previewToolProgressEnabled = params.active && (toolProgress ?? params.mode !== "progress");
  const quietProgress = params.presentation === "summary" || !previewToolProgressEnabled;
  const commentaryProgressEnabled =
    params.active && resolveChannelStreamingProgressCommentary(params.entry, false, params.mode);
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
  let lastIdLessCommentaryId: string | undefined;
  let lastIdLessCommentaryBare = "";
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
  const replacedItemChildren = new Map<string, Set<string>>();
  const activeReplacementItems = new Map<string, ItemProgressPayload>();

  const resolveSoleActiveReplacementChild = (
    parentItemId: string,
  ): ItemProgressPayload | undefined => {
    const hasActiveDescendant = (rootId: string): boolean => {
      const descendants = [...(replacedItemChildren.get(rootId) ?? [])];
      const seen = new Set<string>([rootId]);
      while (descendants.length > 0) {
        const descId = descendants.shift()!;
        if (seen.has(descId)) {
          continue;
        }
        seen.add(descId);
        if (activeReplacementItems.has(descId)) {
          return true;
        }
        for (const nextId of replacedItemChildren.get(descId) ?? []) {
          descendants.push(nextId);
        }
      }
      return false;
    };
    const queue = [...(replacedItemChildren.get(parentItemId) ?? [])];
    const visited = new Set<string>([parentItemId]);
    const matches: ItemProgressPayload[] = [];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (visited.has(id)) {
        continue;
      }
      visited.add(id);
      const activePayload = activeReplacementItems.get(id);
      if (activePayload && !hasActiveDescendant(id)) {
        matches.push(activePayload);
        if (matches.length > 1) {
          return undefined;
        }
      }
      for (const nextId of replacedItemChildren.get(id) ?? []) {
        queue.push(nextId);
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  };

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
    toolRuns?.reset();
    replacedItemChildren.clear();
    activeReplacementItems.clear();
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
    if (
      lines.length ||
      resolveStatusText().text ||
      planSteps?.length ||
      formatChannelProgressDraftDiffStat(resolveDiffStat())
    ) {
      return await publish();
    }
    if (!params.deleteCurrent) {
      return lastRenderedText ? await publish() : false;
    }
    lastRenderedText = "";
    await params.deleteCurrent();
    return true;
  };

  const clearLine = async (lineId: string) => {
    const nextLines =
      toolRuns?.remove(lines, lineId) ?? removeChannelProgressDraftLine(lines, lineId);
    if (nextLines === lines) {
      return false;
    }
    lines = nextLines;
    return await renderAfterRetraction();
  };

  const mergeLine = (line: ChannelProgressDraftCompositorLine, replacesItemId?: string) => {
    const replaceId =
      params.replaceRunningParentItems === true ? replacesItemId?.trim() : undefined;
    if (!replaceId || (typeof line === "object" && line.id?.trim() === replaceId)) {
      return toolRuns ? toolRuns.merge(lines, line) : mergeUncompactedLine(lines, line);
    }
    if (toolRuns) {
      const base =
        toolRuns.remove(lines, replaceId) ?? removeChannelProgressDraftLine(lines, replaceId);
      return toolRuns.merge(base, line);
    }
    const replaceIndex = lines.findIndex(
      (entry) => typeof entry === "object" && entry.id?.trim() === replaceId,
    );
    if (replaceIndex < 0) {
      return mergeUncompactedLine(lines, line);
    }
    const lineId = typeof line === "object" ? line.id?.trim() : undefined;
    if (
      lineId &&
      lines.some(
        (entry, index) =>
          index !== replaceIndex && typeof entry === "object" && entry.id?.trim() === lineId,
      )
    ) {
      const without = removeChannelProgressDraftLine(lines, replaceId);
      return mergeUncompactedLine(without, line);
    }
    const next = [...lines];
    next[replaceIndex] = line;
    return next;
  };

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
    const shouldStoreLine =
      !quietProgress ||
      options?.reasoningLine === true ||
      (typeof progressLine === "object" &&
        (progressLine.kind === "approval" ||
          (toolProgress !== false &&
            (progressLine.kind === "operation-status" ||
              progressLine.kind === "subagent-status"))));
    const needsAttention =
      shouldStoreLine &&
      (isChannelProgressPriorityLine(progressLine) ||
        (typeof progressLine === "object" && progressLine.status?.toLowerCase() === "failed"));
    const shouldStartImmediately = shouldStoreLine && isChannelProgressAttentionLine(progressLine);
    const nextLines = shouldStoreLine ? mergeLine(progressLine, options?.replacesItemId) : lines;
    const lineChanged = nextLines !== lines;
    const hasUnconfirmedRender = params.update && formatDraftText(nextLines) !== lastRenderedText;
    const diffStatChanged =
      params.updateOnLineChange === true && hasDiffStatChanged(resolveDiffStat());
    if (shouldStoreLine && !lineChanged && !hasUnconfirmedRender && !diffStatChanged) {
      return false;
    }
    if (!options?.reasoningLine && (quietProgress || (shouldStoreLine && lineChanged))) {
      reasoningBeforeWork = lastReasoningSnapshot;
      reasoningProgress.reset();
      lastReasoningLine = undefined;
    }
    if (shouldStoreLine && params.update && params.tryNativeUpdate) {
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
      gate?.cancel();
      clearPreambleExpiryTimer();
    },
    markFinalReplyDelivered() {
      finalReplyStarted = true;
      modelWaitText = "";
      clearPreambleExpiryTimer();
    },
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
        if (
          status &&
          (payload.kind === "subagent" ||
            payload.phase !== "end" ||
            !current ||
            (typeof current === "object" && current.id === status.id))
        ) {
          diffStatTracker.commitItemEvent(payload);
          if (current && payload.kind !== "subagent") {
            lines = lines.filter(
              (line) => typeof line !== "object" || line.kind !== "operation-status",
            );
          }
          return await noteProgress(status);
        }
      }
      const routeItem = (itemPayload: ItemProgressPayload) =>
        routePreparedProgressItem({
          payload: itemPayload,
          progressMode: params.mode === "progress",
          commentary: commentaryProgressEnabled,
          handlers: progressEventHandlers,
          clearLine,
          pushCommentary: (text, options) => compositor.pushCommentaryProgress(text, options),
          pushHeadline: (text, options) => compositor.pushPreambleHeadline(text, options),
        });
      if (params.replaceRunningParentItems === true && payload.kind !== "preamble") {
        const itemId =
          payload.itemId?.trim() ||
          (payload.toolCallId?.trim() ? `tool:${payload.toolCallId.trim()}` : undefined);
        const phase = payload.phase?.trim().toLowerCase();
        const status = payload.status?.trim().toLowerCase();
        const isTerminal =
          phase === "end" ||
          phase === "result" ||
          status === "completed" ||
          status === "failed" ||
          status === "error" ||
          status === "cancelled";
        if (isTerminal) {
          if (itemId) {
            activeReplacementItems.delete(itemId);
            replacedItemChildren.delete(itemId);
          }
        } else if (phase === "update") {
          if (itemId && replacedItemChildren.has(itemId)) {
            const target = resolveSoleActiveReplacementChild(itemId);
            if (
              target &&
              payload.progressText?.trim() &&
              !payload.hideFromChannelProgress &&
              !payload.suppressChannelProgress
            ) {
              return await routeItem({
                ...target,
                phase: "update",
                status: payload.status ?? "running",
                progressText: payload.progressText,
                meta: undefined,
                summary: undefined,
                replacesItemId: undefined,
              });
            }
            diffStatTracker.commitItemEvent(payload);
            return false;
          }
          if (itemId && activeReplacementItems.has(itemId)) {
            activeReplacementItems.set(itemId, {
              ...activeReplacementItems.get(itemId),
              ...payload,
            });
          }
        } else {
          const replacesItemId = payload.replacesItemId?.trim() || undefined;
          if (
            replacesItemId &&
            itemId &&
            replacesItemId !== itemId &&
            !payload.hideFromChannelProgress &&
            !payload.suppressChannelProgress
          ) {
            let children = replacedItemChildren.get(replacesItemId);
            if (!children) {
              children = new Set();
              replacedItemChildren.set(replacesItemId, children);
            }
            children.add(itemId);
            activeReplacementItems.set(itemId, payload);
          }
        }
      }
      return await routeItem(payload);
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
      if (commentaryProgressEnabled) {
        return false;
      }
      const itemId = options?.itemId?.trim() || undefined;
      const normalized = sanitizeProgressStatusText(text ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (!normalized) {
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
        narrationText = "";
        clearPreambleExpiryTimer();
        return await render();
      }
      narrationText = normalized;
      schedulePreambleExpiryRefresh();
      return gate?.hasStarted ? await render() : false;
    },
    async pushReasoningProgress(text?: string, options?: { snapshot?: boolean }) {
      if (!canUpdateProgress() || !text || !thinkingProgressEnabled) {
        return false;
      }
      let normalized = reasoningProgress.merge(text, options);
      lastReasoningSnapshot = options?.snapshot ? { text, normalized } : undefined;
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
      const bareNormalized = stripLaneItalics(normalized);
      const lineId = resolveCommentaryLineId({
        itemId,
        normalized,
        bareNormalized,
        lastIdLessCommentaryId,
        lastIdLessCommentaryBare,
      });
      if (!normalized) {
        if (lineId) {
          await clearLine(lineId);
        }
        return false;
      }
      const line: ChannelProgressDraftLine = {
        id: lineId,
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
