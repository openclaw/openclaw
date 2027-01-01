import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { raceWithTimeout } from "@openclaw/retry";
import { requestResult, transactionComplete } from "../../lib/chat/control-ui-database.runtime.ts";
import {
  MAX_CHAT_THUMBNAILS,
  MAX_CHAT_THUMBNAIL_BYTES,
  boundChatThumbnails,
  chatThumbnailWeight,
} from "../../lib/chat/row-display-facts.ts";
import { listen } from "../../lib/reactive/listener.ts";
import * as json from "../../lib/snapshot-json.ts";
import {
  consumePrewarmedChatSnapshot,
  discardPrewarmedChatSnapshot,
  peekPrewarmedChatSnapshot,
  type PrewarmedSnapshot,
} from "./chat-snapshot-prewarm.ts";
import {
  getSessionCacheValue,
  MAX_CACHED_CHAT_SESSIONS,
  MAX_CACHED_CHAT_SNAPSHOT_WEIGHT,
  MAX_CACHED_CHAT_WEIGHT,
  setSessionCacheValue,
} from "./session-cache.ts";
import type {
  ChatCacheObserver,
  ChatMessageCache,
  ChatSessionSnapshot,
} from "./session-message-cache.ts";
import {
  accessSidebarSnapshot,
  sidebarRecordBytes,
  SIDEBAR_SNAPSHOT_PROJECTION_VERSION,
  type SidebarRecord,
} from "./session-sidebar-snapshot.ts";
import {
  isPersistableChatSnapshotKey,
  CHAT_SNAPSHOT_METADATA_STORE_NAME,
  CHAT_SNAPSHOT_STORE_NAME,
  debugSnapshotStore,
  openSessionSnapshotDatabase,
  readStoredChatSnapshotRecord,
  resetSessionSnapshotDatabase,
} from "./session-snapshot-database.ts";
import {
  snapshotStoreGeneration,
  sidebarSnapshotInvalidationMatches,
  sidebarSnapshotDeletedSessionKey,
  subscribeSnapshotInvalidation,
  type SessionSnapshotInvalidationReason,
  type SnapshotInvalidation,
} from "./session-snapshot-invalidation-events.ts";
import { deleteStoredChatSnapshot } from "./session-snapshot-invalidation.ts";
import {
  CHAT_SNAPSHOT_PROJECTION_VERSION,
  createSnapshotRecord,
} from "./session-snapshot-projection.ts";
import type { PreparedSnapshotRecord, SessionSnapshotMetadata } from "./session-snapshot-record.ts";
const CHAT_SNAPSHOT_WRITE_DELAY_MS = 500;
const CHAT_SNAPSHOT_IDLE_TIMEOUT_MS = 1000;

type PendingSessionState = Parameters<typeof createSnapshotRecord>[1] & {
  weight: number;
  retainedBoard?: boolean;
};
type SnapshotWrite = Omit<PendingSessionState, "savedAt">;
type SnapshotReadScope = {
  isCurrent: () => boolean;
  live: () => SnapshotWrite | undefined;
  dispose: () => void;
};

const activeStores = new Set<SessionSnapshotStore>();
type SnapshotRecordCodec = typeof import("./session-snapshot-record.ts");

async function loadSnapshotRecordCodec(): Promise<SnapshotRecordCodec | null> {
  try {
    const { parseSnapshotRecord, metadataRecordsSchema, recordSchema } =
      await import("./session-snapshot-record.ts");
    return { parseSnapshotRecord, metadataRecordsSchema, recordSchema };
  } catch (error) {
    debugSnapshotStore("snapshot codec could not be loaded", error);
    return null;
  }
}

function readSharedPrewarm(
  entry: PrewarmedSnapshot,
  read: () => Promise<ChatSessionSnapshot | null>,
) {
  const prepared: NonNullable<PrewarmedSnapshot["prepared"]> = (entry.prepared ??= {
    promise: read().then((snapshot) => {
      prepared.snapshot = snapshot;
      return snapshot;
    }),
  });
  return prepared;
}

