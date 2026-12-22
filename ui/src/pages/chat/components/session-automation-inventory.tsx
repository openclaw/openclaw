import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { CronCompactJob } from "../../../api/types.ts";
import { gatewayPresentationScope } from "../../../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../../../app/gateway.ts";
import { canExecuteCronJob, canManageCronJob } from "../../../lib/cron/human-owner.ts";
import { isCronInventoryInvalidation } from "../../../lib/cron/inventory-connection.ts";
import { cachedSessionAutomations, readFullCronInventory } from "../../../lib/cron/inventory.ts";
import { patchCronJobDefinition } from "../../../lib/cron/job-definition.ts";
import { loadCompactCronJobsPage, retireCronJobsRequest } from "../../../lib/cron/jobs.ts";
import { createCronReadState } from "../../../lib/cron/state.ts";
import { createGatewayConnectionLifecycle } from "../../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod, canPresentGatewayMethod } from "../../../lib/gateway-methods.ts";
import { createGatewayRetryOwner } from "../../../lib/gateway-retry.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { resolveUiConversationIdentity } from "../../../lib/sessions/session-key.ts";
import type { ChatDetailsSnapshot } from "../session-details-snapshot-schema.ts";

type BatchAction = "pause" | "resume";
type PendingBatch = { action: BatchAction; interrupted?: "access" | "cleared" };
type PauseReceipt = { configRevision: string; updatedAtMs: number };
const pauseHistory = new WeakMap<
  ReturnType<typeof gatewayPresentationScope>,
  Map<string, Map<string, PauseReceipt>>
>();

function sessionPauses(
  source: ApplicationGateway,
  identity: { sessionKey: string; agentId?: string },
) {
  const scope = gatewayPresentationScope(source);
  const key = JSON.stringify([source.snapshot.selfUser?.id, identity.agentId, identity.sessionKey]);
  const sessions = pauseHistory.get(scope) ?? new Map<string, Map<string, PauseReceipt>>();
  pauseHistory.set(scope, sessions);
  const jobs = () => sessions.get(key);
  const forget = (id: string) => {
    const group = jobs();
    if (group?.delete(id) && group.size === 0) {
      sessions.delete(key);
    }
  };
  return {
    jobs,
    forget,
    clear: () => sessions.delete(key),
    remember(id: string, paused: PauseReceipt) {
      const group = jobs() ?? new Map<string, PauseReceipt>();
      group.set(id, paused);
      sessions.set(key, group);
    },
    reconcile(rows: readonly CronCompactJob[]) {
      const group = jobs();
      if (!group) {
        return;
      }
      for (const job of rows) {
        const saved = group.get(job.id);
        if (saved && (job.enabled || job.autoDisabled || saved.updatedAtMs !== job.updatedAtMs)) {
          forget(job.id);
        }
      }
    },
  };
}

export class AutomationReadError extends Error {
  constructor(
    message: string,
    readonly readDenied: boolean,
  ) {
    super(message);
  }
}

export type SessionAutomationInventoryProps = {
  gateway: ApplicationGateway | undefined;
  sessionKey: string;
  presented: boolean;
  observing?: boolean;
};

