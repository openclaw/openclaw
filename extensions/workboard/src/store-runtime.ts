import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  WorkboardBoardSummary,
  WorkboardChange,
  WorkboardListResult,
} from "@openclaw/workboard-contract";
import type {
  WorkboardCardStore,
  WorkboardKeyedStore,
  WorkboardWriteAuthority,
} from "./persistence-types.js";

export class WorkboardStoreRuntime {
  protected boardList: Promise<{ boards: WorkboardBoardSummary[] }> | undefined;
  protected readonly cardLists = new Map<
    string | undefined,
    Promise<
      WorkboardListResult & {
        boards: WorkboardBoardSummary[];
        revision: WorkboardChange & { boardId?: string; sessionKey?: string };
      }
    >
  >();
  private readonly operationScope = new AsyncLocalStorage<{ active: boolean }>();
  private readonly operations = new Set<Promise<unknown>>();
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private closePromise: Promise<void> | undefined;
  private sealed = false;
  protected cardsRevision: WorkboardChange = { epoch: randomUUID(), revision: 1 };
  private sessionBoardRevision: WorkboardChange = { epoch: this.cardsRevision.epoch, revision: 1 };
  private writeToken: string | undefined;
  private revision = 0;
  onChange: ((change: WorkboardChange) => void) | undefined;
  private readonly initialization: Promise<void>;

  constructor(
    private readonly closePersistence?: () => void | Promise<void>,
    ready?: Promise<void>,
    private readonly runWithWriteAuthority?: WorkboardWriteAuthority,
    private readonly readWriteToken?: () => string | undefined,
  ) {
    this.initialization = ready ?? Promise.resolve();
    void this.initialization.catch(() => {});
  }

  ready(): Promise<void> {
    return this.runOperation(() => undefined);
  }

  get sessionsRevision(): WorkboardChange {
    this.refreshWriteReceipt();
    return this.sessionBoardRevision;
  }

  protected refreshWriteReceipt(): string | undefined {
    if (!this.readWriteToken) {
      return "local";
    }
    const current = this.readWriteToken();
    if (current === undefined || current !== this.writeToken) {
      this.writeToken = current;
      this.invalidateCards();
      this.invalidateSessionBoards();
    }
    return current;
  }

  async runOperation<T>(run: () => T | Promise<T>): Promise<T> {
    if (this.sealed && !this.operationScope.getStore()?.active) {
      throw new Error("workboard store is closed.");
    }
    const context = { active: true };
    const operation = this.operationScope.run(context, async () => {
      await this.initialization;
      return await run();
    });
    this.operations.add(operation);
    try {
      return await operation;
    } finally {
      context.active = false;
      this.operations.delete(operation);
    }
  }

  close(): Promise<void> {
    this.sealed = true;
    this.closePromise ??= Promise.resolve()
      .then(async () => {
        while (this.operations.size > 0) {
          await Promise.allSettled(this.operations);
        }
        this.cardLists.clear();
        this.boardList = undefined;
        this.operationScope.disable();
        await this.closePersistence?.();
      })
      .catch((error: unknown) => {
        this.closePromise = undefined;
        throw error;
      });
    return this.closePromise;
  }

  private wrapMethod<S, K extends keyof S>(
    store: S,
    key: K,
    mutate?: { changed?: (result: never) => boolean; sessions?: boolean },
  ): S[K] {
    return ((...args: unknown[]) => {
      const run = () => (store[key] as (...a: unknown[]) => Promise<unknown>)(...args); // SAFETY: key constrained to async store method
      return mutate
        ? this.trackMutation(
            run,
            // SAFETY: changed predicate matches method return type
            mutate.changed as ((r: unknown) => boolean) | undefined,
            mutate.sessions,
          )
        : this.runOperation(run);
    }) as S[K]; // SAFETY: wrapper preserves wrapped method signature S[K]
  }

