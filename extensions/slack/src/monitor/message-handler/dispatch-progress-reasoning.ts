import type {
  ChannelProgressDraftCompositorSnapshot,
  ChannelProgressDraftLine,
} from "openclaw/plugin-sdk/channel-outbound";
import type { SlackAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createSlackReasoningCardState,
  formatReasoningSummaryTitle,
  planSlackReasoningCards,
  rolloverSlackReasoningCards,
  sealSlackReasoningCards,
  type SlackReasoningCardLine,
} from "../../progress-reasoning.js";

const SLACK_REASONING_CARDS_WINDOW_LINES = Number.MAX_SAFE_INTEGER;

type ReasoningPayload = { text?: string; isReasoningSnapshot?: boolean };

type ReasoningCompositor = {
  mergeReasoningProgress: (text?: string, options?: { snapshot?: boolean }) => string;
  resetReasoningProgress: () => void;
  pushToolProgress: (
    line: ChannelProgressDraftLine,
    options?: { reasoningLine?: boolean },
  ) => Promise<boolean>;
  getSnapshot: () => Pick<ChannelProgressDraftCompositorSnapshot, "lines">;
};

export async function pushSlackReasoningPreview(
  compositor: ReasoningCompositor,
  payload: ReasoningPayload,
  previewEnabled: boolean,
): Promise<boolean> {
  if (!previewEnabled) {
    return false;
  }
  const normalized = compositor
    .mergeReasoningProgress(payload.text, { snapshot: payload.isReasoningSnapshot === true })
    .replace(/^_(.*)_$/su, "$1")
    .trim();
  if (!normalized) {
    return false;
  }
  const visible = await compositor.pushToolProgress({
    id: "reasoning",
    kind: "item",
    text: normalized,
    label: "Reasoning",
  });
  compositor.mergeReasoningProgress(normalized, { snapshot: true });
  return visible;
}

function withSlackReasoningCardsWindow(
  entry: SlackAccountConfig,
  unbounded: () => boolean,
): SlackAccountConfig {
  const progress = entry.streaming?.progress;
  return {
    ...entry,
    streaming: {
      ...entry.streaming,
      progress: {
        ...progress,
        get maxLines() {
          return unbounded() ? SLACK_REASONING_CARDS_WINDOW_LINES : progress?.maxLines;
        },
      },
    },
  };
}

export function createSlackReasoningCardsRuntime(params: {
  entry: SlackAccountConfig;
  nativeCard: boolean;
  toolRows: boolean;
  commentaryRows: boolean;
  compositor: () => ReasoningCompositor;
  admits: (line: ChannelProgressDraftLine) => boolean;
  flushQueued: () => Promise<void>;
  noteQueued: () => void;
  now?: () => number;
}) {
  const enabled = params.nativeCard;
  const now = params.now ?? Date.now;
  let state = createSlackReasoningCardState();
  let pushedKeys = new Map<string, string>();
  let startedAt: number | undefined;
  const cardKey = (line: SlackReasoningCardLine) => `${line.status ?? ""} ${line.text}`;
  let queuedLines: SlackReasoningCardLine[] = [];
  const holdsLine = (id: string) =>
    params
      .compositor()
      .getSnapshot()
      .lines.some((line) => typeof line === "object" && line.id === id);

  const render = async (): Promise<boolean | undefined> => {
    let visible = false;
    const plan = planSlackReasoningCards(state);
    queuedLines = [];
    for (const [index, line] of plan.entries()) {
      const key = cardKey(line);
      const pushed = pushedKeys.get(line.id);
      if (pushed === key) {
        continue;
      }
      if (pushed === undefined && !params.admits(line)) {
        queuedLines = plan.slice(index).filter((later) => !pushedKeys.has(later.id));
        params.noteQueued();
        break;
      }
      pushedKeys.set(line.id, key);
      visible =
        (await params.compositor().pushToolProgress(line, { reasoningLine: true })) || visible;
      if (pushed === undefined && !holdsLine(line.id)) {
        pushedKeys.delete(line.id);
        queuedLines = plan.slice(index).filter((later) => !pushedKeys.has(later.id));
        return undefined;
      }
    }
    return visible;
  };

  const seal = async (): Promise<boolean> => {
    if (!enabled || !state.open) {
      return false;
    }
    sealSlackReasoningCards(state);
    params.compositor().resetReasoningProgress();
    return (await render()) === true;
  };

  return {
    enabled,
    compositorEntry: enabled
      ? withSlackReasoningCardsWindow(
          params.entry,
          () => params.toolRows || params.commentaryRows || startedAt !== undefined,
        )
      : params.entry,
    reset() {
      state = createSlackReasoningCardState();
      pushedKeys = new Map();
      queuedLines = [];
      startedAt = undefined;
    },
    async push(payload: ReasoningPayload): Promise<boolean> {
      const normalized = params.compositor().mergeReasoningProgress(payload.text, {
        snapshot: payload.isReasoningSnapshot === true,
      });
      if (!normalized) {
        return false;
      }
      startedAt ??= now();
      state.open = normalized;
      return (await render()) === true;
    },
    seal,
    async noteToolCall(): Promise<boolean> {
      if (!enabled) {
        return false;
      }
      state.toolCalls += 1;
      const visible = await seal();
      if (queuedLines.length > 0) {
        await params.flushQueued();
      }
      return visible;
    },
    rollover(throughCard: number): void {
      if (enabled) {
        rolloverSlackReasoningCards(state, throughCard);
      }
    },
    pendingRows: (): number => queuedLines.length,
    release: async (): Promise<boolean | undefined> => (enabled ? await render() : false),
    peekPendingLines: (): SlackReasoningCardLine[] => [...queuedLines],
    markPlaced(lineIds: Iterable<string>): void {
      const placed = new Set(lineIds);
      for (const line of queuedLines) {
        if (placed.has(line.id)) {
          pushedKeys.set(line.id, cardKey(line));
        }
      }
      queuedLines = queuedLines.filter((line) => !placed.has(line.id));
    },
    summaryTitle(): string | undefined {
      return enabled && params.toolRows && startedAt !== undefined
        ? formatReasoningSummaryTitle({ elapsedMs: now() - startedAt, toolCalls: state.toolCalls })
        : undefined;
    },
  };
}