export function waitForPrewarmedChatSnapshot(
  cacheKey: string,
  joinDetails = true,
  resolvedDashboard?: SessionSnapshotStore,
): Promise<unknown> | undefined {
  const entry = peekPrewarmedChatSnapshot();
  if (entry?.cacheKey !== cacheKey || entry.cancelled) {
    return resolvedDashboard && isPersistableChatSnapshotKey(cacheKey)
      ? raceWithTimeout(resolvedDashboard.warm(cacheKey), 100, () => undefined)
      : undefined;
  }
  if (entry.prepared?.snapshot !== undefined) {
    return joinDetails && entry.prepared.snapshot ? entry.detailsReady : undefined;
  }
  return raceWithTimeout(entry.ready ?? Promise.resolve(), 100, () => undefined).then(() =>
    joinDetails && entry.prepared?.snapshot ? entry.detailsReady : undefined,
  );
}

async function readSnapshotRecord(
  sessionKey: string,
  value: unknown,
  isCurrent: () => boolean,
  canRead: () => boolean = isCurrent,
): Promise<ChatSessionSnapshot | null> {
  if (value === undefined || !isPersistableChatSnapshotKey(sessionKey) || !canRead()) {
    return null;
  }
  if (asOptionalRecord(value)?.projectionVersion !== CHAT_SNAPSHOT_PROJECTION_VERSION) {
    if (isCurrent()) {
      debugSnapshotStore("discarding malformed snapshot record");
      await deleteStoredChatSnapshot(sessionKey, "cache-eviction");
    }
    return null;
  }
  const codec = await loadSnapshotRecordCodec();
  if (!codec || !canRead()) {
    return null;
  }
  const record = await codec.parseSnapshotRecord(value, sessionKey);
  if (!canRead()) {
    return null;
  }
  if (!record && isCurrent()) {
    debugSnapshotStore("discarding malformed snapshot record");
    await deleteStoredChatSnapshot(sessionKey, "cache-eviction");
  }
  return record?.snapshot ?? null;
}

export async function readPrewarmedChatSnapshot(
  cacheKey: string,
): Promise<ChatSessionSnapshot | null> {
  const entry = peekPrewarmedChatSnapshot();
  if (entry?.cacheKey !== cacheKey) {
    return null;
  }
  const snapshot = await readSharedPrewarm(entry, () =>
    entry.promise.then((value) =>
      readSnapshotRecord(entry.cacheKey, value, () => !entry.cancelled),
    ),
  ).promise;
  return snapshot && !entry.cancelled && peekPrewarmedChatSnapshot() === entry ? snapshot : null;
}

async function readSnapshotMetadata(): Promise<SessionSnapshotMetadata[] | null> {
  const codec = await loadSnapshotRecordCodec();
  if (!codec) {
    return [];
  }
  const { metadataRecordsSchema } = codec;
  const database = await openSessionSnapshotDatabase();
  if (!database) {
    return [];
  }
  try {
    const transaction = database.transaction(CHAT_SNAPSHOT_METADATA_STORE_NAME, "readonly");
    const values = await requestResult(
      transaction.objectStore(CHAT_SNAPSHOT_METADATA_STORE_NAME).getAll(),
    );
    await transactionComplete(transaction);
    const records = json.parseSnapshot(metadataRecordsSchema, values);
    if (!records) {
      debugSnapshotStore("resetting cache after metadata shape mismatch");
      await resetSessionSnapshotDatabase(database);
    }
    return records;
  } catch (error) {
    debugSnapshotStore("IndexedDB read failed", error);
    await resetSessionSnapshotDatabase(database);
    return null;
  } finally {
    database.close();
  }
}

function withBoard(
  write: SnapshotWrite | undefined,
  stored: Pick<ChatSessionSnapshot, "board" | "sessionId"> | null | undefined,
): SnapshotWrite | null | undefined {
  if (
    !write?.snapshot.sessionId ||
    stored?.sessionId !== write.snapshot.sessionId ||
    stored.board === undefined
  ) {
    return undefined;
  }
  const board = write.snapshot.board;
  if (
    board !== undefined &&
    (!write.retainedBoard ||
      !board ||
      (stored.board && board.receivedAtMs > stored.board.receivedAtMs))
  ) {
    return undefined;
  }
  try {
    const base = write.weight - (board ? JSON.stringify({ board }).length - 1 : 0);
    const weight = base + JSON.stringify({ board: stored.board }).length - 1;
    if (weight <= MAX_CACHED_CHAT_SNAPSHOT_WEIGHT) {
      return { snapshot: { ...write.snapshot, board: stored.board }, weight, retainedBoard: true };
    }
    if (board) {
      return { snapshot: { ...write.snapshot, board: undefined }, weight: base };
    }
  } catch {}
  return null;
}

