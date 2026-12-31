import { createDeferredCore } from "../shared/deferred.js";
import {
  getPreparedModelRuntimeStartupStatus,
  setPreparedModelRuntimeStartupStatus,
} from "./prepared-model-runtime.startup-status.js";
import type {
  PreparedModelRuntimeOwner,
  PreparedModelRuntimeReplacement,
} from "./prepared-model-runtime.types.js";

export class PreparedModelRuntimeStartup {
  readonly #foreground = createDeferredCore();
  #stage = "previous generation completion";
  readonly #published = new WeakMap<PreparedModelRuntimeOwner, number>();
  readonly release = this.#foreground.promise;

  constructor(
    private readonly host: {
      replacement: PreparedModelRuntimeReplacement;
      background: boolean;
      owners: () => Iterable<PreparedModelRuntimeOwner>;
      isCurrent: () => boolean;
      timeoutMs: number;
      publish: (owners: PreparedModelRuntimeOwner[]) => void;
      refreshCatalogs: (owners: PreparedModelRuntimeOwner[]) => void;
      onDegraded: (publish: () => void) => void;
      warn: (message: string) => void;
    },
  ) {}

  readonly progress = {
    onStage: (stage: string) => {
      this.#stage = stage;
      this.update();
    },
    onPublished: (owner: PreparedModelRuntimeOwner) => {
      this.#published.set(owner, owner.generation);
      this.update("publish");
    },
    retainReadyOnFailure: () => !this.host.background || this.host.replacement.degraded === true,
  };

  update(
    event: "stage" | "publish" | "profile-failed" | "rejected" = "stage",
    uncommittedProfiles?: ReadonlySet<PreparedModelRuntimeOwner>,
  ): boolean {
    const current = this.host.isCurrent();
    const settling = event === "rejected" && this.host.background;
    if (!current && !settling) {
      return false;
    }
    const ready = PreparedModelRuntimeStartup.record(
      this.host.owners(),
      { stage: this.#stage, degraded: this.host.replacement.degraded === true },
      settling,
    );
    if (current && event !== "stage" && this.host.replacement.degraded) {
      // Grace can start empty. A terminal failure must reject the pending metadata
      // read with its original error when there is no healthy owner to publish.
      if (!ready.length && (event === "profile-failed" || settling)) {
        return false;
      }
      this.host.publish(ready);
      if (event === "rejected") {
        const retained = ready.filter(
          (owner) =>
            this.#published.get(owner) === owner.generation || uncommittedProfiles?.has(owner),
        );
        if (retained.length) {
          this.host.refreshCatalogs(retained);
        }
      }
      return true;
    }
    return false;
  }

  static updateRemaining(owners: Iterable<PreparedModelRuntimeOwner>, settling: boolean) {
    const status = getPreparedModelRuntimeStartupStatus();
    if (status && (status.degraded || status.pendingAgents.length > 0)) {
      return PreparedModelRuntimeStartup.record(owners, status, settling);
    }
    return undefined;
  }

  private static record(
    owners: Iterable<PreparedModelRuntimeOwner>,
    status: { stage?: string; degraded: boolean },
    settling: boolean,
  ) {
    const pendingAgents: string[] = [];
    const ready: PreparedModelRuntimeOwner[] = [];
    for (const owner of owners) {
      if (owner.provenance !== "configured") {
        continue;
      }
      if (owner.needsRefresh || !owner.snapshot || owner.pending) {
        pendingAgents.push(owner.input.agentId ?? owner.input.agentDir);
      } else {
        ready.push(owner);
      }
    }
    setPreparedModelRuntimeStartupStatus(
      settling && pendingAgents.length === 0
        ? { degraded: false, pendingAgents }
        : { ...status, pendingAgents },
    );
    return ready;
  }

  complete(): void {
    setPreparedModelRuntimeStartupStatus({ degraded: false, pendingAgents: [] });
  }

  wait(publication: Promise<void>): Promise<void> {
    const timer = setTimeout(() => {
      if (this.host.isCurrent()) {
        this.host.replacement.degraded = true;
        this.host.replacement.restoreReadyProfiles = () => this.update("profile-failed");
        this.host.onDegraded(() => this.update("publish"));
        this.update("publish");
        const pending = [...this.host.owners()].filter(
          (owner) => owner.needsRefresh || !owner.snapshot,
        );
        this.host.warn(
          `prepared model runtime startup degraded after ${this.host.timeoutMs}ms (${this.#stage}); ` +
            `still acquiring agents: ${pending.map((owner) => owner.input.agentId ?? owner.input.agentDir).join(", ")}; acquisition continues in the background`,
        );
        this.host.replacement.resolve();
      }
      this.#foreground.resolve();
    }, this.host.timeoutMs);
    timer.unref();
    void publication.catch((error: unknown) => {
      if (this.host.replacement.degraded) {
        this.host.warn(`background model runtime publication failed: ${String(error)}`);
      }
    });
    const completion = this.host.background
      ? publication
      : Promise.race([publication, this.release]);
    return completion.finally(() => clearTimeout(timer));
  }
}
