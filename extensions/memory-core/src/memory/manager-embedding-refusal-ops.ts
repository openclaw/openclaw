import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type {
  MemoryEmbeddingProvider,
  MemoryEmbeddingProviderRuntime,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { createSubsystemLogger } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import type { MemorySearchRuntimeDebug } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { resolveEmbeddingProviderAdapterTransport } from "./embeddings.js";
import { MemoryManagerEmbeddingOps } from "./manager-embedding-ops.js";
import {
  classifyEmbeddingEndpointFailure,
  formatMemoryEmbeddingRefusal,
  isSameMemoryEmbeddingEndpoint,
  readMemoryEmbeddingEndpoint,
  type MemoryEmbeddingEndpoint,
  type MemoryEmbeddingRefusal,
} from "./manager-embedding-refusal.js";
import type { MemoryManagerProviderFactory } from "./manager-registry.js";

const log = createSubsystemLogger("memory");

export type MemoryEmbeddingProviderRequirement = {
  mode: "fts-only" | "optional" | "required";
  provider: string;
  configuredProvider?: string;
};
export type MemoryEmbeddingBootstrapDebug = NonNullable<
  MemorySearchRuntimeDebug["embeddingBootstrap"]
>;

export abstract class MemoryEmbeddingRefusalOps extends MemoryManagerEmbeddingOps {
  protected abstract readonly providerRequirement: MemoryEmbeddingProviderRequirement;
  protected activeBackgroundCleanup = new Set<Promise<void>>();
  private statusEmbeddingRefusal?: string;
  private checkedEndpoint?: MemoryEmbeddingEndpoint;
  protected abstract markEmbeddingBootstrapFailure(err: unknown): MemoryEmbeddingBootstrapDebug;
  protected abstract refreshEmbeddingBootstrapFailure(
    failure: MemoryEmbeddingBootstrapDebug,
  ): MemoryEmbeddingBootstrapDebug;
  protected abstract ensureProviderInitialized(options?: { signal?: AbortSignal }): Promise<void>;
  protected abstract retireProvider(provider: MemoryEmbeddingProvider | null): Promise<void>;

  protected refusalCheckedProviderFactory(
    recheck?: boolean,
    signal?: AbortSignal,
  ): MemoryManagerProviderFactory {
    return async (adapter, create) => {
      const result = await this.createProvider(adapter, create);
      try {
        signal?.throwIfAborted();
        const refusal = await this.recordedEmbeddingRefusal(result.runtime, recheck, signal);
        if (refusal) {
          throw new Error(formatMemoryEmbeddingRefusal(refusal));
        }
        return result;
      } catch (err) {
        await this.retireProvider(result.provider);
        throw err;
      }
    };
  }

  private implicitEmbeddingEndpoint(cacheKeyData: unknown): MemoryEmbeddingEndpoint | undefined {
    return this.providerRequirement.mode === "optional" &&
      (!this.settings.fallback || this.settings.fallback === "none") &&
      resolveEmbeddingProviderAdapterTransport(this.settings.provider, this.cfg) === "remote"
      ? readMemoryEmbeddingEndpoint(cacheKeyData)
      : undefined;
  }

  private writeEmbeddingRefusal(
    refusal: MemoryEmbeddingRefusal | null,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const published = this.publishedDatabase;
    return published.settlePublication(() =>
      published.executePublication(
        { type: "index.writeEmbeddingRefusal", input: refusal },
        () => {
          if (!published.isOpen) {
            throw new Error("Memory database owner closed before writing the embedding refusal");
          }
        },
        { signal },
      ),
    );
  }

  protected markImplicitEmbeddingEndpointFailure(err: unknown): void {
    const failure = classifyEmbeddingEndpointFailure(err);
    const endpoint = failure && this.implicitEmbeddingEndpoint(this.providerRuntime?.cacheKeyData);
    if (!failure || !endpoint || !this.provider) {
      return;
    }
    void this.retireCurrentProvider();
    const debug = this.markEmbeddingBootstrapFailure(err);
    if (failure.kind === "transient") {
      return;
    }
    const refusal = { ...endpoint, status: failure.status, recordedAt: new Date().toISOString() };
    this.providerUnavailableReason = formatMemoryEmbeddingRefusal(refusal);
    this.refreshEmbeddingBootstrapFailure(debug);
    log.warn(`memory embeddings: ${this.providerUnavailableReason}`);
    if (this.publishedDatabase.readOnly) {
      return;
    }
    const write = this.writeEmbeddingRefusal(refusal)
      .catch((writeErr: unknown) => {
        log.warn(
          `memory embeddings: could not record the refusal: ${formatErrorMessage(writeErr)}`,
        );
      })
      .then(() => {
        this.activeBackgroundCleanup.delete(write);
      });
    this.activeBackgroundCleanup.add(write);
  }

  private async recordedEmbeddingRefusal(
    runtime: MemoryEmbeddingProviderRuntime | undefined,
    recheck = false,
    signal?: AbortSignal,
  ): Promise<MemoryEmbeddingRefusal | undefined> {
    this.checkedEndpoint = this.implicitEmbeddingEndpoint(runtime?.cacheKeyData);
    const endpoint = recheck ? undefined : this.checkedEndpoint;
    if (!endpoint) {
      return undefined;
    }
    const published = this.publishedDatabase;
    signal?.throwIfAborted();
    await published.refreshFacts();
    signal?.throwIfAborted();
    const refusal = published.facts.embeddingRefusal;
    if (refusal && isSameMemoryEmbeddingEndpoint(refusal, endpoint)) {
      return refusal;
    }
    if (refusal && !published.readOnly) {
      await this.writeEmbeddingRefusal(null, signal);
    }
    return undefined;
  }

  protected async forgetEmbeddingRefusal(signal?: AbortSignal): Promise<void> {
    const published = this.publishedDatabase;
    const refusal = published.facts.embeddingRefusal;
    const probed = this.implicitEmbeddingEndpoint(this.providerRuntime?.cacheKeyData);
    if (
      refusal &&
      probed &&
      isSameMemoryEmbeddingEndpoint(refusal, probed) &&
      !published.readOnly
    ) {
      await this.writeEmbeddingRefusal(null, signal);
    }
  }

  protected async ensureProviderInitializedOrRefused(signal?: AbortSignal): Promise<void> {
    try {
      await this.ensureProviderInitialized({ signal });
    } catch (err) {
      signal?.throwIfAborted();
      if (this.providerRequirement.mode !== "optional") {
        throw err;
      }
      this.markEmbeddingBootstrapFailure(err);
    }
  }

  protected async withStatusRefusalIdentity<T extends { embeddingRefusal?: unknown }>(
    snapshot: T,
  ): Promise<T> {
    if (snapshot.embeddingRefusal && this.publishedDatabase.readOnly) {
      await this.ensureProviderInitializedOrRefused();
    }
    return snapshot;
  }

  protected projectStatusEmbeddingRefusal(
    refusal: MemoryEmbeddingRefusal | null | undefined,
  ): string | undefined {
    const endpoint =
      this.implicitEmbeddingEndpoint(this.providerRuntime?.cacheKeyData) ?? this.checkedEndpoint;
    this.statusEmbeddingRefusal =
      refusal && endpoint && isSameMemoryEmbeddingEndpoint(refusal, endpoint)
        ? formatMemoryEmbeddingRefusal(refusal)
        : undefined;
    return this.statusEmbeddingRefusal;
  }

  protected readOnlyRecordedRefusal(): string | undefined {
    return this.publishedDatabase.readOnly ? this.statusEmbeddingRefusal : undefined;
  }
}