async function writeSnapshotRecords(
  records: PreparedSnapshotRecord[],
  generation: number,
  codec: SnapshotRecordCodec,
  currentWrite: (sessionKey: string) => PendingSessionState | undefined,
): Promise<string[] | null> {
  if (records.length === 0 || generation !== snapshotStoreGeneration) {
    return null;
  }
  const { metadataRecordsSchema, recordSchema } = codec;
  const database = await openSessionSnapshotDatabase();
  if (!database) {
    return null;
  }
  try {
    if (generation !== snapshotStoreGeneration) {
      return null;
    }
    const currentRecords = records.filter(({ record }) => currentWrite(record.sessionKey));
    if (currentRecords.length === 0) {
      return [];
    }
    const transaction = database.transaction(
      [CHAT_SNAPSHOT_STORE_NAME, CHAT_SNAPSHOT_METADATA_STORE_NAME],
      "readwrite",
    );
    const snapshotStore = transaction.objectStore(CHAT_SNAPSHOT_STORE_NAME);
    const metadataStore = transaction.objectStore(CHAT_SNAPSHOT_METADATA_STORE_NAME);
    const currentValues = await requestResult(metadataStore.getAll());
    const current = json.parseSnapshot(metadataRecordsSchema, currentValues);
    if (!current) {
      transaction.abort();
      throw new Error("IndexedDB metadata shape mismatch");
    }
    const next = new Map(current.map((metadata) => [metadata.sessionKey, metadata]));
    for (const { record, metadata } of currentRecords) {
      const write = currentWrite(record.sessionKey);
      if (!write) {
        continue;
      }
      if (write.retainedBoard && next.has(record.sessionKey)) {
        const stored = json.parseSnapshot(
          recordSchema,
          await requestResult(snapshotStore.get(record.sessionKey)),
        );
        if (
          stored?.projectionVersion === CHAT_SNAPSHOT_PROJECTION_VERSION &&
          stored.sessionKey === record.sessionKey
        ) {
          const envelopeWeight = JSON.stringify({
            projectionVersion: record.projectionVersion,
            savedAt: record.savedAt,
            sessionId: record.sessionId,
            sessionKey: record.sessionKey,
          }).length;
          const snapshotWeight = metadata.weight - envelopeWeight;
          const merged = withBoard(
            {
              snapshot: record.snapshot,
              weight: snapshotWeight,
              retainedBoard: true,
            },
            stored.snapshot,
          );
          if (merged) {
            record.snapshot = merged.snapshot;
            metadata.weight += merged.weight - snapshotWeight;
          }
        }
      }
      if (!currentWrite(record.sessionKey)) {
        continue;
      }
      next.set(record.sessionKey, metadata);
      snapshotStore.put(record);
      metadataStore.put(metadata);
    }
    const oldestFirst = [...next.values()].toSorted((left, right) => left.savedAt - right.savedAt);
    let totalWeight = oldestFirst.reduce((sum, metadata) => sum + metadata.weight, 0);
    const evicted: string[] = [];
    while (oldestFirst.length > MAX_CACHED_CHAT_SESSIONS || totalWeight > MAX_CACHED_CHAT_WEIGHT) {
      const oldest = oldestFirst.shift();
      if (!oldest) {
        break;
      }
      totalWeight -= oldest.weight;
      snapshotStore.delete(oldest.sessionKey);
      metadataStore.delete(oldest.sessionKey);
      evicted.push(oldest.sessionKey);
    }
    let thumbnailCount = oldestFirst.reduce((sum, item) => sum + item.thumbnailCount, 0);
    let thumbnailBytes = oldestFirst.reduce((sum, item) => sum + item.thumbnailBytes, 0);
    for (const metadata of oldestFirst) {
      if (thumbnailCount <= MAX_CHAT_THUMBNAILS && thumbnailBytes <= MAX_CHAT_THUMBNAIL_BYTES) {
        break;
      }
      if (!metadata.thumbnailCount) {
        continue;
      }
      const record = json.parseSnapshot(
        recordSchema,
        await requestResult(snapshotStore.get(metadata.sessionKey)),
      );
      if (!record) {
        transaction.abort();
        throw new Error("IndexedDB thumbnail record mismatch");
      }
      const snapshot = boundChatThumbnails(record.snapshot, {
        count: Math.max(0, MAX_CHAT_THUMBNAILS - (thumbnailCount - metadata.thumbnailCount)),
        bytes: Math.max(0, MAX_CHAT_THUMBNAIL_BYTES - (thumbnailBytes - metadata.thumbnailBytes)),
      });
      const retained = chatThumbnailWeight(snapshot);
      thumbnailCount += retained.count - metadata.thumbnailCount;
      thumbnailBytes += retained.bytes - metadata.thumbnailBytes;
      snapshotStore.put({ ...record, snapshot });
      metadataStore.put({
        ...metadata,
        thumbnailCount: retained.count,
        thumbnailBytes: retained.bytes,
      });
    }
    await transactionComplete(transaction);
    return evicted;
  } catch (error) {
    debugSnapshotStore("resetting cache after IndexedDB write failure", error);
    await resetSessionSnapshotDatabase(database);
    return null;
  } finally {
    database.close();
  }
}

