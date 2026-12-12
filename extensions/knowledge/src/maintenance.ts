import type { PluginServiceSchedulerV1 } from "openclaw/plugin-sdk/plugin-entry";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import { nextRun, parseCron, type Cron } from "./cron.js";
import {
  MaintenanceRun,
  type MaintenanceStatus,
  type MaintenanceVault,
} from "./maintenance-contract.js";
import type { RelinkOutput } from "./relink-contract.js";
import type { Stores } from "./stores.js";

type Logger = { info(message: string): void; warn(message: string): void };
type State = { nextRunAt?: number; lastRun?: MaintenanceRun };
/** Jobs in one pass, in order. Each is zero-LLM and bounded per call. */
const JOBS = ["relink"];
const RELINK_PAGE = 500;
/** A missed run is caught up shortly after start, once the Gateway settles. */
const CATCH_UP_DELAY_MS = 60_000;

/**
 * Plugin-owned scheduled maintenance (SPEC §11). Uses the host service
 * scheduler; there is no job store or queue. One pass visits every
 * operator-defined store and partition; one failing store never stops the
 * others. The last pass and the next slot persist in the store registry so a
 * pass missed while the Gateway was down runs after restart.
 */
export class Maintenance {
  private cron?: Cron;
  private configError?: string;
  private state: State = {};
  private scheduler?: PluginServiceSchedulerV1;
  private running?: Promise<void>;
  private starting?: Promise<void>;
  constructor(
    private readonly stores: Stores,
    private readonly log: Logger,
  ) {
    const { schedule, timezone } = stores.policy.maintenance;
    try {
      this.cron = parseCron(schedule, timezone);
    } catch (e) {
      // SAFETY: parseCron throws only Error objects.
      this.configError = (e as Error).message;
    }
  }
  private get active() {
    return (
      this.stores.policy.maintenance.enabled &&
      this.stores.policy.writesEnabled &&
      Boolean(this.cron)
    );
  }

  /** Arm the schedule for this service lifetime. */
  start(scheduler: PluginServiceSchedulerV1): Promise<void> {
    this.scheduler = scheduler;
    const previous = this.starting;
    this.starting = this.initialize(scheduler, this.stores.incarnation, previous);
    return this.starting;
  }

  private async initialize(
    scheduler: PluginServiceSchedulerV1,
    epoch: number,
    previous?: Promise<void>,
  ) {
    // A restart joins the preceding initialization, even when it failed.
    await previous?.catch(() => {});
    if (this.scheduler !== scheduler || this.stores.incarnation !== epoch) {
      return;
    }
    const state = await this.load();
    if (this.scheduler !== scheduler || this.stores.incarnation !== epoch) {
      return;
    }
    this.state = state;
    if (this.configError) {
      this.log.warn(`Knowledge maintenance is not scheduled: ${this.configError}`);
    }
    if (!this.active) {
      return;
    }
    const now = scheduler.now(),
      due = this.state.nextRunAt;
    // A slot that passed without a recorded run was missed while stopped.
    if (
      due !== undefined &&
      due <= now &&
      (this.state.lastRun ? Date.parse(this.state.lastRun.slot) < due : true)
    ) {
      scheduler.schedule({
        id: "knowledge-maintenance",
        delayMs: CATCH_UP_DELAY_MS,
        run: () => this.pass("catch-up", due),
      });
      this.log.info(
        `Knowledge maintenance missed ${new Date(due).toISOString()}; catching up in ${CATCH_UP_DELAY_MS / 1000}s.`,
      );
      return;
    }
    await this.arm(now, scheduler, epoch);
  }

  /** End this lifetime and join initialization, passes and schedule persistence. */
  async stop() {
    this.scheduler = undefined;
    await Promise.allSettled([this.starting, this.running]);
  }

  private async arm(after: number, scheduler: PluginServiceSchedulerV1 | undefined, epoch: number) {
    if (
      !scheduler ||
      this.scheduler !== scheduler ||
      this.stores.incarnation !== epoch ||
      !this.cron ||
      !this.active
    ) {
      return;
    }
    const slot = nextRun(this.cron, after);
    this.state.nextRunAt = slot;
    await this.save();
    if (this.scheduler !== scheduler || this.stores.incarnation !== epoch) {
      return;
    }
    scheduler.schedule({
      id: "knowledge-maintenance",
      atMs: slot,
      run: () => this.pass("scheduled", slot),
    });
  }

  /** One pass for one slot, then arm the next slot. Never overlaps itself. */
  pass(trigger: MaintenanceRun["trigger"], slot: number): Promise<void> {
    if (!this.running) {
      const scheduler = this.scheduler,
        epoch = this.stores.incarnation;
      this.running = this.execute(trigger, slot)
        .catch((e: unknown) =>
          // SAFETY: execute() rejects only with Error objects from the store runtime and storage client.
          this.log.warn(`Knowledge maintenance pass failed: ${(e as Error).message}`),
        )
        .then(() => this.arm(Math.max(slot, scheduler?.now() ?? Date.now()), scheduler, epoch))
        .finally(() => {
          this.running = undefined;
        });
    }
    return this.running;
  }

