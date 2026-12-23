import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { registerListener } from "../../../../src/shared/listeners.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  AgentsFilesGetResult,
  AgentsFilesListResult,
  AgentsListResult,
  GatewayAgentRow,
  ToolsEffectiveResult,
} from "../../api/types.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { hasOperatorReadAccess, hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import type { GatewayConnectionSnapshot } from "../gateway-connection-lifecycle.ts";
import {
  formatMissingOperatorReadScopeMessage,
  isMissingOperatorReadScopeError,
} from "../gateway-errors.ts";
import { showToast } from "../toast.ts";
import type { AgentCreationAttempt, AgentCreationResult } from "./creation-recovery.ts";
import type { AgentsPanel } from "./panels.ts";
import type { ToolsEffectiveModelState } from "./tools-effective.ts";

export type { AgentsPanel } from "./panels.ts";
export { watchAgentScope } from "./watch-agent-scope.ts";

export type AgentsState = ToolsEffectiveModelState &
  AgentCapabilityState & {
    requestGeneration: number;
    agentsSelectedId: string | null;
    sessionKey?: string;
    agentsPanel?: AgentsPanel;
  };

type AgentGateway = {
  readonly snapshot: GatewayConnectionSnapshot &
    Partial<Pick<ApplicationGatewaySnapshot, "hello" | "selfUser">>;
  readonly connectionRevision?: number;
  subscribe: (listener: (snapshot: AgentGateway["snapshot"]) => void) => () => void;
};

export type AgentReadOutcome<T> =
  | { result: T | null; error?: never }
  | { error: string; result?: never };

type AgentRead<T> = ReturnType<typeof Promise.withResolvers<AgentReadOutcome<T> | null>>;

type AgentFilesStatus = {
  list: AgentsFilesListResult | null;
  readonly loading: boolean;
  read: Promise<AgentReadOutcome<AgentsFilesListResult> | null> | null;
};

type AgentFilesRequestStatus = AgentFilesStatus & {
  request: AgentRead<AgentsFilesListResult> | null;
};

type AgentCapabilityState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  agentsLoading: boolean;
  agentsError: string | null;
  agentsList: AgentsListResult | null;
  pendingAgent?: GatewayAgentRow;
  recentlyCreatedAgentId?: string;
};

export type AgentCapability = ReturnType<typeof createAgentCapability>;

async function resolveAgentReadErrorMessage(
  err: unknown,
  target: "agent list" | "effective tools",
): Promise<string> {
  return isMissingOperatorReadScopeError(err)
    ? await formatMissingOperatorReadScopeMessage(target, formatUiError(err))
    : formatUiError(err);
}

export { buildToolsEffectiveRequestKey } from "./tools-effective.ts";

export async function readToolsEffective(
  client: GatewayBrowserClient,
  params: { agentId: string; sessionKey: string },
) {
  try {
    return await client.request<ToolsEffectiveResult>("tools.effective", params);
  } catch (error) {
    throw new Error(await resolveAgentReadErrorMessage(error, "effective tools"), { cause: error });
  }
}

function emptyAgentFilesStatus(): AgentFilesRequestStatus {
  return {
    list: null,
    get loading() {
      return this.request !== null;
    },
    read: null,
    request: null,
  };
}