export class SessionSnapshotStore implements ChatCacheObserver {
  private connected = false;
  private pending = new Map<string, PendingSessionState>();
  private inFlight = new Map<string, PendingSessionState>();
  private readonly hydratedSnapshots = new Map<string, WeakRef<ChatSessionSnapshot>>();
  // One stored snapshot read ahead of an open, so the opening pane can paint it in its mount frame.
  private warmed:
    | {
        sessionKey: string;
        promise: Promise<ChatSessionSnapshot | null>;
        snapshot?: ChatSessionSnapshot;
      }
    | undefined;
  private readonly readScopes = new Map<string, { readers: number; write?: SnapshotWrite }>();
  private readonly savedAtBySession = new Map<string, number>();
  private savedAtSeed: Promise<void> | null = null;
  private cancelScheduledWrite: (() => void) | null = null;
  private writeChain = Promise.resolve();
  private draining: Promise<void> | null = null;

  constructor(private readonly memoryCache?: ChatMessageCache) {}

  connect(): void {
    this.connected = true;
    activeStores.add(this);
  }

  disconnect(): void {
    this.connected = false;
    this.forgetSidebar({});
    void this.flush().finally(() => {
      if (!this.connected) {
        activeStores.delete(this);
      }
    });
  }

  captureReadScope(sessionKey: string): SnapshotReadScope {
    const generation = snapshotStoreGeneration;
    const entry = this.readScopes.get(sessionKey) ?? { readers: 0 };
    this.readScopes.set(sessionKey, entry);
    entry.readers += 1;
    let disposed = false;
    const write = entry.write;
    const ownsRead = () =>
      !disposed &&
      generation === snapshotStoreGeneration &&
      this.readScopes.get(sessionKey) === entry;
    return {
      isCurrent: () => ownsRead() && entry.write === write,
      live: () => (ownsRead() ? entry.write : undefined),
      dispose: () => {
        if (disposed) {
          return;
        }
        disposed = true;
        entry.readers -= 1;
        if (entry.readers === 0 && this.readScopes.get(sessionKey) === entry) {
          this.readScopes.delete(sessionKey);
        }
      },
    };
  }

  async readSidebar<Model>(
    key: string,
    validate: (value: unknown) => Model | null,
  ): Promise<Model | null> {
    if (!this.connected) {
      return null;
    }
    const scope = this.captureReadScope(key);
    try {
      await this.writeChain;
      return await accessSidebarSnapshot(key, validate, () => this.connected && scope.isCurrent());
    } finally {
      scope.dispose();
    }
  }

