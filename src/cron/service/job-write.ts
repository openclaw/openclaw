import { formatErrorMessage } from "../../infra/errors.js";
import { getPluginRegistryForContext } from "../../plugins/runtime/gateway-request-scope.js";
import {
  CronJobConfigRevisionConflictError,
  resolveCronJobConfigRevision,
} from "../config-revision.js";
import { createCronCreatorChannelGuard, planCronJobMutation } from "../store/job-mutations.js";
import type {
  CronJobMutation,
  CronJobMutationPlan,
  CronJobMutationSnapshot,
} from "../store/job-mutations.types.js";
import { CronJobsStoreChangedError } from "../store/save-error.js";
import type { CronCreatorChannelCheck } from "../tools-allow.js";
import type { CronStoredJob } from "../types.js";
import { locked } from "./locked.js";
import { captureCronSchedulerSnapshot } from "./scheduler-config.js";
import {
  assertCronHostExecutionAllowed,
  type CronAddOptions,
  type CronDeliveryReader,
  type CronPreparedDelivery,
  type CronServiceState,
} from "./state.js";
import {
  type captureCronJobMutationSource,
  confirmCronCreatorChannels,
  ensureLoaded,
  ensureLoadedForOperation,
} from "./store.js";

export type CronJobWrite<T> = {
  source: ReturnType<typeof captureCronJobMutationSource>;
  mutation: CronJobMutation;
  nowMs?: number;
  configuredChannels?: readonly string[];
  deliveryChannel?: CronAddOptions["deliveryChannel"];
  deliveryRead?: { job: CronStoredJob; read: CronDeliveryReader };
  prepareDelivery?: (
    previous: CronStoredJob,
    next: CronStoredJob,
    prepared: CronPreparedDelivery,
  ) => void;
  validateJob?: CronAddOptions["validateJob"];
  checkDeclarationMatch?: CronAddOptions["checkDeclarationMatch"];
  onPlanRejected?: CronAddOptions["onPlanRejected"];
  commit: (plan: CronJobMutationPlan, snapshot: CronJobMutationSnapshot) => Promise<T>;
};

type WriteFacts = CronPreparedDelivery & {
  expected?: ReturnType<typeof captureTarget>;
  confirmed?: CronJobMutationSnapshot["confirmedChannels"];
};

function captureTarget(job: CronStoredJob) {
  return {
    id: job.id,
    revision: resolveCronJobConfigRevision(job),
    failureDeliveryIntent: job.failureDeliveryIntent,
  };
}

export async function runCronJobMutation<T>(
  state: CronServiceState,
  prepare: () => Promise<CronJobWrite<T> | { result: T }>,
): Promise<T> {
  const select = async (
    write: CronJobWrite<T>,
    facts?: WriteFacts,
  ): Promise<
    | { result: T }
    | {
        write: CronJobWrite<T>;
        checks: ReadonlyMap<string, CronCreatorChannelCheck>;
        expected: WriteFacts["expected"];
      }
  > => {
    const { plan, snapshot, checks } = await planWrite(state, write, facts);
    if (!checks.size) {
      return { result: await write.commit(plan, snapshot) };
    }
    const target = plan.job && plan.previous.jobs.find((job) => job.id === plan.job?.id);
    return { write, checks, expected: facts?.expected ?? (target && captureTarget(target)) };
  };
  const first = await locked(state, async () => {
    const write = await prepare();
    if ("result" in write) {
      return write;
    }
    if (write.deliveryRead) {
      return {
        write,
        read: write.deliveryRead.read,
        expected: captureTarget(write.deliveryRead.job),
      };
    }
    return await select(write);
  });
  let step;
  if ("read" in first) {
    const { write, expected } = first;
    const delivery = await first.read((read) => {
      write.deliveryChannel = read;
    });
    const prepared = typeof delivery === "object" ? delivery : { lastChannel: delivery };
    step = await locked(state, () => select(write, { ...prepared, expected }));
  } else {
    step = first;
  }
  if ("result" in step) {
    return step.result;
  }
  const { write, checks, expected } = step;
  const confirmed = await confirmCronCreatorChannels(
    state,
    checks,
    write.source,
    write.deliveryChannel,
  ).catch((error: unknown) => {
    write.onPlanRejected?.();
    throw error;
  });
  return await locked(state, async () => {
    const { plan, snapshot } = await planWrite(state, write, { confirmed, expected });
    return await write.commit(plan, snapshot);
  });
}

