import type {
  SessionCatalog,
  SessionCatalogHost,
} from "../../../packages/gateway-protocol/src/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { SessionCatalogListProviderParams } from "../../plugins/session-catalog.js";
import { retainGatewayRootWorkAdmissionContinuation } from "../../process/gateway-work-admission.js";
import { captureAsyncWorkTracker } from "../../shared/async-work-scope.js";
import { retainGatewayDeviceRevocation } from "../device-revocation.js";
import type { SessionCatalogInstances } from "./session-catalog-entry-snapshot.js";

export const SESSION_CATALOG_LIST_LIFETIME_MS = 60_000;
const catalogLog = createSubsystemLogger("gateway/session-catalog");

export type CatalogListProgressSubscriber = (
  catalog: SessionCatalog,
  instances: SessionCatalogInstances,
) => void;

type CatalogPublication = { catalog: SessionCatalog; instances: SessionCatalogInstances };
type CatalogSubscriber = {
  current?: {
    publish: CatalogListProgressSubscriber;
    isCurrent: () => boolean;
    prepare?: (catalog: SessionCatalog) => Promise<void> | undefined;
    signal?: AbortSignal;
    trackWork: ReturnType<typeof captureAsyncWorkTracker>;
  };
  queued: Map<string, CatalogPublication>;
  preparing: boolean;
  remove: () => void;
};

class CatalogListWork {
  private pending = 0;
  private nativePending = 0;
  private releaseRoot: (() => void) | undefined;
  private releaseCaller: (() => void) | undefined;

  begin(kind: "provider" | "completion" | "delivery" = "delivery"): void {
    if (kind === "provider") {
      this.releaseCaller ??= retainGatewayDeviceRevocation(
        getPluginRuntimeGatewayRequestScope()?.hasCurrentClientAuthority,
      );
      this.releaseRoot ??= retainGatewayRootWorkAdmissionContinuation() ?? undefined;
    }
    this.pending++;
    if (kind !== "delivery") {
      this.nativePending++;
    }
  }

  end(kind: "provider" | "completion" | "delivery" = "delivery"): void {
    this.pending--;
    if (kind !== "delivery") {
      this.nativePending--;
    }
    if (this.nativePending === 0) {
      this.releaseCaller?.();
      this.releaseCaller = undefined;
    }
    if (this.pending === 0) {
      this.releaseRoot?.();
      this.releaseRoot = undefined;
    }
  }
}

function trackCatalogCompletion(
  completion: Promise<void>,
  work: CatalogListWork,
  trackWork: ReturnType<typeof captureAsyncWorkTracker>,
  signal: AbortSignal,
  settled: () => void,
): void {
  work.begin("completion");
  let delivery: { signal: AbortSignal; settled: () => void } | undefined = { signal, settled };
  const close = () => {
    const current = delivery;
    delivery = undefined;
    current?.signal.removeEventListener("abort", close);
    current?.settled();
  };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) {
    close();
  }
  const finish = () => {
    work.end("completion");
    close();
  };
  void trackWork(() => completion.then(finish, finish));
}

function createProviderCallbacks(
  onHost: ((host: SessionCatalogHost) => void) | undefined,
  registerCompletion: ((completion: Promise<void>) => void) | undefined,
) {
  let publish = onHost;
  let register = registerCompletion;
  return {
    onHost: (host: SessionCatalogHost) => publish?.(host),
    waitUntil: (completion: Promise<void>) => {
      if (!register) {
        throw new Error("Session catalog completion registration is closed");
      }
      register(completion);
    },
    releasePublisher: () => {
      publish = undefined;
    },
    closeRegistration: () => {
      register = undefined;
    },
  };
}

export class SessionCatalogListLifetime {
  private readonly controller = new AbortController();
  private readonly subscribers = new Map<string, CatalogSubscriber>();
  private readonly publishers = new Set<() => void>();
  private removeAbortListener: (() => void) | undefined;
  private listing = true;
  private pending = 0;
  private readonly work = new CatalogListWork();
  private readonly deadline: ReturnType<typeof setTimeout>;
  private readonly sourceSignal: AbortSignal;

  constructor(signals: readonly AbortSignal[]) {
    this.deadline = setTimeout(
      () => this.retire(new Error("Session catalog list expired")),
      SESSION_CATALOG_LIST_LIFETIME_MS,
    );
    this.deadline.unref();
    const signal = (this.sourceSignal = AbortSignal.any([...signals]));
    const retire = () => this.retire(signal.reason);
    this.removeAbortListener = () => signal.removeEventListener("abort", retire);
    signal.addEventListener("abort", retire, { once: true });
    if (signal.aborted) {
      retire();
    }
  }

  private active(): boolean {
    if (this.sourceSignal.aborted) {
      this.retire(this.sourceSignal.reason);
      return false;
    }
    return !this.controller.signal.aborted;
  }

  readonly assertCurrent = (): void => {
    this.active();
    this.controller.signal.throwIfAborted();
  };