  async writeSidebar<Model>(
    key: string,
    model: Model,
    validate: (value: unknown) => Model | null,
  ): Promise<boolean> {
    if (!this.connected || !key.startsWith("scope:[") || !key.includes("\u0000sidebar:")) {
      return false;
    }
    const scope = this.captureReadScope(key);
    try {
      const record: SidebarRecord = {
        sessionKey: key,
        savedAt: Date.now(),
        projectionVersion: SIDEBAR_SNAPSHOT_PROJECTION_VERSION,
        model: structuredClone(model),
      };
      if (sidebarRecordBytes(record) > 512 * 1024) {
        return false;
      }
      let written = false;
      this.writeChain = this.writeChain.then(async () => {
        written =
          (await accessSidebarSnapshot(
            key,
            validate,
            () => this.connected && scope.isCurrent(),
            record,
          )) !== null;
      });
      await this.writeChain;
      return written;
    } catch (error) {
      debugSnapshotStore("sidebar projection could not be cached", error);
      return false;
    } finally {
      scope.dispose();
    }
  }

  forgetSidebar(invalidation: SnapshotInvalidation): void {
    for (const key of this.readScopes.keys()) {
      if (
        key.includes("\u0000sidebar:") &&
        (sidebarSnapshotInvalidationMatches(key, invalidation) ||
          sidebarSnapshotDeletedSessionKey(key, invalidation))
      ) {
        this.forget(key);
      }
    }
  }

  warm(sessionKey: string): Promise<ChatSessionSnapshot | null> {
    if (this.warmed?.sessionKey !== sessionKey) {
      const pending = this.pending.get(sessionKey)?.snapshot;
      const reading =
        pending?.sessionId && pending.board !== undefined
          ? Promise.resolve(pending)
          : this.read(sessionKey);
      const warmed: NonNullable<SessionSnapshotStore["warmed"]> = {
        sessionKey,
        promise: reading
          .catch(() => null)
          .then((snapshot) => {
            if (this.warmed === warmed) {
              this.warmed = snapshot ? { ...warmed, snapshot } : undefined;
            }
            return snapshot;
          }),
      };
      this.warmed = warmed;
    }
    return this.warmed.promise;
  }

  readReady(sessionKey: string): ChatSessionSnapshot | undefined {
    const warmed = this.warmed;
    // A read still in flight stays for the pane's asynchronous hydration to adopt.
    if (warmed?.sessionKey === sessionKey && warmed.snapshot) {
      this.warmed = undefined;
      return warmed.snapshot;
    }
    const entry = peekPrewarmedChatSnapshot();
    const snapshot = entry?.prepared?.snapshot;
    if (entry?.cacheKey !== sessionKey || entry.cancelled || !snapshot) {
      return undefined;
    }
    consumePrewarmedChatSnapshot(sessionKey);
    setSessionCacheValue(this.hydratedSnapshots, sessionKey, new WeakRef(snapshot));
    return snapshot;
  }

  async read(sessionKey: string, opening = false): Promise<ChatSessionSnapshot | null> {
    if (opening || this.warmed?.sessionKey === sessionKey) {
      const reading = this.warm(sessionKey);
      try {
        return await reading;
      } finally {
        if (this.warmed?.promise === reading) {
          this.warmed = undefined;
        }
      }
    }
    const scope = this.captureReadScope(sessionKey);
    try {
      const prewarm = consumePrewarmedChatSnapshot(sessionKey);
      const read = () =>
        (prewarm?.promise ?? readStoredChatSnapshotRecord(sessionKey)).then((value) =>
          scope.isCurrent() || scope.live()
            ? readSnapshotRecord(
                sessionKey,
                value,
                scope.isCurrent,
                () => scope.isCurrent() || Boolean(scope.live()),
              )
            : null,
        );
      const prepared = prewarm ? readSharedPrewarm(prewarm, read) : undefined;
      const snapshot = await (prepared?.promise ?? read());
      if (!snapshot || !scope.isCurrent()) {
        return withBoard(scope.live(), snapshot)?.snapshot ?? null;
      }
      setSessionCacheValue(this.hydratedSnapshots, sessionKey, new WeakRef(snapshot));
      return snapshot;
    } finally {
      scope.dispose();
    }
  }

  loadSavedAtIndex(): Promise<void> {
    return (this.savedAtSeed ??= this.seedSavedAtIndex());
  }

  readSavedAt(sessionKey: string): number | null {
    return this.pending.get(sessionKey)?.savedAt ?? this.savedAtBySession.get(sessionKey) ?? null;
  }

  markOpened(sessionKey: string): void {
    const openedAt = Date.now();
    this.savedAtBySession.set(sessionKey, openedAt);
    const pending = this.pending.get(sessionKey);
    if (pending) {
      pending.savedAt = openedAt;
    }
  }

