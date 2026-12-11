/** Runtime generations and physical-record cleanup custody for ACPX resets. */
import type { AcpxRuntime as BaseAcpxRuntime } from "acpx/runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import { AcpRuntimeError } from "../runtime-api.js";
import {
  acpxOperationScope,
  type AcpxGeneration,
  type ResetAwareSessionStore,
} from "./runtime-session-store.js";

export class AcpxGenerationRegistry {
  private readonly generations = new Map<string, AcpxGeneration>();
  // The shared runtime can still hold a retired owner. Retain only resource
  // isolation after ordinary close, not a private runtime or full record.
  private readonly isolatedSessionResources = new Set<string>();
  private readonly privateDelegates = new Set<BaseAcpxRuntime>();
  private readonly retiringDelegates = new WeakSet<BaseAcpxRuntime>();
  private nextGenerationId = 0;
  private readonly generationOwner = Symbol("acpx-runtime-owner");
  private stopping = false;

  constructor(
    private readonly sessionStore: Pick<ResetAwareSessionStore, "isFresh" | "markFresh">,
    private readonly delegate: BaseAcpxRuntime,
    private readonly createDelegate: () => BaseAcpxRuntime,
  ) {}

  get isStopping(): boolean {
    return this.stopping;
  }

  assertRunning(): void {
    if (this.stopping) {
      throw new AcpRuntimeError("ACP_BACKEND_UNAVAILABLE", "ACP runtime is shut down.");
    }
  }

  fromCaptured(resource: string, captured: AcpxGeneration | undefined): AcpxGeneration {
    // Handles may cross plugin instances, but process-local custody may not.
    return captured?.owner === this.generationOwner ? captured : this.currentGeneration(resource);
  }

  prepareFresh(resource: string, invalidatedAcpSessionId?: string): void {
    const generation = this.generations.get(resource);
    if (generation) {
      this.retireGeneration(generation, invalidatedAcpSessionId);
    } else {
      this.sessionStore.markFresh(resource, invalidatedAcpSessionId);
    }
  }

  resolveDelegate(
    generation: AcpxGeneration,
    nativeTools: boolean,
    isolate = false,
  ): BaseAcpxRuntime {
    this.assertRunning();
    if (generation.delegate && generation.nativeTools !== nativeTools) {
      throw new AcpRuntimeError("ACP_TURN_FAILED", "ACP session tool ownership changed.");
    }
    if (!generation.delegate) {
      // Reset successors need isolation from the prior runtime's queued work.
      generation.delegate =
        generation.afterReset || isolate ? this.createDelegate() : this.delegate;
      generation.nativeTools = nativeTools;
      if (generation.delegate !== this.delegate) {
        this.privateDelegates.add(generation.delegate);
      }
    }
    return generation.delegate;
  }

  currentGeneration(resource: string): AcpxGeneration {
    this.assertRunning();
    let generation = this.generations.get(resource);
    if (!generation) {
      const fresh = this.sessionStore.isFresh(resource);
      const afterReset = fresh || this.isolatedSessionResources.has(resource);
      if (afterReset) {
        this.isolatedSessionResources.add(resource);
      }
      generation = {
        id: ++this.nextGenerationId,
        owner: this.generationOwner,
        resource,
        ensureQueue: new KeyedAsyncQueue(),
        retired: false,
        activeOperations: 0,
        pendingAdmissions: 0,
        admitted: false,
        activeRecordOperations: new Map(),
        closedRecordIds: new Set(),
        records: new Map(),
        closeCompleted: false,
        afterReset,
        awaitPriorWrites: fresh,
      };
      this.generations.set(resource, generation);
    }
    return generation;
  }

  async runAdmission<T>(
    resource: string,
    run: (generation: AcpxGeneration) => Promise<T>,
  ): Promise<T> {
    const generation = this.currentGeneration(resource);
    // Queued callers already captured this generation; the first failure cannot retire it under them.
    generation.pendingAdmissions += 1;
    try {
      return await generation.ensureQueue.enqueue(resource + "\u0000" + generation.id, async () => {
        const result = await run(generation);
        generation.admitted = true;
        return result;
      });
    } finally {
      generation.pendingAdmissions -= 1;
      this.releaseIdleGeneration(generation);
    }
  }

