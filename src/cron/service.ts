import type { CronEventRunOptions } from "./event-source.js";
import type {
  CronServiceContract,
  CronServiceRunOptions,
  CronServiceRunResult,
} from "./service-contract.js";
import { acceptsCronScriptPayload } from "./service/jobs.js";
import type { CronListPageOptions } from "./service/list-page-types.js";
import {
  countOpenClawIdJobs,
  matchesOpenClawIdJob,
  type OpenClawIdScheduleLineage,
} from "./service/openclaw-id-impact.js";
import * as eventOps from "./service/ops-event.js";
import * as lifecycleOps from "./service/ops-lifecycle.js";
import * as mutationOps from "./service/ops-mutations.js";
import * as readOps from "./service/ops-read.js";
import * as runOps from "./service/ops-run.js";
import * as streamOps from "./service/ops-stream.js";
import { reauthorizeOpenClawIdJobs } from "./service/reauthorize-openclaw-id.js";
import type { OnExitRunOptions } from "./service/run-options.js";
import {
  type CronAddOptions,
  type CronRemoveOptions,
  type CronServiceDeps,
  type CronRunMode,
  type CronUpdatePrecondition,
  type CronUpdateOptions,
  createCronServiceState,
  prepareCronServiceStore,
} from "./service/state.js";
import { captureCronServiceMutationSource, hasCurrentCronStore } from "./service/store.js";
import type { CronReauthorization } from "./store/job-mutations.types.js";
import type { CronJob, CronJobCreate, CronJobPatch, CronStoredJob } from "./types.js";
import type { DeferredHookWake } from "./wake-contract.js";

export type { CronEvent } from "./types.js";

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

  handOver() {
    lifecycleOps.handOver(this.state);
  }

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

  async reauthorizeOpenClawIdJobs(jobs: CronReauthorization[], assertCurrent: () => void) {
    return reauthorizeOpenClawIdJobs(this.state, jobs, assertCurrent);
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

  acceptsScriptPayload(job: CronStoredJob, script: string): boolean {
    return acceptsCronScriptPayload(job, script, {
      cronConfig: this.state.deps.cronConfig,
      defaultAgentId: this.getDefaultAgentId(),
      hostExecutionDisabled: this.state.deps.hostExecutionDisabled,
    });
  }

  async prepareStoreKey() {
    await prepareCronServiceStore(this.state);
    return this.getStoreKey();
  }

  getStoreKey() {
    return this.state.deps.storeKey;
  }

  async removeOwnedJobs(
    profileIds: ReadonlySet<string>,
    coreState: Parameters<typeof mutationOps.removeOwnedJobs>[2],
    options: Parameters<typeof mutationOps.removeOwnedJobs>[3] & {
      /** Resolves to how many watched processes did not confirm they stopped. */
      onStopping?: (unconfirmed: Promise<number>) => void;
    },
  ): Promise<void> {
    await mutationOps.removeOwnedJobs(this.state, profileIds, coreState, options);
  }

  async suspendOpenClawIdJobs(lineage: OpenClawIdScheduleLineage, assertCurrent: () => void) {
    return await mutationOps.suspendOpenClawIdJobs(this.state, lineage, assertCurrent);
  }

  async stopOpenClawIdRuns(lineage: OpenClawIdScheduleLineage) {
    const { stopWorkStartedBy } = await import("../gateway/chat-abort-stop-work.js");
    const { store, stopped } = this.state;
    if (!store || stopped || !hasCurrentCronStore(this.state)) {
      return undefined;
    }
    const source = captureCronServiceMutationSource(this.state);
    source.assertCurrent();
    return stopWorkStartedBy({
      stateIdentityKey: source.context.admission.identity.key,
      storeKey: source.storeKey,
      scheduledJobs: store.jobs.filter((job) => matchesOpenClawIdJob(job, lineage) === true),
      reason: "OpenClaw ID access removed.",
    });
  }

  openClawIdResetImpact(lineage: OpenClawIdScheduleLineage) {
    const { store, stopped } = this.state;
    return store && !stopped && hasCurrentCronStore(this.state)
      ? countOpenClawIdJobs(store.jobs, lineage)
      : null;
  }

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

  /** Records an automation review; an offer survives only while the job keeps that definition. */
  async recordReview(id: string, review: NonNullable<CronJob["state"]["review"]>): Promise<void> {
    await streamOps.recordReview(this.state, id, review);
  }

  async updateExternalCounters(
    id: string,
    counters: Pick<CronJob["state"], "streamDroppedBatches" | "streamCoalescedBatches">,
  ): Promise<void> {
    await streamOps.updateExternalCounters(this.state, id, counters);
  }

  resolveLastDeliveryChannel(job: CronStoredJob, patch: CronJobPatch) {
    return mutationOps.resolveLastCronChannel(this.state, job, patch);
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