  write(sessionKey: string, snapshot: ChatSessionSnapshot, weight: number): void {
    if (!isPersistableChatSnapshotKey(sessionKey) || weight > MAX_CACHED_CHAT_SNAPSHOT_WEIGHT) {
      return;
    }
    const prior = this.pending.get(sessionKey) ?? this.inFlight.get(sessionKey);
    const retained = withBoard({ snapshot, weight }, prior?.snapshot);
    if (retained === null) {
      return;
    }
    const stored = this.readReady(sessionKey);
    const missingBoard = !retained && Boolean(snapshot.sessionId) && snapshot.board === undefined;
    const write = retained ?? { snapshot, weight, retainedBoard: missingBoard };
    if (missingBoard && peekPrewarmedChatSnapshot()?.cacheKey === sessionKey) {
      void this.warm(sessionKey);
    }
    discardPrewarmedChatSnapshot(sessionKey);
    const pending = this.readScopes.get(sessionKey);
    if (
      pending &&
      missingBoard &&
      (!pending.write || pending.write.snapshot.sessionId === snapshot.sessionId)
    ) {
      pending.write = write;
    } else {
      this.readScopes.delete(sessionKey);
      if (this.warmed?.sessionKey === sessionKey) {
        this.warmed = undefined;
      }
    }
    if (getSessionCacheValue(this.hydratedSnapshots, sessionKey)?.deref() === snapshot) {
      return;
    }
    this.hydratedSnapshots.delete(sessionKey);
    const current = (retained ?? withBoard(write, stored))?.snapshot;
    if (current) {
      this.warmed = { sessionKey, snapshot: current, promise: Promise.resolve(current) };
    }
    this.schedule(sessionKey, write);
  }

  async delete(sessionKey: string, reason?: SessionSnapshotInvalidationReason): Promise<void> {
    this.forget(sessionKey);
    await deleteStoredChatSnapshot(sessionKey, reason);
  }

  forget(sessionKey: string): void {
    discardPrewarmedChatSnapshot(sessionKey);
    this.readScopes.delete(sessionKey);
    this.pending.delete(sessionKey);
    this.inFlight.delete(sessionKey);
    this.hydratedSnapshots.delete(sessionKey);
    if (this.warmed?.sessionKey === sessionKey) {
      this.warmed = undefined;
    }
    this.savedAtBySession.delete(sessionKey);
    this.memoryCache?.delete(sessionKey);
  }

  flush(): Promise<void> {
    this.cancelScheduledWrite?.();
    this.cancelScheduledWrite = null;
    if (!this.draining) {
      this.draining = (async () => {
        try {
          await this.drainPending();
        } finally {
          this.draining = null;
          if (this.pending.size > 0) {
            await this.flush();
          }
        }
      })();
    }
    return this.draining;
  }

  private async drainPending(): Promise<void> {
    while (this.pending.size > 0) {
      const pending = this.pending;
      this.pending = new Map();
      this.inFlight = pending;
      const scopes = new Map(
        [...pending.keys()].map((sessionKey) => [sessionKey, this.captureReadScope(sessionKey)]),
      );
      try {
        const records: PreparedSnapshotRecord[] = [];
        let weight = 0;
        for (const [sessionKey, state] of pending) {
          const record = await createSnapshotRecord(sessionKey, state);
          if (!record) {
            if (scopes.get(sessionKey)!.isCurrent()) {
              await this.delete(sessionKey, "cache-eviction");
            }
            continue;
          }
          records.push(record);
          weight += record.metadata.weight;
          while (weight > MAX_CACHED_CHAT_WEIGHT) {
            weight -= records.shift()!.metadata.weight;
          }
        }
        const codec = await loadSnapshotRecordCodec();
        if (!codec) {
          return;
        }
        const generation = snapshotStoreGeneration;
        this.writeChain = this.writeChain.then(async () => {
          const currentWrite = (sessionKey: string) =>
            scopes.get(sessionKey)!.isCurrent() ? pending.get(sessionKey) : undefined;
          const evicted = await writeSnapshotRecords(records, generation, codec, currentWrite);
          if (evicted === null) {
            this.savedAtBySession.clear();
            return;
          }
          for (const { metadata } of records) {
            const write = currentWrite(metadata.sessionKey);
            if (write) {
              if (write.retainedBoard && this.warmed?.sessionKey === metadata.sessionKey) {
                this.warmed = undefined;
              }
              const openedAt = this.savedAtBySession.get(metadata.sessionKey) ?? 0;
              this.savedAtBySession.set(metadata.sessionKey, Math.max(openedAt, metadata.savedAt));
            }
          }
          for (const sessionKey of evicted) {
            this.savedAtBySession.delete(sessionKey);
          }
        });
        await this.writeChain;
      } finally {
        this.inFlight.clear();
        for (const scope of scopes.values()) {
          scope.dispose();
        }
      }
    }
  }

