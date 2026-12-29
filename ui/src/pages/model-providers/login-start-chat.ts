import type { ModelCatalogEntry } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { selectableRuntimeId } from "../../lib/model-runtime-choice.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { firstRunChatTarget } from "../../lib/sessions/first-run-welcome.ts";
import { openPreferredApplicationSession } from "../../lib/sessions/route-navigation.ts";

export async function openModelProviderChat(params: {
  context: ApplicationContext;
  agentId: string;
  model: string;
  agentRuntime?: string;
  firstRun: boolean;
  handoff?: (next: () => void) => void;
  isCurrent: () => boolean;
  onCreated?: () => void;
  signal?: AbortSignal;
}): Promise<string | null> {
  const { context, agentId } = params;
  const finish = (navigate: () => void) => {
    params.onCreated?.();
    if (params.firstRun && params.handoff) {
      params.handoff(navigate);
    } else {
      navigate();
    }
  };
  const modelSelection = {
    model: params.model,
    ...(params.agentRuntime ? { agentRuntime: params.agentRuntime } : {}),
  };
  if (params.firstRun) {
    const welcome = await firstRunChatTarget(context);
    if (!params.isCurrent()) {
      return null;
    }
    if (welcome) {
      try {
        await context.sessions.patch(welcome.sessionKey, modelSelection, {
          agentId: welcome.agentId,
          canDispatch: params.isCurrent,
        });
      } catch (error) {
        return params.isCurrent() ? formatUiError(error, t("modelProviders.requestFailed")) : null;
      }
      if (!params.isCurrent()) {
        return null;
      }
      finish(() => context.navigate("chat", welcome.options));
      return null;
    }
  }
  const key = await context.sessions.create(
    { agentId, ...modelSelection },
    params.signal ? { signal: params.signal } : undefined,
  );
  if (params.isCurrent()) {
    if (!key) {
      return context.sessions.state.error ?? t("modelProviders.requestFailed");
    }
    finish(() => openPreferredApplicationSession(context, key, agentId));
  }
  return null;
}

export function createModelProviderStartChat(options: {
  getScope: () => {
    context: ApplicationContext;
    agentId: string | null;
    connectionEpoch: number;
    firstRun: boolean;
    handoff?: (next: () => void) => void;
  };
  getGeneration: () => number;
  getModel: () => ModelCatalogEntry | undefined;
  canStart: () => boolean;
  onCreated: () => void;
  onError: (message: string) => void;
  notify: () => void;
}) {
  let pending: AbortController | undefined;

  function reset(): void {
    pending?.abort();
    pending = undefined;
  }

  function start() {
    const model = options.getModel();
    const scope = options.getScope();
    const { context, agentId } = scope;
    if (!model || !agentId || pending || !options.canStart()) {
      return undefined;
    }
    const generation = options.getGeneration();
    const client = context.gateway.snapshot.client;
    const request = new AbortController();
    const isCurrent = () => {
      const current = options.getScope();
      return (
        generation === options.getGeneration() &&
        current.context.gateway.snapshot.client === client &&
        current.connectionEpoch === scope.connectionEpoch &&
        current.agentId === agentId
      );
    };
    pending = request;
    options.notify();
    const completion = settle(model, agentId);
    return { completion, isCurrent };

    async function settle(
      selectedModel: ModelCatalogEntry,
      selectedAgentId: string,
    ): Promise<void> {
      try {
        const agentRuntime = selectableRuntimeId(selectedModel.agentRuntime);
        const error = await openModelProviderChat({
          context,
          agentId: selectedAgentId,
          model: `${selectedModel.provider}/${selectedModel.id}`,
          ...(agentRuntime ? { agentRuntime } : {}),
          firstRun: scope.firstRun,
          handoff: scope.handoff,
          isCurrent,
          onCreated: options.onCreated,
          signal: request.signal,
        });
        if (error) {
          options.onError(error);
        }
      } catch (error) {
        if (generation === options.getGeneration()) {
          options.onError(formatUiError(error, t("modelProviders.requestFailed")));
        }
      } finally {
        if (pending === request) {
          pending = undefined;
        }
        if (generation === options.getGeneration()) {
          options.notify();
        }
      }
    }
  }

  return {
    start,
    reset,
    get busy() {
      return pending !== undefined;
    },
  };
}
