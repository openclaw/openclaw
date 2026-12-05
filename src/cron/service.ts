/** Stateful CronService facade around the locked service operation helpers. */
import type { CronEventRunOptions } from "./event-source.js";
import { buildCronScriptSwitchPayload } from "./script-payload.js";
import type {
  CronServiceContract,
  CronServiceRunOptions,
  CronServiceRunResult,
} from "./service-contract.js";
import { cloneCronJobForMutation } from "./service/jobs-mutation.js";
import { applyJobPatch } from "./service/jobs.js";
import type { CronListPageOptions } from "./service/list-page-types.js";
import * as eventOps from "./service/ops-event.js";
import * as lifecycleOps from "./service/ops-lifecycle.js";
import * as mutationOps from "./service/ops-mutations.js";
import * as readOps from "./service/ops-read.js";
import * as runOps from "./service/ops-run.js";
import * as streamOps from "./service/ops-stream.js";
import type { OnExitRunOptions } from "./service/run-options.js";
import {
  type CronAddOptions,
  type CronRemoveOptions,
  type CronServiceDeps,
  type CronRunMode,
  type CronUpdatePrecondition,
  type CronUpdateOptions,
  assertCronHostExecutionAllowed,
  createCronServiceState,
  prepareCronServiceStore,
} from "./service/state.js";
import type { CronJob, CronJobCreate, CronJobPatch, CronStoredJob } from "./types.js";
import type { DeferredHookWake } from "./wake-contract.js";

export type { CronEvent } from "./types.js";

/** Public cron service facade that owns mutable scheduler state and delegates to locked ops. */
export class CronService implements CronServiceContract {
  stopAndDrain?: () => Promise<void>;
  private readonly state;
  private startInProgress = 0;
  private startState: { generation: number; promise: Promise<void> } | null = null;

  constructor(deps: CronServiceDeps) {
    this.state = createCronServiceState(deps);
  }

  async start() {
    if (this.state.schedulerStarted && !this.state.stopped) {
      return;
    }
    const generation = this.state.lifecycleGeneration;
    const pending = this.startState;
    if (pending) {
      try {
        await pending.promise;
      } catch (err) {
        if (pending.generation === generation) {
          throw err;
        }
      }
      if (pending.generation === generation) {
        return;
      }
      await this.start();
      return;
    }
    const promise = this.startOnce(generation);
    this.startState = { generation, promise };
    try {
      await promise;
    } finally {
      if (this.startState?.promise === promise) {
        this.startState = null;
      }
    }
  }

  private async startOnce(generation: number) {
    this.startInProgress += 1;
    try {
      const start = () => lifecycleOps.start(this.state);
      await (this.state.deps.runSchedulerOwned
        ? this.state.deps.runSchedulerOwned(start)
        : start());
      if (generation !== this.state.lifecycleGeneration) {
        lifecycleOps.stop(this.state);
        return;
      }
      this.state.schedulerStarted = !this.state.stopped;
    } finally {
      this.startInProgress -= 1;
    }
  }

  stop() {
    lifecycleOps.stop(this.state);
  }

  /** A reload handover stops scheduling; runs already executing finish and publish their results. */
  handOver() {
    lifecycleOps.handOver(this.state);
  }

  /** Joins stopped timer generations from outside their callbacks. */
  async waitForIdle(): Promise<void> {
    await this.state.schedulerDrain;
  }

  pauseScheduling() {
    lifecycleOps.pauseScheduling(this.state);
  }

  resumeScheduling() {
    lifecycleOps.resumeScheduling(this.state);
  }

  getSuspensionBlockerCount() {
    return this.startInProgress;
  }

  async readEventSources(source: string) {
    return await eventOps.readEventSources(this.state, source);
  }

  async runEvent(id: string, opts: CronEventRunOptions) {
    return await eventOps.runEvent(this.state, id, opts);
  }

  async status() {
    return await readOps.status(this.state);
  }

  async list(opts?: { includeDisabled?: boolean }) {
    return await readOps.list(this.state, opts);
  }

  async listPage(opts?: CronListPageOptions, matchesJob?: (job: CronJob) => boolean) {
    return await readOps.listPage(this.state, opts, matchesJob);
  }

  async add(input: CronJobCreate, opts?: CronAddOptions) {
    return await mutationOps.add(this.state, input, opts);
  }

  async removeStaleJobFamily(
    family: { declarationKey: string; name: string; ownerPluginTag: string },
    opts?: { commitGuard?: () => void },
  ) {
    return await mutationOps.removeStaleJobFamily(this.state, family, opts);
  }

  async update(id: string, patch: CronJobPatch, opts?: CronUpdateOptions) {
    return await mutationOps.update(this.state, id, patch, opts);
  }

  async updateWithPrecondition(
    id: string,
    patch: CronJobPatch,
    precondition: CronUpdatePrecondition,
    opts?: CronUpdateOptions,
  ) {
    return await mutationOps.updateWithPrecondition(this.state, id, patch, precondition, opts);
  }

  async remove(id: string, opts?: CronRemoveOptions) {
    return await mutationOps.remove(this.state, id, opts);
  }

  async removeAgentJobsTransactional<T>(agentId: string, commit: () => Promise<T>): Promise<T> {
    return await mutationOps.removeAgentJobsTransactional(this.state, agentId, commit);
  }

  async quiesceJobs(
    jobs: readonly { id: string; revision: string }[],
    commitGuard: (cancel: () => void) => void | Promise<void>,
  ) {
    await mutationOps.quiesceJobs(this.state, jobs, commitGuard);
  }