  private async execute(trigger: MaintenanceRun["trigger"], slot: number) {
    const startedAt = new Date().toISOString(),
      vaults: MaintenanceVault[] = [],
      epoch = this.stores.incarnation;
    for (const target of await this.stores.maintenanceTargets()) {
      const result: MaintenanceVault = {
        binding: target.binding,
        label: truncateUtf16Safe(target.label, 160),
        outcome: "ok",
        partitions: 0,
        scanned: 0,
        linked: 0,
        ambiguous: 0,
        noSubject: 0,
        failed: 0,
      };
      vaults.push(result);
      if (target.state !== "ready" || !target.vaultId) {
        result.outcome = "skipped";
        result.message =
          target.state === "unprovisioned" ? "Not created yet." : `Store is ${target.state}.`;
        continue;
      }
      try {
        const store = this.stores.openMaintenance(target.vaultId, { visibility: "private" }, epoch);
        const partitions = await store.runtime.enqueue(
          store.access.assertCurrent,
          () => store.runtime.client.call("partitions", store.access),
          { background: true },
        );
        for (const scope of partitions) {
          result.partitions++;
          const { runtime, access } = this.stores.openMaintenance(target.vaultId, scope, epoch);
          let cursor: string | undefined,
            linked = 0;
          do {
            const out: RelinkOutput = await runtime.enqueue(access.assertCurrent, () =>
              runtime.client.call("maintenanceRelink", access, {
                limit: RELINK_PAGE,
                ...(cursor ? { cursor } : {}),
              }),
            );
            result.scanned += out.scanned;
            result.linked += out.linked;
            linked += out.linked;
            result.ambiguous += out.ambiguous;
            result.noSubject += out.noSubject;
            result.failed += out.failed;
            cursor = out.nextCursor ?? undefined;
          } while (cursor);
          // A pass that linked nothing changed nothing; do not make open views refresh.
          if (linked && scope.visibility === "private") {
            runtime.client.invalidate();
          }
        }
      } catch (e) {
        // Reload or reassignment ends the whole pass; anything else is this store's failure.
        // SAFETY: the store runtime and storage client reject only with Error objects.
        if ((e as Error).message.includes("reloaded")) {
          throw e;
        }
        result.outcome = "failed";
        // SAFETY: the store runtime and storage client reject only with Error objects.
        result.message = truncateUtf16Safe((e as Error).message, 1000);
      }
    }
    await this.stores.releaseIdle();
    const run: MaintenanceRun = {
      trigger,
      slot: new Date(slot).toISOString(),
      startedAt,
      finishedAt: new Date().toISOString(),
      linked: vaults.reduce((n, v) => n + v.linked, 0),
      vaults: vaults.slice(0, 500),
    };
    this.state.lastRun = run;
    await this.save();
    const failed = vaults.filter((v) => v.outcome === "failed");
    this.log[failed.length ? "warn" : "info"](
      `Knowledge maintenance (${trigger}): ${run.linked} claims linked across ${vaults.filter((v) => v.outcome === "ok").length} stores${failed.length ? `; ${failed.length} failed: ${failed.map((v) => `${v.label}: ${v.message}`).join("; ")}` : ""}.`,
    );
  }

  async status(): Promise<MaintenanceStatus> {
    await this.starting;
    const { enabled, schedule, timezone } = this.stores.policy.maintenance;
    return {
      enabled,
      writesEnabled: this.stores.policy.writesEnabled,
      schedule,
      timezone,
      ...(this.configError ? { configError: this.configError } : {}),
      running: Boolean(this.running),
      nextRunAt:
        this.active && this.state.nextRunAt !== undefined
          ? new Date(this.state.nextRunAt).toISOString()
          : null,
      lastRun: this.state.lastRun ?? null,
      jobs: JOBS,
    };
  }

  private async load(): Promise<State> {
    try {
      // SAFETY: each State field is validated below before use; null or a non-object throws into the catch.
      const raw = (await this.stores.registry.call("maintenance")) as State;
      return {
        ...(typeof raw.nextRunAt === "number" ? { nextRunAt: raw.nextRunAt } : {}),
        ...(raw.lastRun && Check(MaintenanceRun, raw.lastRun) ? { lastRun: raw.lastRun } : {}),
      };
    } catch {
      return {};
    }
  }
  /** Best effort: an unrecorded slot only costs a catch-up pass after restart. */
  private async save() {
    try {
      await this.stores.registry.call("maintenance", this.state);
    } catch (e) {
      // SAFETY: registry calls reject only with Error objects.
      this.log.warn(`Knowledge maintenance schedule was not recorded: ${(e as Error).message}`);
    }
  }
}