async function planWrite<T>(state: CronServiceState, write: CronJobWrite<T>, facts?: WriteFacts) {
  const { source, mutation } = write;
  try {
    source.assertCurrent();
    if (facts) {
      await ensureLoadedForOperation(state);
      const expected = facts.expected;
      if (expected) {
        const current = state.store?.jobs.find((entry) => entry.id === expected.id);
        if (!current || current.failureDeliveryIntent !== expected.failureDeliveryIntent) {
          throw new CronJobsStoreChangedError(source.storeKey);
        }
        const revision = resolveCronJobConfigRevision(current);
        if (revision !== expected.revision) {
          throw new CronJobConfigRevisionConflictError(expected.revision, revision);
        }
      }
    } else {
      await ensureLoaded(state, { deferQuarantinePersist: !state.deps.cronEnabled });
    }
    const configuredChannels = facts ? undefined : write.configuredChannels;
    const snapshot: CronJobMutationSnapshot = {
      nowMs: facts ? state.deps.nowMs() : (write.nowMs ?? state.deps.nowMs()),
      scheduler: captureCronSchedulerSnapshot(
        state,
        configuredChannels ?? (await state.deps.listConfiguredChannels?.()),
        source,
      ),
      confirmedChannels: facts?.confirmed,
    };
    source.assertCurrent();
    const checks = new Map<string, CronCreatorChannelCheck>();
    const plan = planCronJobMutation(
      state.store!,
      mutation,
      {
        ...snapshot.scheduler?.config,
        nowMs: snapshot.nowMs,
        checkDeclarationMatch: write.checkDeclarationMatch,
        requireCreatorChannels: facts?.confirmed
          ? createCronCreatorChannelGuard(
              snapshot,
              (agentId) =>
                state.deps.isAgentAvailable?.(agentId, { deletionBlocked: false }) !== false,
            )
          : (id, check) => {
              checks.set(id, check);
            },
      },
      facts?.confirmed
        ? undefined
        : (previous, next) => write.prepareDelivery?.(previous, next, facts ?? {}),
    );
    if (facts?.expected && plan.job?.id !== facts.expected.id) {
      throw new CronJobsStoreChangedError(source.storeKey);
    }
    if (!checks.size) {
      validateCronJobWrite(state, mutation, plan);
      if (plan.job && write.validateJob) {
        const job = plan.job;
        const retainedFrom =
          plan.created || plan.declaration?.reenabled
            ? undefined
            : plan.previous.jobs.find((entry) => entry.id === job.id);
        await write.validateJob(
          job,
          snapshot.scheduler?.config.configuredChannels,
          retainedFrom,
          retainedFrom && plan.declaration?.replayedFailureChannel,
        );
      }
    }
    return { plan, snapshot, checks };
  } catch (error) {
    write.onPlanRejected?.();
    throw error;
  }
}

function validateCronJobWrite(
  state: CronServiceState,
  mutation: CronJobMutation,
  plan: CronJobMutationPlan,
) {
  const schedule =
    mutation.kind === "add"
      ? mutation.input.schedule
      : mutation.kind === "update"
        ? mutation.patch.schedule
        : undefined;
  if (schedule?.kind === "event" && (plan.created || plan.updated)) {
    const registrations =
      getPluginRegistryForContext()?.services.filter(
        ({ pluginId }) => pluginId === schedule.source,
      ) ?? [];
    if (registrations.length === 0) {
      throw new TypeError(
        `Unknown cron event source "${schedule.source}". Enable its plugin or choose a source from the event catalog.`,
      );
    }
    for (const { service } of registrations) {
      if (typeof service.validateCronEventOptions !== "function") {
        continue;
      }
      try {
        service.validateCronEventOptions(schedule.options);
      } catch (error) {
        throw new TypeError(
          `Invalid options for cron event source "${schedule.source}". ${formatErrorMessage(error)}`,
          { cause: error },
        );
      }
    }
  }
  const disablesOnly =
    mutation.kind === "update" &&
    mutation.patch.enabled === false &&
    Object.keys(mutation.patch).length === 1;
  if (plan.job && !disablesOnly) {
    assertCronHostExecutionAllowed(state, plan.job);
  }
}