  private isRegistered(generation: AcpxGeneration): boolean {
    return this.generations.get(generation.resource) === generation;
  }

  retireGeneration(generation: AcpxGeneration, invalidatedAcpSessionId?: string): void {
    generation.retired = true;
    if (this.isRegistered(generation)) {
      this.generations.delete(generation.resource);
      this.sessionStore.markFresh(
        generation.resource,
        generation.records.get(generation.resource)?.acpSessionId ?? invalidatedAcpSessionId,
      );
    }
    void this.releaseRetiredDelegate(generation);
  }

  async abandonPreflight(generation: AcpxGeneration): Promise<void> {
    // Release only this admission's private clients. Logical close also cancels
    // record-wide work and writes closed state to the store shared with siblings.
    if (
      generation.delegate === this.delegate ||
      this.isStopping ||
      !this.isRegistered(generation) ||
      generation.activeOperations ||
      generation.pendingAdmissions
    ) {
      return;
    }
    generation.retired = true;
    this.generations.delete(generation.resource);
    await acpxOperationScope.run({ generation }, () => this.releaseRetiredDelegate(generation));
  }

  private async releaseRetiredDelegate(generation: AcpxGeneration): Promise<void> {
    const delegate = generation.delegate;
    if (
      !generation.retired ||
      generation.activeOperations !== 0 ||
      generation.pendingAdmissions !== 0 ||
      !delegate ||
      delegate === this.delegate ||
      this.retiringDelegates.has(delegate)
    ) {
      return;
    }
    this.retiringDelegates.add(delegate);
    // Post-reset runtimes belong to one generation. The normal shared runtime
    // stays service-owned because it may still host unrelated sessions.
    await delegate.shutdown().then(
      () => {
        this.privateDelegates.delete(delegate);
      },
      () => {
        /* Retain failed cleanup for service shutdown to report. */
      },
    );
  }

  retainGenerationOperation(
    generation: AcpxGeneration,
    recordId: string,
    target?: object,
  ): () => void {
    if (generation.provisionalOwner !== target) {
      generation.provisionalOwner = undefined;
    }
    generation.activeOperations += 1;
    generation.activeRecordOperations.set(
      recordId,
      (generation.activeRecordOperations.get(recordId) ?? 0) + 1,
    );
    return () => {
      const remaining = (generation.activeRecordOperations.get(recordId) ?? 1) - 1;
      if (remaining === 0) {
        generation.activeRecordOperations.delete(recordId);
        generation.closedRecordIds.delete(recordId);
      } else {
        generation.activeRecordOperations.set(recordId, remaining);
      }
      generation.activeOperations -= 1;
      this.releaseIdleGeneration(generation);
    };
  }

  private releaseIdleGeneration(generation: AcpxGeneration): void {
    if (
      !generation.retired &&
      (generation.closeCompleted || !generation.admitted) &&
      generation.pendingAdmissions === 0 &&
      generation.activeOperations === 0 &&
      generation.records.size === 0 &&
      this.isRegistered(generation)
    ) {
      // Empty reads and failed admissions own no reset intent or persistent-state mutation.
      generation.retired = true;
      this.generations.delete(generation.resource);
    }
    void this.releaseRetiredDelegate(generation);
  }

  assertCurrentGeneration(generation: AcpxGeneration): void {
    if (this.stopping || generation.retired) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        "ACP runtime operation was superseded by reset.",
      );
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    const results = await Promise.allSettled(
      [this.delegate, ...this.privateDelegates].map((delegate) => delegate.shutdown()),
    );
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) {
      throw new AggregateError(errors, "ACP runtime shutdown failed.");
    }
    this.privateDelegates.clear();
    this.generations.clear();
    this.isolatedSessionResources.clear();
  }
}
