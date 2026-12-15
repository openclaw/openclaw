import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeUniqueSingleOrTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type {
  ClaimableDedupe,
  ClaimableDedupeOptions,
  PersistentDedupeCheckOptions,
} from "./persistent-dedupe.types.js";

type ReplayScope = { sourceCommits: number };

const replayScope = resolveGlobalSingleton(
  Symbol.for("openclaw.channelReplayScope"),
  () => new AsyncLocalStorage<ReplayScope>(),
);

export function markChannelSourceCommitted(): void {
  const scope = replayScope.getStore();
  if (scope) {
    scope.sourceCommits += 1;
  }
}

type ReplayKeys = string | readonly (string | null | undefined)[] | null | undefined;

type ChannelReplayCommitOptions = Omit<PersistentDedupeCheckOptions, "namespace">;

export type ChannelReplayClaimHandle = {
  readonly keys: readonly [string, ...string[]];
  commit: (options?: ChannelReplayCommitOptions) => Promise<boolean>;
  release: (options?: { error?: unknown }) => void;
};

type ChannelReplayClaimResult =
  | { kind: "claimed"; handle: ChannelReplayClaimHandle }
  | { kind: "duplicate" }
  | { kind: "inflight"; pending: Promise<boolean> }
  | { kind: "invalid" };

type ChannelReplayProcessResult<T> =
  | { kind: "processed"; value: T }
  | { kind: "duplicate" }
  | { kind: "inflight"; pending: Promise<boolean> };

type ChannelReplayErrorMode = "commit" | "release" | "source-committed";

type ChannelReplayProcessOptions = {
  dedupe?: PersistentDedupeCheckOptions;
  /**
   * How to settle the claim when `process()` rejects.
   *
   * - `"release"` (default): release the claim so the event can be replayed.
   * - `"commit"`: keep the claim.
   * - `"source-committed"`: keep the claim only when the dispatcher marked the
   *   input as already having effects during this `process()` call.
   */
  onError?: ChannelReplayErrorMode | ((error: unknown) => ChannelReplayErrorMode);
};

export type ChannelReplayGuardParams<TEvent> = {
  dedupe: ClaimableDedupeOptions;
  buildReplayKey: (event: TEvent) => ReplayKeys;
  namespace?: (event: TEvent) => string | undefined;
};

export type ChannelReplayGuard<TEvent> = {
  claim: (
    event: TEvent,
    options?: PersistentDedupeCheckOptions,
  ) => Promise<ChannelReplayClaimResult>;
  shouldProcess: (event: TEvent, options?: PersistentDedupeCheckOptions) => Promise<boolean>;
  processGuarded: <T>(
    event: TEvent,
    process: () => Promise<T>,
    options?: ChannelReplayProcessOptions,
  ) => Promise<ChannelReplayProcessResult<T>>;
  hasRecent: (event: TEvent, options?: PersistentDedupeCheckOptions) => Promise<boolean>;
  forget: (event: TEvent, options?: PersistentDedupeCheckOptions) => Promise<boolean>;
  warmup: (namespace?: string, onError?: (error: unknown) => void) => Promise<number>;
  clearMemory: () => void;
};

async function settleReplayWrites(pending: Promise<boolean>[]): Promise<boolean> {
  try {
    return (await Promise.all(pending)).some(Boolean);
  } catch (error) {
    await Promise.allSettled(pending);
    throw error;
  }
}

