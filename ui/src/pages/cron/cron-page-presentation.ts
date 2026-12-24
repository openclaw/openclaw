import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createMemo, createSignal } from "solid-js";
import { tryResolveCronJobEffectiveAgentId } from "../../../../src/cron/agent-id.js";
import type { AgentsListResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { isCronMutationBlocked, loadCronStatus, startCronEdit } from "../../lib/cron/index.ts";
import type { CronFormState, CronState } from "../../lib/cron/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayAvailable } from "../../lib/gateway-availability.ts";
import type { createGatewayConnectionLifecycle } from "../../lib/gateway-connection-lifecycle.ts";
import {
  loadModelCatalog,
  modelCatalogUnavailableError,
  readAgentModelCatalog,
  subscribeModelCatalogCache,
} from "../../lib/model-catalog-store.ts";

type CronPresentationDeps = {
  currentState: () => CronState;
  readState: () => CronState;
  connection: ReturnType<typeof createGatewayConnectionLifecycle>;
  context: () => ApplicationContext;
  active: () => boolean;
  readingJob: () => boolean;
  modelAgentId: (state: CronState) => string | undefined;
  publish: (state: CronState) => void;
};

export function resolveCronModelAgentId(
  form: CronFormState,
  config: Record<string, unknown> | null,
  roster: AgentsListResult | null | undefined,
) {
  const defaults = asNullableRecord(asNullableRecord(config?.agents)?.defaults);
  const configuredOwner = normalizeOptionalString(asNullableRecord(defaults?.systemAgent)?.agentId);
  const rosterOwner =
    roster &&
    (roster.selectionRequired === false ||
      (roster.selectionRequired === undefined && roster.agents.length === 1))
      ? roster.defaultId
      : undefined;
  return tryResolveCronJobEffectiveAgentId(
    { agentId: form.clearAgent ? undefined : form.agentId, sessionKey: form.sessionKey },
    configuredOwner ?? rosterOwner,
  );
}

export function createCronPresentation(deps: CronPresentationDeps) {
  type ModelReceipt = { state: CronState; agentId: string; result: Promise<void> };
  const [modelReceipt, setModelReceipt] = createSignal<ModelReceipt | null>(null);
  const modelRead = createMemo(() => modelReceipt()?.result.then(() => null) ?? null);
  const cronModelCatalog = createMemo(
    () => {
      const state = deps.readState();
      const agentId = deps.modelAgentId(state);
      const receipt = modelReceipt();
      if (receipt?.state !== state || receipt.agentId !== agentId) {
        return undefined;
      }
      return readAgentModelCatalog(state.client, agentId);
    },
    { lazy: true },
  );
  let modelRequest: { state: CronState; agentId: string } | null = null;
  let stopModelCatalog: (() => void) | undefined;
  let presentationLifetime = Promise.withResolvers<void>();
  const ownerScope = createMemo(() => deps.readState());
  const connectionEpoch = createMemo(() => {
    deps.readState();
    return deps.connection.epoch;
  });
  const presentation = createMemo(() => ({ state: ownerScope(), epoch: connectionEpoch() }));
  const isCurrentPresentation = (view: ReturnType<typeof presentation>) =>
    view.state === deps.currentState() && view.epoch === deps.connection.epoch;
  async function runCronTask<T>(task: (cronState: CronState) => Promise<T>): Promise<T> {
    const cronState = deps.currentState();
    try {
      const result = task(cronState);
      deps.publish(cronState);
      return await result;
    } finally {
      deps.publish(cronState);
    }
  }

  function retirePresentation() {
    presentationLifetime.resolve();
    presentationLifetime = Promise.withResolvers<void>();
  }

  function reportActionError(view: ReturnType<typeof presentation>, error: unknown) {
    if (isCurrentPresentation(view)) {
      view.state.cronError = formatUiError(error);
      deps.publish(view.state);
    }
  }

  function ensureModels(state: CronState, forceRefresh: boolean) {
    const agentId = deps.modelAgentId(state);
    if (!agentId) {
      if (modelRequest) {
        resetModels();
      }
    } else if (forceRefresh || modelRequest?.state !== state || modelRequest.agentId !== agentId) {
      void loadModels(state, agentId);
    }
  }

  async function loadModels(cronState: CronState, agentId: string) {
    const client = cronState.client;
    if (modelRequest?.agentId !== agentId) {
      modelRequest = null;
      setModelReceipt(null);
      deps.publish(cronState);
    }
    if (!client || !isGatewayAvailable(deps.context().gateway.snapshot)) {
      return;
    }
    const connectionScope = deps.connection.capture();
    if (!connectionScope) {
      return;
    }
    stopModelCatalog ??= subscribeModelCatalogCache(
      client,
      (update) => {
        if (deps.active() && deps.currentState().client === client) {
          if (update.type === "invalidated") {
            ensureModels(deps.currentState(), true);
          } else {
            deps.publish(deps.currentState());
          }
        }
      },
      () => ({ agentId: deps.modelAgentId(deps.currentState()) }),
    );
    const request = { state: cronState, agentId };
    modelRequest = request;
    const isCurrent = () =>
      deps.active() &&
      deps.currentState() === cronState &&
      deps.connection.isCurrent(connectionScope) &&
      modelRequest === request &&
      deps.modelAgentId(cronState) === agentId;
    const result = loadModelCatalog(client, { agentId })
      .then((catalog) => {
        const error = isCurrent() && modelCatalogUnavailableError(catalog);
        if (error) {
          throw new Error(error);
        }
      })
      .catch((error: unknown) => {
        if (isCurrent()) {
          throw error;
        }
      });
    setModelReceipt({ ...request, result });
    await result.catch(() => {});
  }

  function resetModels() {
    stopModelCatalog?.();
    stopModelCatalog = undefined;
    setModelReceipt(null);
    modelRequest = null;
  }

  return {
    capture: presentation,
    isCurrent: isCurrentPresentation,
    retire: retirePresentation,
    get retired() {
      return presentationLifetime.promise;
    },
    dispose() {
      presentationLifetime.resolve();
      stopModelCatalog?.();
      modelRequest = null;
    },
    modelCatalog: cronModelCatalog,
    ensureModels,
    resetModels,
    runTask: runCronTask,
    refreshStatus(options: { coalesce?: boolean }) {
      return runCronTask((current) =>
        loadCronStatus(current, {
          ...options,
          onDefinitionChanged(job) {
            if (
              (deps.readingJob() ||
                job.pendingOwnerProfileId ||
                current.cronEditingJob?.pendingOwnerProfileId ||
                job.pendingOwnerAuthorization ||
                current.cronEditingJob?.pendingOwnerAuthorization) &&
              !current.cronFormEdited &&
              !isCronMutationBlocked(current, job.id)
            ) {
              startCronEdit(current, job);
            }
          },
        }),
      );
    },
    mutate(view: ReturnType<typeof presentation>, pending: Promise<unknown>) {
      return Promise.race([pending, presentationLifetime.promise]).catch((error: unknown) =>
        reportActionError(view, error),
      );
    },
    reportError: reportActionError,
    reads: { models: modelRead, modelRequest: modelReceipt },
  };
}