export function createAgentCapability(gateway: AgentGateway) {
  let presentationKey = gatewayPresentationScope(gateway).key;
  let agentsRequest: AgentRead<AgentsListResult> | null = null;
  let listRead: Promise<AgentReadOutcome<AgentsListResult> | null> | null = null;
  const state: AgentCapabilityState = {
    client: gateway.snapshot.client,
    connected: gateway.snapshot.phase === "connected",
    get agentsLoading() {
      return agentsRequest !== null;
    },
    agentsError: null,
    agentsList: null,
  };
  const files = new Map<string, AgentFilesRequestStatus>();
  let pendingDeletions = new Set<string>();
  const listeners = new Set<(state: AgentCapabilityState) => void>();
  let disposed = false;
  const creationAttempts = new Map<string, AgentCreationAttempt>();

  const retireAgentsRequest = () => {
    agentsRequest?.resolve(null);
    agentsRequest = null;
  };
  const retireFileRequests = () => {
    for (const status of files.values()) {
      status.request?.resolve(null);
      status.request = null;
      status.read = null;
    }
  };

  const publish = () => {
    if (disposed) {
      return;
    }
    for (const listener of listeners) {
      listener(state);
    }
  };
  const fileStatus = (agentId: string): AgentFilesRequestStatus => {
    const existing = files.get(agentId);
    if (existing) {
      return existing;
    }
    const next = emptyAgentFilesStatus();
    files.set(agentId, next);
    return next;
  };

  const loadList = async (force: boolean): Promise<AgentsListResult | null> => {
    const client = state.client;
    if (!client || !state.connected || disposed) {
      return state.agentsList;
    }
    if (agentsRequest && !force) {
      return (await agentsRequest.promise)?.result ?? null;
    }
    if (state.agentsList && !state.agentsError && !force) {
      return state.agentsList;
    }
    const createdWhenRequested = state.recentlyCreatedAgentId;
    retireAgentsRequest();
    const request = Promise.withResolvers<AgentReadOutcome<AgentsListResult> | null>();
    agentsRequest = request;
    listRead = request.promise;
    state.agentsError = null;
    const complete = (outcome: AgentReadOutcome<AgentsListResult>) => {
      agentsRequest = null;
      request.resolve(outcome);
      publish();
    };
    publish();
    void client.request<AgentsListResult>("agents.list", { includeSessionPlacement: true }).then(
      (result) => {
        if (agentsRequest === request) {
          if (
            state.recentlyCreatedAgentId &&
            state.recentlyCreatedAgentId !== createdWhenRequested &&
            !result.agents.some((agent) => agent.id === state.recentlyCreatedAgentId)
          ) {
            agentsRequest = null;
            void loadList(true).then((refreshed) => request.resolve({ result: refreshed }));
            return;
          }
          state.agentsList = result;
          complete({ result });
        }
      },
      async (err: unknown) => {
        if (agentsRequest === request) {
          const message = await resolveAgentReadErrorMessage(err, "agent list");
          if (agentsRequest !== request) {
            return;
          }
          if (isMissingOperatorReadScopeError(err)) {
            state.agentsList = null;
            retireFileRequests();
            files.clear();
          }
          state.agentsError = message;
          complete({ error: state.agentsError });
        }
      },
    );
    return (await request.promise)?.result ?? null;
  };

  const loadFiles = async (
    rawAgentId: string,
    force: boolean,
  ): Promise<AgentsFilesListResult | null> => {
    const agentId = normalizeOptionalString(rawAgentId);
    const client = state.client;
    if (!agentId || !client || !state.connected || disposed) {
      return agentId ? (files.get(agentId)?.list ?? null) : null;
    }
    const status = fileStatus(agentId);
    if (status.list && !force) {
      return status.list;
    }
    if (status.request && !force) {
      return (await status.request.promise)?.result ?? null;
    }
    status.request?.resolve(null);
    const request = Promise.withResolvers<AgentReadOutcome<AgentsFilesListResult> | null>();
    status.request = request;
    status.read = request.promise;
    const complete = (outcome: AgentReadOutcome<AgentsFilesListResult>) => {
      status.request = null;
      request.resolve(outcome);
      publish();
    };
    publish();
    void client.request<AgentsFilesListResult | null>("agents.files.list", { agentId }).then(
      (result) => {
        if (status.request === request) {
          if (result) {
            status.list = result;
          }
          complete({ result: status.list });
        }
      },
      (err: unknown) => {
        if (status.request === request) {
          complete({ error: formatUiError(err) });
        }
      },
    );
    return (await request.promise)?.result ?? null;
  };

  const beginCreation = (agent: GatewayAgentRow) => {
    const client = state.client;
    if (!client || !state.connected || disposed || state.pendingAgent) {
      return null;
    }
    const isCurrent = () =>
      !disposed && state.client === client && state.connected && state.pendingAgent === agent;
    const clear = () => {
      if (state.pendingAgent === agent) {
        state.pendingAgent = undefined;
        publish();
      }
    };
    state.pendingAgent = agent;
    publish();
    return {
      isCurrent,
      clear,
    };
  };

  const stopGateway = gateway.subscribe((snapshot) => {
    const hadList = state.agentsList !== null;
    const clientChanged = state.client !== snapshot.client;
    const nextPresentationKey = gatewayPresentationScope(gateway).key;
    const identityChanged = clientChanged || presentationKey !== nextPresentationKey;
    presentationKey = nextPresentationKey;
    const connected = snapshot.phase === "connected";
    const connectionChanged = identityChanged || state.connected !== connected;
    const accessLost = connected && !hasOperatorSelfReadAccess(snapshot.hello?.auth ?? null);
    const filesAccessLost =
      connected && files.size > 0 && !hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    state.client = snapshot.client;
    state.connected = connected;
    if ((connectionChanged && (identityChanged || !connected)) || accessLost) {
      pendingDeletions = new Set();
      if (!connected && state.pendingAgent && creationAttempts.has(state.pendingAgent.id)) {
        showToast({
          severity: "error",
          message: t("agentChip.creationUncertain"),
          durationMs: 12_000,
        });
      }
      state.pendingAgent = undefined;
      state.recentlyCreatedAgentId = undefined;
      retireAgentsRequest();
      retireFileRequests();
      if (identityChanged || accessLost) {
        files.clear();
        state.agentsList = null;
        state.agentsError = null;
        listRead = null;
      }
    }
    if (filesAccessLost) {
      retireFileRequests();
      files.clear();
    }
    if (connectionChanged || accessLost || filesAccessLost) {
      publish();
      if (connectionChanged && connected && !accessLost) {
        const nextClient = state.client;
        const previousRead = listRead;
        const refresh = () => {
          if (
            !agentsRequest &&
            previousRead === listRead &&
            (hadList || (identityChanged && listeners.size > 0))
          ) {
            void loadList(true);
          }
          if (!identityChanged) {
            for (const [agentId, status] of files) {
              if (status.list && !status.request) {
                void loadFiles(agentId, true);
              }
            }
          }
        };
        const reply = nextClient && pendingReconnectReply(nextClient);
        if (reply) {
          void reply.then((resume) => {
            if (
              resume &&
              state.client === nextClient &&
              state.connected &&
              !disposed &&
              presentationKey === nextPresentationKey &&
              hasOperatorSelfReadAccess(gateway.snapshot.hello?.auth ?? null)
            ) {
              refresh();
            }
          });
        } else {
          refresh();
        }
      }
    }
  });

  return {
    get state() {
      return state;
    },
    get listRead() {
      return listRead;
    },
    ensureList: () => loadList(false),
    refreshList: () => loadList(true),
    isDeleting: (agentId: string) => pendingDeletions.has(agentId),
    updateDeletions(change: (pending: Set<string>) => boolean) {
      if (disposed || !change(pendingDeletions)) {
        return false;
      }
      publish();
      return true;
    },
    beginCreation,
    async create(
      name: string,
      onStarted?: (agentId: string) => void,
      identity?: { avatar?: string | null; accessPreset?: AgentCreationAttempt["accessPreset"] },
    ): Promise<AgentCreationResult | null> {
      const client = state.client;
      if (!client || !state.connected || disposed || state.pendingAgent) {
        return null;
      }
      const previous = [...creationAttempts.values()].find(
        (entry) =>
          entry.gatewayUrl === client.gatewayUrl &&
          entry.name === name &&
          entry.avatar === (identity?.avatar || undefined) &&
          entry.accessPreset === identity?.accessPreset,
      );
      const attempt = previous ?? {
        gatewayUrl: client.gatewayUrl,
        agentId: `bot-${crypto.randomUUID()}`,
        name,
        ...(identity?.avatar ? { avatar: identity.avatar } : {}),
        ...(identity?.accessPreset ? { accessPreset: identity.accessPreset } : {}),
      };
      const { agentId } = attempt;
      const pending = beginCreation({ id: agentId, name: attempt.name });
      if (!pending) {
        return null;
      }
      try {
        onStarted?.(agentId);
        const { createAgentInRoster, completeAgentCreation } = await retryControlUiImport(
          () => import("./creation-recovery.runtime.ts"),
        );
        const created = await createAgentInRoster(
          state,
          () => loadList(false),
          { client, attempt, previous: Boolean(previous), attempts: creationAttempts },
          pending.isCurrent,
        );
        if (created) {
          completeAgentCreation(state, pending, { id: created.agentId, name: created.name });
        }
        return created;
      } finally {
        pending.clear();
      }
    },
    files(agentId: string | null | undefined): AgentFilesStatus {
      const normalized = normalizeOptionalString(agentId);
      return normalized
        ? (files.get(normalized) ?? emptyAgentFilesStatus())
        : emptyAgentFilesStatus();
    },
    invalidateFiles(agentIds: readonly (string | null | undefined)[]) {
      let changed = false;
      for (const agentId of normalizeUniqueTrimmedStringList(agentIds)) {
        const status = files.get(agentId);
        if (status) {
          status.request?.resolve(null);
          status.request = null;
          files.delete(agentId);
          changed = true;
        }
      }
      if (changed) {
        publish();
      }
    },
    ensureFiles: (agentId: string) => loadFiles(agentId, false),
    refreshFiles: (agentId: string) => loadFiles(agentId, true),
    recordFile({ agentId, file }: AgentsFilesGetResult) {
      const status = fileStatus(agentId);
      if (!status.list) {
        void loadFiles(agentId, true);
        return;
      }
      const entry = { ...file };
      delete entry.content;
      const entries = status.list.files;
      status.list = {
        ...status.list,
        files: entries.some((existing) => existing.name === entry.name)
          ? entries.map((existing) => (existing.name === entry.name ? entry : existing))
          : [...entries, entry],
      };
      status.request?.resolve({ result: status.list });
      status.request = null;
      status.read = null;
      publish();
    },
    subscribe(listener: (state: AgentCapabilityState) => void) {
      return registerListener(listeners, listener);
    },
    dispose() {
      disposed = true;
      stopGateway();
      listeners.clear();
      retireFileRequests();
      files.clear();
      creationAttempts.clear();
      pendingDeletions.clear();
      retireAgentsRequest();
    },
  };
}
