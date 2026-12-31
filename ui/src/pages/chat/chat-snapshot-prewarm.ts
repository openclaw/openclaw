import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { finishBootFrame } from "../../app/boot-composer.ts";
import { loadChatDetailsDesktopComposition } from "./components/chat-details-desktop-loader.ts";
import { readStoredChatSnapshotRecord } from "./session-snapshot-database.ts";
import {
  snapshotStoreGeneration,
  subscribeSnapshotInvalidation,
} from "./session-snapshot-invalidation-events.ts";

type PreparedSnapshotRead = ReturnType<
  typeof import("./session-snapshot-store.ts").readPrewarmedChatSnapshot
>;

export type PrewarmedSnapshot = {
  cacheKey: string;
  cancelled: boolean;
  promise: Promise<unknown>;
  ready?: Promise<void>;
  detailsReady?: Promise<void>;
  prepared?: {
    promise: PreparedSnapshotRead;
    snapshot?: Awaited<PreparedSnapshotRead>;
  };
};

let pending: PrewarmedSnapshot | undefined;
export let prewarmedHistoryStateValidator:
  | typeof import("../../lib/protocol-validators.generated/history-state.js").isChatHistoryState
  | undefined;

export async function loadChatHistoryStateValidator() {
  const { isChatHistoryState } =
    await import("../../lib/protocol-validators.generated/history-state.js");
  prewarmedHistoryStateValidator = isChatHistoryState;
  return isChatHistoryState;
}

export function peekPrewarmedChatSnapshot(): PrewarmedSnapshot | undefined {
  return pending;
}

export function discardPrewarmedChatSnapshot(cacheKey?: string): void {
  if (pending && (cacheKey === undefined || pending.cacheKey === cacheKey)) {
    finishBootFrame();
    pending.cancelled = true;
    pending = undefined;
  }
}

export function chatDetailsDockingLayout(
  layout: readonly [viewportWidth: number, ...facts: unknown[]],
) {
  return JSON.stringify(layout);
}

function matchesDockingViewport(layout: unknown): boolean {
  try {
    const tuple: unknown = JSON.parse(typeof layout === "string" ? layout : "null");
    return Array.isArray(tuple) && tuple[0] === window.innerWidth;
  } catch {
    return false;
  }
}

function loadSnapshotStore() {
  return import("./session-snapshot-store.ts");
}

export function stageProtectedChatSnapshot(cacheKey: string) {
  const generation = snapshotStoreGeneration;
  const record = Promise.all([readStoredChatSnapshotRecord(cacheKey), loadSnapshotStore()])
    .then(([value, store]) =>
      generation === snapshotStoreGeneration
        ? (store.discardObsoleteProjection(cacheKey, value) ?? value)
        : undefined,
    )
    .catch(() => undefined);
  return () => {
    if (generation === snapshotStoreGeneration) {
      void prewarmChatSnapshot(cacheKey, record);
    }
  };
}

export function prewarmChatSnapshot(cacheKey: string, staged?: Promise<unknown>): Promise<void> {
  discardPrewarmedChatSnapshot();
  const generation = snapshotStoreGeneration;
  const entry: PrewarmedSnapshot = {
    cacheKey,
    cancelled: false,
    promise: (staged ?? readStoredChatSnapshotRecord(cacheKey))
      .then((record) => {
        if (entry.cancelled || generation !== snapshotStoreGeneration) {
          return undefined;
        }
        const snapshot = asOptionalRecord(asOptionalRecord(record)?.snapshot);
        const details = asOptionalRecord(snapshot?.details);
        const docking = asOptionalRecord(details?.docking);
        if (docking?.wide === true && matchesDockingViewport(docking.layout)) {
          entry.detailsReady = loadChatDetailsDesktopComposition().then(
            () => undefined,
            () => undefined,
          );
        }
        return record;
      })
      .catch(() => undefined),
  };
  pending = entry;
  entry.ready = (async () => {
    try {
      const [{ readPrewarmedChatSnapshot }] = await Promise.all([
        loadSnapshotStore(),
        loadChatHistoryStateValidator(),
      ]);
      if (pending !== entry || (await readPrewarmedChatSnapshot(cacheKey))) {
        return;
      }
    } catch {}
    if (pending === entry) {
      finishBootFrame();
    }
  })();
  return entry.ready;
}

export function consumePrewarmedChatSnapshot(cacheKey: string): PrewarmedSnapshot | undefined {
  if (pending?.cacheKey !== cacheKey) {
    return undefined;
  }
  const prewarm = pending;
  pending = undefined;
  return prewarm;
}

subscribeSnapshotInvalidation(({ sessionKey, scopePrefix }) => {
  if (!scopePrefix || pending?.cacheKey.startsWith(scopePrefix)) {
    discardPrewarmedChatSnapshot(sessionKey);
  }
});