  forgetScope(prefix: string): void {
    for (const key of new Set([
      ...(this.warmed ? [this.warmed.sessionKey] : []),
      ...this.readScopes.keys(),
      ...this.pending.keys(),
      ...this.inFlight.keys(),
      ...this.hydratedSnapshots.keys(),
      ...this.savedAtBySession.keys(),
      ...(this.memoryCache?.keys() ?? []),
    ])) {
      if (key.startsWith(prefix)) {
        this.forget(key);
      }
    }
  }

  clearMemory(): void {
    this.cancelScheduledWrite?.();
    this.cancelScheduledWrite = null;
    this.pending.clear();
    this.inFlight.clear();
    this.hydratedSnapshots.clear();
    this.warmed = undefined;
    this.readScopes.clear();
    this.savedAtBySession.clear();
    this.memoryCache?.clear();
  }

  async whenIdle(): Promise<void> {
    await this.draining;
    await this.whenWritesIdle();
  }

  async whenWritesIdle(): Promise<void> {
    let accepted: Promise<void>;
    do {
      accepted = this.writeChain;
      await accepted;
    } while (accepted !== this.writeChain);
  }

  private schedule(sessionKey: string, write: SnapshotWrite): void {
    const pending = {
      savedAt: this.readSavedAt(sessionKey) ?? Date.now(),
      ...write,
    };
    this.pending.delete(sessionKey);
    this.pending.set(sessionKey, pending);
    let totalWeight = [...this.pending.values()].reduce((sum, value) => sum + value.weight, 0);
    while (this.pending.size > MAX_CACHED_CHAT_SESSIONS || totalWeight > MAX_CACHED_CHAT_WEIGHT) {
      const oldestKey = this.pending.keys().next().value!;
      totalWeight -= this.pending.get(oldestKey)!.weight;
      this.pending.delete(oldestKey);
    }
    if (this.cancelScheduledWrite) {
      return;
    }
    const timer = globalThis.setTimeout(() => {
      this.cancelScheduledWrite = null;
      if (typeof globalThis.requestIdleCallback === "function") {
        const idle = globalThis.requestIdleCallback(() => void this.flush(), {
          timeout: CHAT_SNAPSHOT_IDLE_TIMEOUT_MS,
        });
        this.cancelScheduledWrite = () => globalThis.cancelIdleCallback(idle);
      } else {
        void this.flush();
      }
    }, CHAT_SNAPSHOT_WRITE_DELAY_MS);
    this.cancelScheduledWrite = () => globalThis.clearTimeout(timer);
  }

  private async seedSavedAtIndex(): Promise<void> {
    const records = await readSnapshotMetadata();
    if (!records) {
      this.savedAtBySession.clear();
      return;
    }
    for (const record of records) {
      const current = this.savedAtBySession.get(record.sessionKey) ?? 0;
      this.savedAtBySession.set(record.sessionKey, Math.max(current, record.savedAt));
    }
  }
}

subscribeSnapshotInvalidation(async (invalidation) => {
  const { sessionKey, scopePrefix } = invalidation;
  for (const store of activeStores) {
    store.forgetSidebar(invalidation);
    if (scopePrefix) {
      store.forgetScope(scopePrefix);
    } else if (sessionKey) {
      store.forget(sessionKey);
    } else {
      store.clearMemory();
    }
  }
  await Promise.all([...activeStores].map((store) => store.whenWritesIdle()));
});

function flushActiveStores(): void {
  for (const store of activeStores) {
    void store.flush();
  }
}

if (typeof window !== "undefined") {
  listen(window, "pagehide", flushActiveStores);
  listen(document, "visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushActiveStores();
    }
  });
}