  async run(
    id: string,
    mode?: CronRunMode,
    opts?: CronServiceRunOptions,
  ): Promise<CronServiceRunResult> {
    return await runOps.run(this.state, id, mode, opts);
  }

  async runOnExit(id: string, opts: OnExitRunOptions): Promise<CronServiceRunResult> {
    return await runOps.runOnExit(this.state, id, opts);
  }

  async enqueueRun(
    id: string,
    mode?: CronRunMode,
    opts?: { commitGuard?: () => void },
  ): Promise<CronServiceRunResult> {
    const result = await runOps.enqueueRun(this.state, id, mode, opts);
    if (result.ok && "runnable" in result) {
      // ops.enqueueRun resolves runnable dispositions before crossing the
      // public facade; leaking one would expose an internal scheduler detail.
      throw new Error("cron enqueueRun returned unresolved runnable disposition");
    }
    return result;
  }

  async waitForManualRun(runId: string, timeoutMs: number, signal?: AbortSignal) {
    return await runOps.waitForManualRun(this.state, runId, timeoutMs, signal);
  }

  getJob(id: string): CronStoredJob | undefined {
    return this.state.store?.jobs.find((job) => job.id === id);
  }

  /** Whether this Gateway would save and run `script` as the job's payload. */
  acceptsScriptPayload(job: CronStoredJob, script: string): boolean {
    // The same patch and checks cron.update applies, on a copy.
    const candidate = cloneCronJobForMutation(job);
    try {
      applyJobPatch(
        candidate,
        { payload: buildCronScriptSwitchPayload(job.payload, script) },
        { cronConfig: this.state.deps.cronConfig, defaultAgentId: this.getDefaultAgentId() },
      );
      assertCronHostExecutionAllowed(this.state, candidate);
      return true;
    } catch {
      return false;
    }
  }

  /** Prepare the selected partition without loading jobs for diagnostics. */
  async prepareStoreKey() {
    await prepareCronServiceStore(this.state);
    return this.getStoreKey();
  }

  /** Selected opaque partition after a service read prepares the store. */
  getStoreKey() {
    return this.state.deps.storeKey;
  }

  /** In-memory job snapshot; undefined until the store is loaded. */
  getLoadedJobs(): readonly CronStoredJob[] | undefined {
    return this.state.store?.jobs;
  }

  async readJob(id: string): Promise<CronStoredJob | undefined> {
    return await readOps.readJob(this.state, id);
  }

  async readScratch(id: string, options?: { assertCurrent?: () => void; signal?: AbortSignal }) {
    return await readOps.readScratch(this.state, id, options);
  }

  async writeScratch(
    id: string,
    params: {
      content: string | null;
      expectedRevision?: number;
      sourceSha256?: string;
      commitGuard?: () => void;
    },
  ) {
    return await readOps.writeScratch(this.state, id, params);
  }

  async recordExternalFailure(
    id: string,
    error: string,
    statePatch: Partial<CronJob["state"]>,
    source?: { scheduleKey: string; identity: string },
  ): Promise<void> {
    await streamOps.recordExternalFailure(this.state, id, error, statePatch, source);
  }

  async updateExternalState(
    id: string,
    streamScheduleKey: string,
    streamSourceIdentity: string,
    statePatch: Partial<CronJob["state"]>,
  ): Promise<boolean> {
    return await streamOps.updateExternalState(
      this.state,
      id,
      streamScheduleKey,
      streamSourceIdentity,
      statePatch,
    );
  }

  async retireExternalStreamSource(
    id: string,
    streamScheduleKey: string,
    streamSourceIdentity: string,
  ): Promise<string | undefined> {
    return await streamOps.retireExternalStreamSource(
      this.state,
      id,
      streamScheduleKey,
      streamSourceIdentity,
    );
  }

  async updateExternalCounters(
    id: string,
    counters: Pick<CronJob["state"], "streamDroppedBatches" | "streamCoalescedBatches">,
  ): Promise<void> {
    await streamOps.updateExternalCounters(this.state, id, counters);
  }

  getDefaultAgentId(): string | undefined {
    return this.state.deps.resolveDefaultAgentId
      ? this.state.deps.resolveDefaultAgentId()
      : this.state.deps.defaultAgentId;
  }

  wake(opts: Parameters<CronServiceContract["wake"]>[0]) {
    return runOps.wakeNow(this.state, opts);
  }

  async deferHookWake(opts: Parameters<DeferredHookWake>[0]): ReturnType<DeferredHookWake> {
    const generation = this.state.lifecycleGeneration;
    const commitGuard = () => {
      opts.commitGuard();
      if (this.state.stopped || this.state.lifecycleGeneration !== generation) {
        throw new Error("Scheduled Hook wake owner changed; retry the request");
      }
    };
    commitGuard();
    await this.list({ includeDisabled: true });
    commitGuard();
    let eventOutcome: "queued" | "coalesced" | undefined;
    const result = await runOps.wakeNow(this.state, {
      ...opts,
      commitGuard,
      mode: "next-heartbeat",
      coalescing: {
        onOutcome: (outcome) => {
          eventOutcome = outcome;
        },
      },
    });
    if (!result.ok) {
      return result;
    }
    if (!eventOutcome) {
      throw new Error("Deferred Hook wake omitted its event admission outcome");
    }
    return { ok: true, eventOutcome };
  }
}
