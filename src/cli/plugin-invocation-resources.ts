import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { AsyncWorkScope, isAsyncWorkScopeActiveHere } from "../shared/async-work-scope.js";

type ReleasableResource = { release: () => Promise<void> };
type RegistryAcquisition = ReleasableResource & { registry: PluginRegistry };

export class CliPluginInvocationResources {
  private readonly work = new AsyncWorkScope();
  private readonly cleanupWork = new AsyncWorkScope();
  private readonly resources = new Set<ReleasableResource>();
  private readonly registrations = new Set<Promise<void>>();
  private readonly registrationErrors: unknown[] = [];
  private phase: "open" | "cleanup" | "disposing" | "closed" = "open";
  private released?: Promise<void>;

  run<T>(run: () => T | Promise<T>): Promise<T> {
    if (this.phase !== "open") {
      return Promise.reject(new Error("Plugin CLI invocation is closed"));
    }
    return this.work.track(run);
  }

  adopt(resource: ReleasableResource): void {
    if (this.phase !== "open") {
      throw new Error("Plugin CLI invocation is closed");
    }
    this.resources.add(resource);
  }

  acquire(load: () => Promise<RegistryAcquisition>): Promise<PluginRegistry> {
    if (
      this.phase !== "open" &&
      !(this.phase === "cleanup" && isAsyncWorkScopeActiveHere(this.work))
    ) {
      return Promise.reject(new Error("Plugin CLI invocation is closed"));
    }
    const work = this.phase === "cleanup" ? this.cleanupWork : this.work;
    return work.track(async () => {
      const acquisition = await load();
      this.resources.add(acquisition);
      return acquisition.registry;
    });
  }

  register(run: () => void | Promise<void>): void {
    const pending = this.run(run);
    this.registrations.add(pending);
    void pending.then(
      () => this.registrations.delete(pending),
      (error: unknown) => {
        this.registrationErrors.push(error);
        this.registrations.delete(pending);
      },
    );
  }

  async waitForRegistrations(): Promise<void> {
    while (this.registrations.size > 0) {
      await Promise.allSettled(this.registrations);
    }
    if (this.registrationErrors.length > 0) {
      throw new AggregateError(this.registrationErrors, "CLI command registration failed");
    }
  }

  runCleanup = <T>(run: () => T | Promise<T>): Promise<T> =>
    this.work.track(() => this.cleanupWork.track(run));

  beginClose(reason?: unknown): void {
    if (this.phase === "open") {
      this.phase = "cleanup";
    }
    this.work.beginClose(reason);
  }

  async settleWork(): Promise<void> {
    this.beginClose();
    await AsyncWorkScope.runWhenAllIdle(
      () => [this.work, this.cleanupWork],
      () => {},
    );
  }

  release(): Promise<void> {
    if (!this.released) {
      if (this.phase === "open") {
        this.phase = "cleanup";
      }
      this.released = Promise.resolve().then(() => this.releaseResources());
    }
    return this.released;
  }

  private async releaseResources(): Promise<void> {
    this.beginClose();
    const results = await AsyncWorkScope.runWhenAllIdle(
      () => [this.work, this.cleanupWork],
      () =>
        this.runCleanup(() => {
          this.phase = "disposing";
          return Promise.allSettled(
            [...this.resources].map((acquisition) =>
              this.cleanupWork.track(() => acquisition.release()),
            ),
          );
        }),
    );
    await this.cleanupWork.runWhenIdle(() => {});
    await this.cleanupWork.drain();
    await this.work.drain();
    this.phase = "closed";
    this.resources.clear();
    throwSettledAggregate(results, "Plugin CLI registration resources could not all be disposed");
  }
}
