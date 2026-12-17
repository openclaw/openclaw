import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/keyed-async-queue";

const IMAGE_SET_FLUSH_DELAY_MS = 4_000;

type PendingImageSetPart<TEvent, TLifecycle> = {
  index?: number;
  arrivedAt: number;
  event: TEvent;
  lifecycle: TLifecycle;
};

type PendingImageSet<TEvent, TLifecycle> = {
  parts: Map<string, PendingImageSetPart<TEvent, TLifecycle>>;
  total?: number;
  release: () => void;
  timer?: ReturnType<typeof setTimeout>;
};

type LineImageSetDelivery<TEvent, TLifecycle> = {
  events: readonly TEvent[];
  lifecycles: readonly TLifecycle[];
  missing?: number;
  finish: () => void;
};

function orderedParts<TEvent, TLifecycle>(
  pending: PendingImageSet<TEvent, TLifecycle>,
): readonly PendingImageSetPart<TEvent, TLifecycle>[] {
  return [...pending.parts.values()].toSorted(
    (left, right) =>
      (left.index ?? Number.MAX_SAFE_INTEGER) - (right.index ?? Number.MAX_SAFE_INTEGER) ||
      left.arrivedAt - right.arrivedAt,
  );
}

export function createLineImageSetIngressBuffer<TEvent, TLifecycle>() {
  const pendingBySet = new Map<string, PendingImageSet<TEvent, TLifecycle>>();
  const deliveredBySet = new Map<
    string,
    { messageIds: Set<string>; timer?: ReturnType<typeof setTimeout> }
  >();
  const pendingKey = (laneKey: string, senderKey: string, setId: string) =>
    `${laneKey}\u0000${senderKey}\u0000${setId}`;
  const laneChain = new Map<string, Promise<void>>();

  const enterLane = async (laneKey: string): Promise<() => void> => {
    const { promise: held, resolve: release } = createDeferred<void>();
    const { promise: turn, resolve: entered } = createDeferred<void>();
    void enqueueKeyedTask({
      tails: laneChain,
      key: laneKey,
      task: async () => {
        entered();
        await held;
      },
    });
    await turn;
    return release;
  };

  const admit = async (input: {
    laneKey: string;
    setId: string;
    senderKey: string;
    messageId: string;
    index?: number;
    total?: number;
    event: TEvent;
    lifecycle: TLifecycle;
  }): Promise<LineImageSetDelivery<TEvent, TLifecycle> | null> => {
    const part: PendingImageSetPart<TEvent, TLifecycle> = {
      index: input.index,
      arrivedAt: Date.now(),
      event: input.event,
      lifecycle: input.lifecycle,
    };

    const key = pendingKey(input.laneKey, input.senderKey, input.setId);
    const forming = pendingBySet.get(key);
    if (forming) {
      forming.parts.set(input.messageId, part);
      forming.total ??= input.total;
      if (forming.total !== undefined && forming.parts.size >= forming.total) {
        forming.release();
        return null;
      }
      if (forming.timer) {
        clearTimeout(forming.timer);
        forming.timer = setTimeout(forming.release, IMAGE_SET_FLUSH_DELAY_MS).unref();
      }
      return null;
    }

    const { promise: whole, resolve: release } = createDeferred<void>();
    const pending: PendingImageSet<TEvent, TLifecycle> = {
      parts: new Map([[input.messageId, part]]),
      total: input.total,
      release: () => {
        clearTimeout(pending.timer);
        release();
      },
    };
    pendingBySet.set(key, pending);
    const carried = deliveredBySet.get(key);
    if (carried) {
      clearTimeout(carried.timer);
      deliveredBySet.delete(key);
    }
    const carriedMessageIds = carried?.messageIds ?? new Set<string>();
    const releaseLane = await enterLane(input.laneKey);
    pending.timer = setTimeout(pending.release, IMAGE_SET_FLUSH_DELAY_MS).unref();
    if (pending.total !== undefined && pending.parts.size >= pending.total) {
      pending.release();
    }
    await whole;
    pendingBySet.delete(key);
    const ordered = orderedParts(pending);
    const deliveredMessageIds = new Set([...carriedMessageIds, ...pending.parts.keys()]);
    const missing = pending.total === undefined ? 0 : pending.total - deliveredMessageIds.size;
    if (missing > 0) {
      const carry: { messageIds: Set<string>; timer?: ReturnType<typeof setTimeout> } = {
        messageIds: deliveredMessageIds,
      };
      carry.timer = setTimeout(
        () => deliveredBySet.delete(key),
        IMAGE_SET_FLUSH_DELAY_MS * 5,
      ).unref();
      deliveredBySet.set(key, carry);
    }
    return {
      events: ordered.map((entry) => entry.event),
      lifecycles: ordered.map((entry) => entry.lifecycle),
      ...(missing > 0 ? { missing } : {}),
      finish: releaseLane,
    };
  };

  return { admit, enterLane, isBusy: (laneKey: string) => laneChain.has(laneKey) };
}
