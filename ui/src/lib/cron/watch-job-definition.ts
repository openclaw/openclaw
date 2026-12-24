import { readCronJobNotFoundError } from "@openclaw/gateway-protocol/gateway-error-details";
import type { CronJob, CronRunResult } from "../../api/types.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { formatUiError } from "../format-error.ts";
import { canCallGatewayMethod } from "../gateway-methods.ts";
import { canManageCronJob, canExecuteCronJob } from "./human-owner.ts";
import {
  getCronInventory,
  isCronInventoryInvalidation,
  type CardJob,
  type Inventory,
} from "./inventory-connection.ts";
import { patchCronJobDefinition } from "./job-definition.ts";

function currentCardJobs(inventory: Inventory) {
  if (inventory.cardJobs?.version !== inventory.version) {
    inventory.cardJobs = { version: inventory.version, jobs: new Map() };
  }
  return inventory.cardJobs.jobs;
}

function rememberCardJob(jobs: Map<string, CardJob>, job: CronJob) {
  const { id, name, displayName, enabled, schedule, configRevision, ownerProfileId, updatedAtMs } =
    job;
  jobs.set(id, {
    id,
    name,
    displayName,
    enabled,
    schedule,
    configRevision,
    ownerProfileId,
    updatedAtMs,
    payload: { kind: job.payload.kind },
    streamExecutionHost: job.streamExecutionHost,
    payloadSource: job.payloadSource && { kind: job.payloadSource.kind },
  });
  if (jobs.size > 128) {
    jobs.delete(jobs.keys().next().value!);
  }
}

export type CronJobObservation = {
  job?: CardJob;
  loading: boolean;
  writable: boolean;
  runnable?: boolean;
  resumable?: boolean;
  saving?: boolean;
  running?: boolean;
  error?: string;
  readFailure?: "not-found" | "retryable";
};

export function watchCronJobDefinition(
  gateway: ApplicationGateway,
  id: string,
  publish: (state: CronJobObservation) => void,
  options: { reuseForChat?: boolean } = {},
) {
  let state: CronJobObservation = { loading: true, writable: false };
  let generation = 0;
  let reader: AbortController | undefined;
  let active = true;
  let awaitingWriteReconciliation = false;
  const clientForRead = () =>
    canCallGatewayMethod(gateway.snapshot, "cron.get", "operator.read", {
      requireAdvertisement: false,
    })
      ? gateway.snapshot.client
      : null;
  let client = clientForRead();
  let hello = gateway.snapshot.hello;
  let user = gateway.snapshot.selfUser?.id;
  const writable = (job?: CardJob) =>
    Boolean(
      job?.configRevision &&
      canManageCronJob(gateway, job) &&
      canCallGatewayMethod(gateway.snapshot, "cron.update", "operator.cron", {
        requireAdvertisement: false,
      }),
    );
  function update(next: CronJobObservation) {
    state = {
      ...next,
      runnable: Boolean(next.writable && next.job && canExecuteCronJob(gateway, next.job, "run")),
      resumable: Boolean(
        next.writable && next.job && canExecuteCronJob(gateway, next.job, "resume"),
      ),
    };
    publish(state);
  }
  async function read(debounced = false) {
    reader?.abort();
    const source = client;
    if (!source) {
      update({ loading: false, writable: false });
      return;
    }
    const inventory = getCronInventory(source);
    const jobs =
      options.reuseForChat && inventory.hello === hello ? currentCardJobs(inventory) : undefined;
    jobs?.delete(id);
    const request = new AbortController();
    reader = request;
    update({
      ...state,
      loading: true,
      writable: !awaitingWriteReconciliation && writable(state.job),
    });
    try {
      const debounce = debounced && inventory.debounce;
      if (debounce) {
        await debounce.promise;
        request.signal.throwIfAborted();
      }
      const job = await source.request<CronJob>("cron.get", { id }, { signal: request.signal });
      if (request.signal.aborted) {
        return;
      }
      if (job?.id !== id) {
        update({ loading: false, writable: false, readFailure: "retryable" });
        return;
      }
      awaitingWriteReconciliation = false;
      if (
        jobs &&
        !job.pendingOwnerAuthorization &&
        (job.canManage === undefined ||
          job.canManage === canManageCronJob(gateway, { ownerProfileId: job.ownerProfileId }))
      ) {
        rememberCardJob(jobs, job);
      }
      update({ job, loading: false, writable: writable(job), error: state.error });
    } catch (error) {
      if (!request.signal.aborted) {
        if (readCronJobNotFoundError(error)?.jobId === id) {
          update({ loading: false, writable: false, readFailure: "not-found" });
        } else {
          update({ loading: false, writable: false, readFailure: "retryable", error: state.error });
        }
      }
    }
  }
  const stopConnection = gateway.subscribe(() => {
    const next = clientForRead();
    const snapshot = gateway.snapshot;
    if (client !== next || hello !== snapshot.hello || user !== snapshot.selfUser?.id) {
      generation++;
      awaitingWriteReconciliation = false;
      client = next;
      hello = snapshot.hello;
      user = snapshot.selfUser?.id;
      state = { loading: true, writable: false };
      void read();
    } else if (
      !awaitingWriteReconciliation &&
      state.saving === undefined &&
      state.writable !== writable(state.job)
    ) {
      update({ ...state, writable: writable(state.job) });
    }
  });
  const stopEvents = gateway.subscribeEvents((event) => {
    if (client && state.saving === undefined && isCronInventoryInvalidation(event)) {
      void read(true);
    }
  });
  const inventory = client && options.reuseForChat && getCronInventory(client);
  const saved = inventory && inventory.hello === hello && currentCardJobs(inventory).get(id);
  if (saved) {
    update({ job: saved, loading: false, writable: writable(saved) });
  } else {
    void read();
  }
  return {
    retry: read,
    setEnabled(enabled: boolean) {
      const job = state.job;
      if (
        !active ||
        !job ||
        !client ||
        client !== clientForRead() ||
        !state.writable ||
        !writable(job) ||
        (enabled && !state.resumable)
      ) {
        return false;
      }
      const scope = generation;
      getCronInventory(client).cardJobs?.jobs.delete(id);
      awaitingWriteReconciliation = true;
      reader?.abort();
      update({ job, loading: false, writable: false, saving: enabled });
      const reconcile = (outcome: { job: CronJob } | { error: string }) => {
        if (active && generation === scope) {
          state = { ...state, ...outcome, saving: undefined };
          void read();
        }
      };
      void patchCronJobDefinition(client, job, { enabled }).then(
        (updated) => reconcile({ job: updated }),
        (error: unknown) => reconcile({ error: formatUiError(error) }),
      );
      return true;
    },
    run(): Promise<CronRunResult> | undefined {
      const source = client;
      if (
        !active ||
        !state.job ||
        !source ||
        source !== clientForRead() ||
        !state.runnable ||
        state.running
      ) {
        return undefined;
      }
      const scope = generation;
      update({ ...state, running: true });
      const settle = () => {
        if (active && generation === scope) {
          update({ ...state, running: undefined });
        }
      };
      const request = source.request<CronRunResult>("cron.run", { id, mode: "force" });
      void request.then(settle, settle);
      return request;
    },
    dispose() {
      active = false;
      reader?.abort();
      stopEvents();
      stopConnection();
    },
  };
}