  protected track<T>(
    store: WorkboardKeyedStore<T>,
    {
      notifyChanges = true,
      sessions = false,
    }: { notifyChanges?: boolean; sessions?: boolean } = {},
  ): WorkboardKeyedStore<T> {
    return {
      register: this.wrapMethod(store, "register", { changed: () => notifyChanges, sessions }),
      lookup: this.wrapMethod(store, "lookup"),
      delete: this.wrapMethod(store, "delete", {
        changed: (d: boolean) => d && notifyChanges,
        sessions,
      }),
      entries: this.wrapMethod(store, "entries"),
    };
  }

  protected trackCardStore(store: WorkboardCardStore): WorkboardCardStore {
    return {
      ...this.track(store),
      entries: this.wrapMethod(store, "entries"),
      registerIfAbsent: this.wrapMethod(store, "registerIfAbsent", {}),
      registerIfUpdatedAt: this.wrapMethod(store, "registerIfUpdatedAt", {}),
      deleteIfUpdatedAt: this.wrapMethod(store, "deleteIfUpdatedAt", {}),
      claimIfOwnerAvailable: this.wrapMethod(store, "claimIfOwnerAvailable", {
        changed: (result: string) => result === "updated",
      }),
      findCardIdsByPrefix: this.wrapMethod(store, "findCardIdsByPrefix"),
      listCardStatuses: this.wrapMethod(store, "listCardStatuses"),
      listBoardAggregates: this.wrapMethod(store, "listBoardAggregates"),
      listStatsAggregates: this.wrapMethod(store, "listStatsAggregates"),
      hasCards: this.wrapMethod(store, "hasCards"),
    };
  }

  protected trackMutation<T>(
    run: () => Promise<T>,
    changed: (result: T) => boolean = Boolean,
    sessions = false,
  ): Promise<T> {
    return this.runOperation(async () => {
      try {
        const result = await run();
        if (changed(result)) {
          this.invalidateCards();
          if (sessions) {
            this.invalidateSessionBoards();
          }
        }
        return result;
      } catch (error) {
        this.invalidateCards();
        if (sessions) {
          this.invalidateSessionBoards();
        }
        throw error;
      }
    });
  }

  invalidateSessionBoards(): void {
    this.sessionBoardRevision = {
      ...this.sessionBoardRevision,
      revision: this.sessionBoardRevision.revision + 1,
    };
  }

  announceChangeEpoch(): void {
    this.emit();
  }

  protected async enqueueMutation<T>(
    run: () => Promise<T>,
    assertCurrent?: () => void,
  ): Promise<T> {
    return await this.runOperation(async () => {
      const runAndNotify = () =>
        this.withMutationAuthority(() => this.runMutation(run), assertCurrent);
      const result = this.mutationQueue.then(runAndNotify, runAndNotify);
      this.mutationQueue = result.then(
        () => undefined,
        () => undefined,
      );
      return await result;
    });
  }

  protected async withMutationAuthority<T>(
    run: () => Promise<T>,
    assertCurrent?: () => void,
  ): Promise<T> {
    if (!assertCurrent) {
      return await run();
    }
    if (!this.runWithWriteAuthority) {
      throw new Error("Workboard persistence does not support current-owner admission.");
    }
    return await this.runWithWriteAuthority(assertCurrent, run);
  }

  private async runMutation<T>(run: () => Promise<T>): Promise<T> {
    const initialRevision = this.cardsRevision.revision;
    try {
      return await run();
    } finally {
      if (this.cardsRevision.revision !== initialRevision) {
        this.emit();
      }
    }
  }

  private invalidateCards(): void {
    this.cardLists.clear();
    this.boardList = undefined;
    this.cardsRevision = { ...this.cardsRevision, revision: this.cardsRevision.revision + 1 };
  }

  private emit(): void {
    this.refreshWriteReceipt();
    const change = {
      epoch: this.cardsRevision.epoch,
      revision: ++this.revision,
      cardsRevision: this.cardsRevision.revision,
      sessionsRevision: this.sessionBoardRevision.revision,
    };
    try {
      this.onChange?.(change);
    } catch {}
  }
}