export function createChannelReplayGuardWithDedupe<TEvent>(
  params: Omit<ChannelReplayGuardParams<TEvent>, "dedupe">,
  dedupe: ClaimableDedupe & Required<Pick<ClaimableDedupe, "forget">>,
): ChannelReplayGuard<TEvent> {
  const activeKeys = new Set<string>();
  const resolveKeys = (event: TEvent) =>
    normalizeUniqueSingleOrTrimmedStringList(params.buildReplayKey(event));
  const resolveOwnerKey = (key: string, options?: PersistentDedupeCheckOptions) =>
    `${options?.namespace?.trim() || "global"}\0${key}`;
  const resolveOptions = (
    event: TEvent,
    options?: PersistentDedupeCheckOptions,
  ): PersistentDedupeCheckOptions | undefined => {
    if (options?.namespace !== undefined) {
      return options;
    }
    const namespace = params.namespace?.(event);
    return namespace === undefined ? options : { ...options, namespace };
  };
  const forgetClaimOwnership = (
    keys: readonly string[],
    options?: PersistentDedupeCheckOptions,
  ) => {
    for (const key of keys) {
      activeKeys.delete(resolveOwnerKey(key, options));
    }
  };
  const releaseKeys = (
    keys: readonly string[],
    options?: { namespace?: string; error?: unknown },
  ) => {
    for (const key of keys) {
      dedupe.release(key, options);
    }
  };

  const commitKeys = async (
    keys: readonly string[],
    options?: PersistentDedupeCheckOptions,
  ): Promise<boolean> => {
    return settleReplayWrites(keys.map((key) => dedupe.commit(key, options)));
  };

  const createClaimHandle = (
    keys: [string, ...string[]],
    dedupeOptions?: PersistentDedupeCheckOptions,
  ): ChannelReplayClaimHandle => {
    const ownedKeys = Object.freeze(keys);
    let settlement:
      | { kind: "claimed" }
      | { kind: "committing"; pending: Promise<boolean> }
      | { kind: "released" } = { kind: "claimed" };
    return {
      keys: ownedKeys,
      commit: (options) => {
        if (settlement.kind === "committing") {
          return settlement.pending;
        }
        if (settlement.kind === "released") {
          return Promise.resolve(false);
        }
        const pending = commitKeys(
          ownedKeys,
          options
            ? { ...dedupeOptions, ...options, namespace: dedupeOptions?.namespace }
            : dedupeOptions,
        ).finally(() => forgetClaimOwnership(ownedKeys, dedupeOptions));
        settlement = { kind: "committing", pending };
        return pending;
      },
      release: (options) => {
        if (settlement.kind !== "claimed") {
          return;
        }
        settlement = { kind: "released" };
        releaseKeys(ownedKeys, { namespace: dedupeOptions?.namespace, error: options?.error });
        forgetClaimOwnership(ownedKeys, dedupeOptions);
      },
    };
  };

  const claim: ChannelReplayGuard<TEvent>["claim"] = async (event, options) => {
    const keys = resolveKeys(event);
    if (keys.length === 0) {
      return { kind: "invalid" };
    }
    const dedupeOptions = resolveOptions(event, options);
    const claimedKeys: string[] = [];
    const pending: Promise<boolean>[] = [];
    try {
      for (const key of keys) {
        const result = await dedupe.claim(key, dedupeOptions);
        if (result.kind === "claimed") {
          claimedKeys.push(key);
          activeKeys.add(resolveOwnerKey(key, dedupeOptions));
        } else if (result.kind === "inflight") {
          pending.push(result.pending);
        }
      }
    } catch (error) {
      releaseKeys(claimedKeys, { namespace: dedupeOptions?.namespace, error });
      forgetClaimOwnership(claimedKeys, dedupeOptions);
      throw error;
    }
    if (claimedKeys.length > 0) {
      return {
        kind: "claimed",
        handle: createClaimHandle(claimedKeys as [string, ...string[]], dedupeOptions),
      };
    }
    if (pending.length > 0) {
      const aggregate = Promise.all(pending).then((results) => results.some(Boolean));
      void aggregate.catch(() => {});
      return {
        kind: "inflight",
        pending: aggregate,
      };
    }
    return { kind: "duplicate" };
  };

  return {
    claim,
    shouldProcess: async (event, options) => {
      const result = await claim(event, options);
      if (result.kind === "invalid") {
        return true;
      }
      if (result.kind !== "claimed") {
        return false;
      }
      return await result.handle.commit();
    },
    processGuarded: async (event, process, options) => {
      const dedupeOptions = resolveOptions(event, options?.dedupe);
      const result = await claim(event, dedupeOptions);
      if (result.kind === "duplicate" || result.kind === "inflight") {
        return result;
      }
      if (result.kind === "invalid") {
        return { kind: "processed", value: await process() };
      }
      let value: Awaited<ReturnType<typeof process>>;
      const scope: ReplayScope = { sourceCommits: 0 };
      try {
        value = await replayScope.run(scope, process);
      } catch (error) {
        const errorMode =
          typeof options?.onError === "function"
            ? options.onError(error)
            : (options?.onError ?? "release");
        const sourceCommitted = errorMode === "source-committed" && scope.sourceCommits > 0;
        if (errorMode === "commit" || sourceCommitted) {
          await result.handle.commit();
        } else {
          result.handle.release({ error });
        }
        throw error;
      }
      await result.handle.commit();
      return { kind: "processed", value };
    },
    hasRecent: async (event, options) => {
      const keys = resolveKeys(event);
      if (keys.length === 0) {
        return false;
      }
      const dedupeOptions = resolveOptions(event, options);
      const results = await Promise.all(keys.map((key) => dedupe.hasRecent(key, dedupeOptions)));
      return results.some(Boolean);
    },
    forget: async (event, options) => {
      const dedupeOptions = resolveOptions(event, options);
      const keys = resolveKeys(event).filter(
        (key) => !activeKeys.has(resolveOwnerKey(key, dedupeOptions)),
      );
      if (keys.length === 0) {
        return false;
      }
      return settleReplayWrites(keys.map((key) => dedupe.forget(key, dedupeOptions)));
    },
    warmup: dedupe.warmup,
    clearMemory: dedupe.clearMemory,
  };
}
