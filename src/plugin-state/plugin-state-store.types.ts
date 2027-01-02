import type { Result } from "@openclaw/normalization-core/result";
import type {
  SessionEntryCurrentCheck,
  SessionEntriesCurrentCheck,
} from "../config/sessions/session-entry-current.types.js";
import type { PluginStateStoreError } from "./plugin-state-error.js";

export {
  PluginStateStoreError,
  type PluginStateStoreErrorCode,
  type PluginStateStoreOperation,
} from "./plugin-state-error.js";

export type PluginStateEntry<T> = {
  key: string;
  value: T;
  createdAt: number;
  expiresAt?: number;
};

export type PluginStateObservation<T> = {
  value: T | undefined;
  comparison: string;
};

export type PluginStateCompareIntent<T> =
  | { operation: "update"; action: "set"; value: T; ttlMs?: number }
  | { operation: "update" | "delete"; action: "keep" }
  | { operation: "delete"; action: "delete" };

export type PluginStateCompareResult<T> =
  | { status: "applied" | "unchanged" }
  | { status: "conflict"; current: PluginStateObservation<T> };

export type PluginStateComparisonCondition = {
  namespace: string;
  key: string;
  comparison: string;
};

export type PluginStateActionAuthority = {
  assertCurrent: () => void;
  sessionEntryCurrent?: SessionEntryCurrentCheck | SessionEntriesCurrentCheck;
};

export type PluginStateOperationDefinitions = Record<string, { input: unknown; output: unknown }>;

export type PluginStateOperationCommand<Operations extends PluginStateOperationDefinitions> = {
  [Type in keyof Operations & string]: { type: Type; input: Operations[Type]["input"] };
}[keyof Operations & string];

export type PluginStateOperationTransaction = {
  lookup(store: number, key: string): unknown;
  lookupMany<T = unknown>(keys: readonly { store: number; key: string }[]): Array<T | undefined>;
  entries<T = unknown>(store: number): PluginStateEntry<T>[];
  set(
    store: number,
    key: string,
    value: unknown,
    options?: { ttlMs?: number; evictSameKeysFrom?: number },
  ): void;
  delete(store: number, key: string): boolean;
};

export type PluginStateOperationHandler<Operations extends PluginStateOperationDefinitions> = (
  command: PluginStateOperationCommand<Operations>,
  transaction: PluginStateOperationTransaction,
) => Operations[keyof Operations]["output"];

export type PluginStateOperationReceipt<T> = {
  value: T;
  assertCurrent: () => void;
};

export type PluginStateOperation<Operations extends PluginStateOperationDefinitions> = {
  execute<Type extends keyof Operations & string>(
    command: { type: Type; input: Operations[Type]["input"] },
    options: {
      writeStores: readonly number[];
      watchStores?: readonly number[];
      missingValue?: Operations[Type]["output"];
      ifEmpty?: { store: number; value: Operations[Type]["output"] };
    },
  ): Promise<PluginStateOperationReceipt<Operations[Type]["output"]>>;
};

export type PluginStateKeyRange = {
  keyStartInclusive: string;
  keyEndExclusive: string;
  limit: number;
  order?: "asc" | "desc";
  exclusiveStart?: boolean;
  valueFilter?: { path: string; equals: string };
};

export type PluginStateKeyRangeParams = {
  pluginId: string;
  namespace: string;
} & PluginStateKeyRange;

export type PluginStateMoveEntries = {
  namespace: string;
  entries: Array<{ sourceKey: string; targetKey: string }>;
};

type PluginStateKeyedStoreBase<T> = {
  createOperation?: <Operations extends PluginStateOperationDefinitions>(
    stores: readonly Pick<PluginStateKeyedStore<unknown>, "lookup" | "entries">[],
    handler: { moduleName: string; exportName: string },
    authority?: { assertCurrent(): void; sourceReceipt?: PluginStateOperationReceipt<unknown> },
  ) => PluginStateOperation<Operations>;
  observe?: (key: string) => Promise<PluginStateObservation<T>>;
  compareAndApply?: (
    key: string,
    comparison: string,
    intent: PluginStateCompareIntent<T>,
    options?: { conditions: readonly PluginStateComparisonCondition[] },
  ) => Promise<PluginStateCompareResult<T>>;
  register(
    key: string,
    value: T,
    opts?: { ttlMs?: number; assertCurrent?: () => void },
  ): Promise<void>;
  registerIfAbsent(key: string, value: T, opts?: { ttlMs?: number }): Promise<boolean>;
  /**
   * The updater runs synchronously in the transaction; undefined leaves the entry unchanged.
   * @deprecated Use observe and compareAndApply to prepare data outside the worker transaction.
   * Removal of this synchronous callback is pending until published plugins have migrated.
   */
  update?: (
    key: string,
    updateValue: (current: T | undefined) => T | undefined,
    opts?: { ttlMs?: number },
  ) => Promise<boolean>;
  /**
   * The synchronous predicate and conditional deletion run in one transaction.
   * @deprecated Use observe and compareAndApply, or deleteIfEqual for JSON scalars.
   * Removal of this synchronous callback is pending until published plugins have migrated.
   */
  deleteIf?: (key: string, predicate: (current: T) => boolean) => Promise<boolean>;
  deleteIfEqual?: (key: string, expected: string | number | boolean | null) => Promise<boolean>;
  lookup(key: string): Promise<T | undefined>;
  lookupMany?: (
    keys: readonly string[],
  ) => Promise<Array<Result<T | undefined, PluginStateStoreError>>>;
  consume(key: string): Promise<T | undefined>;
  delete(
    key: string,
    opts?: { assertCurrent?: () => void; signal?: AbortSignal },
  ): Promise<boolean>;
  deleteKeys?: (
    keys: readonly string[],
    options?: { alsoFrom: Pick<PluginStateKeyedStore<unknown>, "lookup" | "entries"> },
  ) => Promise<void>;
  entries(): Promise<PluginStateEntry<T>[]>;
  entriesInKeyRange?: (range: PluginStateKeyRange) => Promise<PluginStateEntry<T>[]>;
  moveEntriesFrom?: (source: PluginStateMoveEntries) => Promise<number>;
  count?: () => Promise<number>;
  clear(): Promise<void>;
};