  subscribe(
    key: string,
    publish: CatalogListProgressSubscriber,
    isCurrent: () => boolean,
    signal?: AbortSignal,
    prepare?: (catalog: SessionCatalog) => Promise<void> | undefined,
  ): void {
    this.subscribers.get(key)?.remove();
    if (!this.active() || signal?.aborted || !isCurrent()) {
      return;
    }
    const subscriber: CatalogSubscriber = {
      current: { publish, isCurrent, prepare, signal, trackWork: captureAsyncWorkTracker() },
      queued: new Map(),
      preparing: false,
      remove: () => {
        subscriber.current?.signal?.removeEventListener("abort", subscriber.remove);
        subscriber.current = undefined;
        subscriber.queued.clear();
        this.subscribers.delete(key);
        this.releaseUnusedPublishers();
      },
    };
    this.subscribers.set(key, subscriber);
    signal?.addEventListener("abort", subscriber.remove, { once: true });
  }

  publish(catalog: SessionCatalog, instances: SessionCatalogInstances): void {
    if (!this.active()) {
      return;
    }
    for (const subscriber of this.subscribers.values()) {
      if (!this.currentSubscriber(subscriber)) {
        subscriber.remove();
        continue;
      }
      for (const host of catalog.hosts) {
        subscriber.queued.set(JSON.stringify([catalog.id, host.hostId]), {
          catalog: { ...catalog, hosts: [host] },
          instances,
        });
      }
      if (!subscriber.preparing) {
        this.deliverSubscriber(subscriber);
      }
    }
  }

  private currentSubscriber(subscriber: CatalogSubscriber): boolean {
    return this.active() && subscriber.current?.isCurrent() === true;
  }

  private deliverSubscriber(subscriber: CatalogSubscriber): void {
    while (!subscriber.preparing && this.currentSubscriber(subscriber)) {
      const current = subscriber.current;
      if (!current) {
        return;
      }
      const next = subscriber.queued.entries().next().value;
      if (!next) {
        return;
      }
      const [key, publication] = next;
      const preparation = current.prepare?.(publication.catalog);
      if (preparation) {
        subscriber.preparing = true;
        this.pending++;
        this.work.begin();
        void current.trackWork(() => this.deliverPreparedSubscriber(subscriber, preparation));
        return;
      }
      subscriber.queued.delete(key);
      current.publish(publication.catalog, publication.instances);
    }
  }

  private async deliverPreparedSubscriber(
    subscriber: CatalogSubscriber,
    preparation: Promise<void>,
  ): Promise<void> {
    try {
      await preparation;
      subscriber.preparing = false;
      this.deliverSubscriber(subscriber);
    } catch {
      subscriber.queued.clear();
      subscriber.preparing = false;
      if (this.currentSubscriber(subscriber)) {
        catalogLog.warn("Session catalog progress update failed; refresh the catalog to retry.");
      }
    } finally {
      this.pending--;
      this.work.end();
      this.finish();
    }
  }

  async runProvider<T>(
    onHost: ((host: SessionCatalogHost) => void) | undefined,
    run: (
      params: Required<Pick<SessionCatalogListProviderParams, "onHost" | "waitUntil" | "signal">>,
    ) => Promise<T>,
  ): Promise<T> {
    const trackWork = captureAsyncWorkTracker();
    const controller = new AbortController();
    const signal = AbortSignal.any([this.sourceSignal, this.controller.signal, controller.signal]);
    let listing = true;
    let pending = 0;
    const releasePublisher = () => {
      callbacks.releasePublisher();
      this.publishers.delete(releasePublisher);
    };
    this.work.begin("provider");
    this.publishers.add(releasePublisher);
    this.pending += 1;
    const settle = () => {
      pending -= 1;
      this.pending -= 1;
      if (!listing && pending === 0) {
        releasePublisher();
      }
      this.finish();
    };
    const callbacks = createProviderCallbacks(
      (host) => {
        if (this.active()) {
          onHost?.(host);
        }
      },
      (completion) => {
        pending += 1;
        this.pending += 1;
        trackCatalogCompletion(completion, this.work, trackWork, signal, settle);
      },
    );
    try {
      signal.throwIfAborted();
      return await trackWork(() =>
        run({ signal, onHost: callbacks.onHost, waitUntil: callbacks.waitUntil }),
      );
    } catch (error) {
      releasePublisher();
      controller.abort(error);
      throw error;
    } finally {
      listing = false;
      callbacks.closeRegistration();
      this.pending -= 1;
      this.work.end("provider");
      if (pending === 0) {
        releasePublisher();
      }
      this.finish();
    }
  }

  finishListing(): void {
    this.listing = false;
    this.removeAbortListener?.();
    this.removeAbortListener = undefined;
    this.releaseUnusedPublishers();
    this.finish();
  }

  private releaseUnusedPublishers(): void {
    if (!this.controller.signal.aborted && (this.listing || this.subscribers.size > 0)) {
      return;
    }
    for (const release of this.publishers) {
      release();
    }
  }

  private finish(): void {
    if (this.listing || this.pending > 0) {
      return;
    }
    this.retire();
  }

  retire(reason?: unknown): void {
    clearTimeout(this.deadline);
    this.controller.abort(reason);
    for (const subscriber of this.subscribers.values()) {
      subscriber.remove();
    }
    this.releaseUnusedPublishers();
    this.removeAbortListener?.();
    this.removeAbortListener = undefined;
  }
}
