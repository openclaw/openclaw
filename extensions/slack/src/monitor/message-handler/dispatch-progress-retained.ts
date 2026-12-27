import {
  createChannelProgressDraftCompositor,
  createDraftStreamLoop,
  type ChannelProgressDraftCompositorSnapshot,
} from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyDispatchRuntimeInfo } from "openclaw/plugin-sdk/reply-runtime";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { SLACK_MAX_BLOCKS } from "../../blocks-input.js";
import type { createSlackDraftStream } from "../../draft-stream.js";
import { formatSlackError } from "../../errors.js";
import { buildSlackProgressTextBlocks } from "../../progress-blocks.js";
import {
  formatSlackProgressDraftLine,
  type createSlackDraftProgressCardRuntime,
} from "./dispatch-progress-card.js";
import type { SlackDispatchSetup } from "./dispatch-setup.js";

const RETAINED_EDIT_INTERVAL_MS = 3_000;
const ENDED_WAIT_TEXT = "No longer waiting";

type RetainedDraft = Parameters<NonNullable<ReplyDispatchRuntimeInfo["adoptProgressDraft"]>>[0];
type RetainedMessage = NonNullable<
  ReturnType<ReturnType<typeof createSlackDraftStream>["retainMessage"]>
>;
type RetainedRender = { text: string; snapshot: ChannelProgressDraftCompositorSnapshot };

export function createSlackRetainedProgress(params: {
  entry: SlackDispatchSetup["prepared"]["account"]["config"];
  seed: string;
  compact: boolean;
  card: ReturnType<typeof createSlackDraftProgressCardRuntime>;
  message: RetainedMessage;
  initialSnapshot: ChannelProgressDraftCompositorSnapshot;
}): RetainedDraft {
  const { card, message } = params;
  const work = card.captureWork();
  const unsent: RetainedRender = { text: "", snapshot: params.initialSnapshot };
  let latest = unsent;
  let retired = false;

  const editCard = (
    { snapshot }: RetainedRender,
    state: Parameters<typeof card.resolvePresentation>[1],
    headline?: string,
  ) => {
    const presentation = card.resolvePresentation(snapshot, state, work);
    const blocks = headline
      ? [
          {
            type: "section" as const,
            text: { type: "plain_text" as const, text: headline, emoji: false },
          },
          ...presentation,
        ].slice(0, SLACK_MAX_BLOCKS)
      : presentation;
    return blocks.length > 0
      ? message.edit({ text: card.resolveCardText(blocks), blocks })
      : message.remove();
  };
  const render = async (next: RetainedRender) => {
    if (!params.compact) {
      await editCard(next, "working", "Waiting for results");
      return;
    }
    if (next.text.trim()) {
      const { preparedBlocks } = next.snapshot;
      await message.edit({
        text: next.text,
        escapeMentions: true,
        ...(preparedBlocks ? { blocks: buildSlackProgressTextBlocks(preparedBlocks) } : {}),
      });
    }
  };
  const report = (error: unknown) =>
    logVerbose(`slack: retained progress update failed (${formatSlackError(error)})`);
  const loop = createDraftStreamLoop<RetainedRender>({
    throttleMs: RETAINED_EDIT_INTERVAL_MS,
    coalesceInFlight: true,
    emptyValue: unsent,
    isEmpty: (next) => next === unsent,
    isStopped: () => retired,
    sendOrEditStreamMessage: (next) => render(next).catch(report),
    onBackgroundFlushError: report,
  });
  const compositor = createChannelProgressDraftCompositor({
    preparedItems: true,
    entry: params.entry,
    mode: "progress",
    active: true,
    seed: params.seed,
    formatLine: formatSlackProgressDraftLine,
    reasoningGate: false,
    updateOnLineChange: true,
    initialSnapshot: params.initialSnapshot,
    update: async (text, { snapshot }) => {
      latest = { text, snapshot };
      if (retired) {
        return false;
      }
      loop.update(latest);
      return true;
    },
  });

  let queue: Promise<unknown> | undefined;
  const enqueue = (work: () => Promise<unknown>) => {
    queue = (queue ?? Promise.resolve()).then(work).catch(report);
  };
  const end = (settleMessage: () => Promise<unknown>) => {
    retired = true;
    loop.stop();
    enqueue(async () => {
      compositor.cancel();
      try {
        await loop.waitForInFlight();
        await settleMessage();
      } finally {
        message.release();
      }
    });
  };
  return {
    push: (item) => {
      queue ??= compositor.start();
      enqueue(() => compositor.pushItemEvent(item));
    },
    retire: () =>
      end(async () => {
        if (!params.compact) {
          await editCard(latest, "success", ENDED_WAIT_TEXT);
        } else if (!(await message.remove())) {
          await message.edit({ text: ENDED_WAIT_TEXT });
        }
      }),
    fail: (text) =>
      end(async () => {
        if (!params.compact) {
          await editCard(latest, "error", text ?? ENDED_WAIT_TEXT);
        } else if (text === undefined) {
          await render(latest);
        } else {
          await message.edit({ text });
        }
      }),
  };
}