export function createSessionAutomationInventory(
  props: SessionAutomationInventoryProps,
  host: () => HTMLElement | undefined,
  createRead = createMemo,
) {
  const gateway = createMemo(() => props.gateway);
  const sessionKey = createMemo(() => props.sessionKey);
  const presented = createMemo(() => props.observing ?? props.presented);
  const binding = createMemo(() => ({ source: gateway(), key: sessionKey() }));
  let loadedBinding: ReturnType<typeof binding> | undefined;
  const [revision, setRevision] = createSignal(0);
  const publish = () => setRevision((value) => value + 1);
  let cron = createCronReadState<CronCompactJob>();
  const [receipt, setReceipt] = createSignal<{
    state: typeof cron;
    result: Promise<void>;
  }>();
  let readAccess = false;
  const readOnlyJobs = new Map<string, number>();
  let pausedTogether: ReturnType<typeof sessionPauses> | undefined;
  let pendingBatch: PendingBatch | undefined;
  let failedAction: BatchAction | undefined;
  let refreshRequired = false;
  let dirty = true;
  let retryPending = false;
  const retry = createGatewayRetryOwner();
  let active = true;
  let presentationScope = 0;
  const visible = (isPresented = presented()) =>
    active &&
    host()?.isConnected === true &&
    isPresented &&
    host()?.ownerDocument.visibilityState !== "hidden";
  const state = () => {
    revision();
    return cron;
  };
  const scope = createMemo(state);
  const read = createRead<AutomationReadError | undefined>(() => {
    const current = scope();
    const admitted = receipt();
    return admitted?.state === current
      ? admitted.result.then(() => {
          if (current.cronJobsError) {
            return new AutomationReadError(
              current.cronJobsError,
              current.cronJobsReadDenied === true,
            );
          }
          return undefined;
        })
      : Promise.resolve(undefined);
  });

  const readable = () => {
    revision();
    return readAccess;
  };

  function reset(source: ApplicationGateway | undefined, key: string, sameSession = false) {
    loadedBinding = binding();
    readOnlyJobs.clear();
    retry.reset();
    retryPending = false;
    retireCronJobsRequest(cron);
    readAccess = canPresentGatewayMethod(source?.snapshot, "cron.list", "operator.read", {
      requireAdvertisement: false,
    });
    const next = createCronReadState<CronCompactJob>({
      client: source?.snapshot.client ?? null,
      connected: source?.snapshot.phase === "connected",
    });
    const identity = resolveUiConversationIdentity(source?.snapshot ?? {}, key);
    next.cronSessionFilter =
      identity.sessionKey && identity.agentId
        ? { sessionKey: identity.sessionKey, sessionAgentId: identity.agentId }
        : undefined;
    next.cronJobsSortBy = "name";
    next.canRefresh = () =>
      cron === next &&
      visible() &&
      Boolean(next.cronSessionFilter) &&
      canCallGatewayMethod(source?.snapshot, "cron.list", "operator.read", {
        requireAdvertisement: false,
      });
    const nextPresentationScope = source ? gatewayPresentationScope(source).key : 0;
    const retain =
      sameSession && nextPresentationScope !== 0 && nextPresentationScope === presentationScope;
    pausedTogether = next.cronSessionFilter && source ? sessionPauses(source, identity) : undefined;
    failedAction = retain ? (pendingBatch?.action ?? failedAction) : undefined;
    pendingBatch = undefined;
    refreshRequired = Boolean(failedAction);
    if (retain && readAccess) {
      next.cronJobs = cron.cronJobs;
      next.cronJobsSnapshotRevision = cron.cronJobsSnapshotRevision;
      next.cronJobsTotal = cron.cronJobsTotal;
      next.cronJobsHasMore = cron.cronJobsHasMore;
      next.cronJobsNextOffset = cron.cronJobsNextOffset;
    }
    presentationScope = nextPresentationScope;
    cron = next;
    dirty = true;
    publish();
  }

  async function load({
    append = false,
    isPresented = presented(),
    event,
    refresh = false,
  }: {
    append?: boolean;
    isPresented?: boolean;
    event?: unknown;
    refresh?: boolean;
  } = {}) {
    const current = cron;
    if (
      (pendingBatch && !refresh) ||
      !readAccess ||
      !visible(isPresented) ||
      !current.connected ||
      !current.cronSessionFilter ||
      ((current.cronLoading || current.cronJobsLoadingMore) && !dirty)
    ) {
      return;
    }
    retry.cancel();
    retryPending = false;
    dirty = false;
    const alreadyLoading = current.cronLoading || current.cronJobsLoadingMore;
    const pending = loadCompactCronJobsPage(
      current,
      refreshRequired ? { refresh: true } : { append, event, refresh },
    );
    refreshRequired = false;
    if (!alreadyLoading && (current.cronLoading || current.cronJobsLoadingMore)) {
      setReceipt({ state: current, result: pending });
    }
    publish();
    await pending;
    if (cron !== current || !active || !host()?.isConnected) {
      return;
    }
    const failed = current.cronJobsError !== null;
    dirty ||= !visible() || failed;
    if (!failed && !current.cronLoading && !current.cronJobsLoadingMore && loaded()) {
      const rows = sessionJobs();
      if (rows) {
        pausedTogether?.reconcile(rows);
      }
      if (failedAction && !hasTargets(failedAction)) {
        failedAction = undefined;
      }
    }
    if (failed && visible() && !current.cronJobsReadDenied) {
      retryPending = true;
      retry.schedule(() => {
        retryPending = false;
        if (cron === current) {
          void load();
        }
      });
    } else if (!failed || current.cronJobsReadDenied) {
      retry.reset();
    }
    publish();
  }

  const loaded = () => state().cronJobsSnapshotRevision !== null && binding() === loadedBinding;
  const canWrite = () =>
    canCallGatewayMethod(gateway()?.snapshot, "cron.update", "operator.write", {
      requireAdvertisement: false,
    });
  function sessionJobs() {
    if (!cron.cronJobsHasMore) {
      return cron.cronJobs;
    }
    return cron.client && cron.cronSessionFilter
      ? cachedSessionAutomations(cron.client, cron.cronSessionFilter)
      : undefined;
  }

  function hasTargets(action: BatchAction) {
    if (!loaded() || !cron.client || !cron.cronSessionFilter) {
      return false;
    }
    if (action === "resume") {
      const group = pausedTogether?.jobs();
      return Boolean(
        group &&
        sessionJobs()?.some(
          (job) =>
            !job.enabled && !job.autoDisabled && group.get(job.id)?.updatedAtMs === job.updatedAtMs,
        ),
      );
    }
    return (
      sessionJobs()?.some(
        (job) => job.enabled && !job.autoDisabled && readOnlyJobs.get(job.id) !== job.updatedAtMs,
      ) ?? true
    );
  }

  const canChange = (action: BatchAction) => hasTargets(action) && canWrite();

  async function changeEnabled(action: BatchAction) {
    const current = cron;
    const source = gateway();
    const { client, cronSessionFilter } = current;
    if (
      !source ||
      !client ||
      !cronSessionFilter ||
      !pausedTogether ||
      !canChange(action) ||
      !current.canRefresh?.() ||
      current.cronLoading ||
      current.cronJobsLoadingMore ||
      pendingBatch
    ) {
      return;
    }
    const { hello, selfUser } = source.snapshot;
    const batch = pausedTogether;
    const operation: PendingBatch = { action };
    const resume = action === "resume";
    const isCurrent = () =>
      active &&
      !operation.interrupted &&
      source.snapshot.selfUser?.id === selfUser?.id &&
      cron === current &&
      binding() === loadedBinding &&
      source.snapshot.client === client &&
      source.snapshot.hello === hello &&
      canWrite();
    if (!resume) {
      readOnlyJobs.clear();
    }
    pendingBatch = operation;
    failedAction = undefined;
    publish();
    let failed = false;
    try {
      const { jobs } = await readFullCronInventory(
        client,
        { ...cronSessionFilter, includeDeliveryPreviews: false },
        { refresh: true, canRead: () => isCurrent() && current.canRefresh?.() === true },
      );
      for (const job of jobs) {
        if (!isCurrent()) {
          failed = true;
          break;
        }
        if (resume) {
          const paused = batch.jobs()?.get(job.id);
          if (!paused) {
            continue;
          }
          if (
            job.enabled ||
            job.state.autoDisabled ||
            job.updatedAtMs !== paused.updatedAtMs ||
            job.configRevision !== paused.configRevision
          ) {
            batch.forget(job.id);
            continue;
          }
          if (
            !canManageCronJob(source, job) ||
            !canExecuteCronJob(source, job) ||
            job.reauthorizationRequired
          ) {
            failed = true;
            continue;
          }
        } else {
          if (!job.enabled || job.state.autoDisabled) {
            continue;
          }
          if (!canManageCronJob(source, job)) {
            readOnlyJobs.set(job.id, job.updatedAtMs);
            continue;
          }
        }
        try {
          const saved = await patchCronJobDefinition(client, job, { enabled: resume });
          if (saved.id !== job.id || saved.enabled !== resume) {
            failed = true;
          } else if (resume) {
            batch.forget(job.id);
          } else if (saved.configRevision && operation.interrupted !== "cleared") {
            batch.remember(job.id, {
              configRevision: saved.configRevision,
              updatedAtMs: saved.updatedAtMs,
            });
          }
        } catch (error) {
          failed = true;
          if (error instanceof GatewayProtocolRequestError && error.gatewayCode === "FORBIDDEN") {
            if (!isRecord(error.details) || error.details.code !== "CRON_STREAM_APPROVAL_ENDED") {
              break;
            }
          }
        }
      }
    } catch {
      failed = true;
    }
    if (!active || current !== cron) {
      return;
    }
    dirty = true;
    refreshRequired = true;
    await load({ refresh: true });
    if (active && current === cron) {
      pendingBatch = undefined;
      failedAction = (failed || current.cronJobsError) && hasTargets(action) ? action : undefined;
      publish();
    }
  }

  const lifecycle = (
    <Show when={binding()} keyed>
      {({ source, key }) => {
        onSettled(() => {
          reset(source, key);
          if (!source) {
            return undefined;
          }
          const connection = createGatewayConnectionLifecycle(source.snapshot);
          let hello = source.snapshot.hello;
          let userId = source.snapshot.selfUser?.id;
          let identity = JSON.stringify(resolveUiConversationIdentity(source.snapshot, key));
          const current = () => gateway() === source && sessionKey() === key;
          const unsubscribe = source.subscribe((snapshot) => {
            if (!current()) {
              return;
            }
            const nextIdentity = JSON.stringify(resolveUiConversationIdentity(snapshot, key));
            const changed = connection.transition(snapshot);
            if (hello !== snapshot.hello) {
              hello = snapshot.hello;
              readOnlyJobs.clear();
              publish();
            }
            const nextReadAccess = canPresentGatewayMethod(snapshot, "cron.list", "operator.read", {
              requireAdvertisement: false,
            });
            if (
              changed ||
              identity !== nextIdentity ||
              readAccess !== nextReadAccess ||
              userId !== snapshot.selfUser?.id
            ) {
              reset(source, key, identity === nextIdentity && userId === snapshot.selfUser?.id);
              userId = snapshot.selfUser?.id;
              identity = nextIdentity;
            }
            if (dirty && !retryPending && !cron.cronJobsReadDenied) {
              void load();
            }
          });
          const unsubscribeEvents = source.subscribeEvents((event) => {
            if (current() && (event.event === "cron" || isCronInventoryInvalidation(event))) {
              if (event.event === "sessions.changed" && isRecord(event.payload)) {
                const { sessionKey: changedKey, reason, agentId } = event.payload;
                const cleared = reason === "archive" || reason === "delete" || reason === "reset";
                if (reason !== "profile-identity" && typeof changedKey === "string" && changedKey) {
                  const changed = resolveUiConversationIdentity(
                    source.snapshot,
                    changedKey,
                    typeof agentId === "string" ? agentId : undefined,
                  );
                  if (
                    changed.sessionKey !== cron.cronSessionFilter?.sessionKey ||
                    (changed.agentId && changed.agentId !== cron.cronSessionFilter.sessionAgentId)
                  ) {
                    if (cleared) {
                      sessionPauses(source, changed).clear();
                    }
                    return;
                  }
                }
                if (pendingBatch && pendingBatch.interrupted !== "cleared") {
                  pendingBatch.interrupted = cleared ? "cleared" : "access";
                }
                if (cleared) {
                  pausedTogether?.clear();
                }
                readOnlyJobs.clear();
              } else if (event.event === "config.changed") {
                readOnlyJobs.clear();
              }
              dirty = true;
              void load({ event: event.event === "cron" ? event.payload : undefined });
            }
          });
          void load();
          return () => {
            unsubscribe();
            unsubscribeEvents();
            connection.dispose();
            retry.reset();
            retryPending = false;
            retireCronJobsRequest(cron);
          };
        });
        return (
          <For each={[presented()]}>
            {(shown) => {
              onSettled(() => {
                if (shown && !cron.cronJobsReadDenied) {
                  void load({ isPresented: true });
                }
                return () => {
                  retry.cancel();
                  retryPending = false;
                  dirty = true;
                };
              });
              return null;
            }}
          </For>
        );
      }}
    </Show>
  );
  onSettled(() => {
    const activate = () => {
      if (!visible()) {
        retry.cancel();
        retryPending = false;
      } else if (dirty && !cron.cronJobsReadDenied) {
        void load();
      }
    };
    const stopVisibility = listen(host()!.ownerDocument, "visibilitychange", activate);
    const stopFocus = listen(globalThis, "focus", activate);
    activate();
    return () => {
      active = false;
      retry.reset();
      stopVisibility();
      stopFocus();
    };
  });

  return {
    lifecycle,
    jobs: (): readonly CronCompactJob[] => state().cronJobs,
    total: () => state().cronJobsTotal,
    hasMore: () => state().cronJobsHasMore,
    loading: () => state().cronLoading || state().cronJobsLoadingMore,
    loaded,
    canChange,
    pendingAction: () => {
      revision();
      return pendingBatch?.action;
    },
    failedAction: () => {
      revision();
      return failedAction;
    },
    changeEnabled,
    connected: () => scope().connected,
    available: () => readable() && Boolean(state().cronSessionFilter),
    readable,
    denied: () => state().cronJobsReadDenied === true,
    error: () => state().cronJobsError !== null,
    read,
    refresh: () => load({ refresh: true }),
    loadMore: () => load({ append: true }),
  };
}

export type SessionAutomationInventory = ReturnType<typeof createSessionAutomationInventory>;

export function readCachedSessionAutomations(
  inventory: SessionAutomationInventory,
  gateway: ApplicationGateway | undefined,
  cached: ChatDetailsSnapshot["automations"],
) {
  return !inventory.loaded() &&
    !inventory.denied() &&
    (!gateway?.snapshot.hello || inventory.readable())
    ? cached
    : undefined;
}