export type PluginStateKeyedStore<T, Version extends 1 | 2 = 1> = Version extends 2
  ? Required<
      Omit<PluginStateKeyedStoreBase<T>, "update" | "deleteIf" | "createOperation" | "deleteKeys">
    > &
      Pick<PluginStateKeyedStoreBase<T>, "createOperation" | "deleteKeys">
  : PluginStateKeyedStoreBase<T> & {
      withCurrent?: (authority: PluginStateActionAuthority) => PluginStateKeyedStore<T, 2>;
    };

/**
 * Synchronous plugin-state compatibility contract.
 * @deprecated Use PluginStateKeyedStore<T, 2> from api.runtime.state.openKeyedStoreV2
 * and await its operations. Removal of this synchronous API is pending until published plugins have migrated.
 */
export type PluginStateSyncKeyedStore<T> = {
  /** @deprecated Await PluginStateKeyedStore.register; removal is pending until published plugins have migrated. */
  register(key: string, value: T, opts?: { ttlMs?: number }): void;
  /** @deprecated Await PluginStateKeyedStore.registerIfAbsent; removal is pending until published plugins have migrated. */
  registerIfAbsent(key: string, value: T, opts?: { ttlMs?: number }): boolean;
  /**
   * Expiry options are consumed after the synchronous updater returns.
   * @deprecated Use observe and compareAndApply; removal is pending until published plugins have migrated.
   */
  update?: (
    key: string,
    updateValue: (current: T | undefined) => T | undefined,
    opts?: { ttlMs?: number },
  ) => boolean;
  /** @deprecated Use observe and compareAndApply; removal is pending until published plugins have migrated. */
  deleteIf?: (key: string, predicate: (current: T) => boolean) => boolean;
  /** @deprecated Await PluginStateKeyedStore.lookup; removal is pending until published plugins have migrated. */
  lookup(key: string): T | undefined;
  /**
   * Positional outcomes for at most 10,000 keys; missing/expired values are undefined.
   * @deprecated Await PluginStateKeyedStore.lookupMany; removal is pending until published plugins have migrated.
   */
  lookupMany?: (keys: readonly string[]) => Array<Result<T | undefined, PluginStateStoreError>>;
  /** @deprecated Await PluginStateKeyedStore.consume; removal is pending until published plugins have migrated. */
  consume(key: string): T | undefined;
  /** @deprecated Await PluginStateKeyedStore.delete; removal is pending until published plugins have migrated. */
  delete(key: string): boolean;
  /** @deprecated Await PluginStateKeyedStore.entries; removal is pending until published plugins have migrated. */
  entries(): PluginStateEntry<T>[];
  /**
   * Counts live stored rows without decoding values; absent on older hosts and adapters.
   * @deprecated Await PluginStateKeyedStore.count; removal is pending until published plugins have migrated.
   */
  count?: () => number;
  /** @deprecated Await PluginStateKeyedStore.clear; removal is pending until published plugins have migrated. */
  clear(): void;
};

export type PluginStateOverflowPolicy = "evict-oldest" | "reject-new";

export type OpenKeyedStoreOptions = {
  namespace: string;
  maxEntries: number;
  retention?: "bounded";
  overflowPolicy?: PluginStateOverflowPolicy;
  defaultTtlMs?: number;
  env?: NodeJS.ProcessEnv;
};

export type OpenRetainedKeyedStoreOptions = {
  namespace: string;
  retention: "retained";
  maxEntries?: never;
  overflowPolicy?: never;
  defaultTtlMs?: never;
  env?: NodeJS.ProcessEnv;
};

export type OpenAsyncKeyedStoreOptions = OpenKeyedStoreOptions | OpenRetainedKeyedStoreOptions;
