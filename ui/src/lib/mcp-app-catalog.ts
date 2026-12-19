import { createEffect, createMemo, createSignal, createStore, onCleanup } from "solid-js";
import type {
  McpAppDiscoverResult,
  McpAppDiscoveredServer,
  McpAppExtensionTarget,
} from "../../../src/shared/mcp-app-extensions.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { pendingReconnectReply } from "../app/connection-bootstrap.ts";
import type { ApplicationContext } from "../app/context.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import { t } from "../i18n/index.ts";
import { canCallGatewayMethod } from "./gateway-methods.ts";
import { projectAgentSelection, projectGateway } from "./reactive/application.ts";
import { parseAgentSessionKey } from "./sessions/session-key.ts";

const discoveryRequests = new WeakMap<
  GatewayBrowserClient,
  Map<string, Promise<McpAppDiscoverResult>>
>();

export function createMcpAppCatalog(
  context: ApplicationContext,
  readTarget: () => McpAppExtensionTarget,
  prepareSession: () => boolean = () => false,
  background?: () => boolean,
) {
  const gateway = projectGateway(context.gateway);
  const selection = projectAgentSelection(context.agentSelection);
  const target = () => {
    const value = readTarget();
    return { ...value, agentId: parseAgentSessionKey(value.sessionKey)?.agentId ?? value.agentId };
  };
  const [state, setState] = createStore<{
    servers: McpAppDiscoveredServer[];
    onboarding: NonNullable<McpAppDiscoverResult["onboarding"]>;
  }>({ servers: [], onboarding: [] }, { shallow: true });
  const [request, setRequest] = createSignal<{ promise: Promise<void> }>();
  let generation = 0;
  let deferred = false;
  let identity = "";
  let identityClient: GatewayBrowserClient | null = null;
  let preparedSessionIdentity = "";
  let targetRequest = new AbortController();
  const available = () => {
    const snapshot = gateway.read().snapshot;
    return canCallGatewayMethod(snapshot, "mcp.app.discover", "operator.write");
  };
  const discoveryIdentity = createMemo(() => {
    gateway.read();
    selection.read();
    const value = target();
    return JSON.stringify([
      gatewayPresentationScope(context.gateway).key,
      value.agentId,
      value.sessionKey,
    ]);
  });
  const discoveryBinding = createMemo(
    () =>
      [
        discoveryIdentity(),
        gateway.read().snapshot.phase,
        gateway.read().snapshot.hello,
        gateway.read().snapshot.client,
        available(),
      ] as const,
    { equals: (a, b) => a.every((value, index) => value === b[index]) },
  );
  createEffect(discoveryBinding, ([value, phase, , client, canDiscover]) => {
    const changed = identity !== value || identityClient !== client;
    targetRequest.abort();
    targetRequest = new AbortController();
    identity = value;
    identityClient = client;
    preparedSessionIdentity = "";
    generation++;
    if (changed || (phase === "connected" && !canDiscover)) {
      setState((draft) => {
        draft.servers = [];
        draft.onboarding = [];
      });
    }
    refreshAutomatically();
  });
  const unsubscribe = context.gateway.subscribeEvents((event) => {
    if (event.event === "config.changed") {
      refreshAutomatically();
    }
  });
  onCleanup(() => {
    targetRequest.abort();
    unsubscribe();
  });

  function refreshAutomatically() {
    const client = context.gateway.snapshot.client;
    const reply = client && background?.() && pendingReconnectReply(client);
    if (!reply) {
      void refresh();
      return;
    }
    deferred = true;
    const { signal } = targetRequest;
    void reply.then((resume) => {
      if (resume && !signal.aborted) {
        refreshDeferred();
      }
    });
  }

  function refreshDeferred() {
    if (deferred) {
      void refresh();
    }
  }

  function refresh() {
    deferred = false;
    const promise = discover();
    setRequest({ promise });
    return promise.catch(() => undefined);
  }

  async function discover() {
    const { signal } = targetRequest;
    const client = context.gateway.snapshot.client;
    const destination = target();
    if (
      !client ||
      context.gateway.snapshot.phase !== "connected" ||
      !available() ||
      !destination.sessionKey
    ) {
      return;
    }
    const requestGeneration = ++generation;
    const connectionGeneration = client.connectionGeneration;
    const hello = context.gateway.snapshot.hello;
    const scope = gatewayPresentationScope(context.gateway).key;
    let pending = discoveryRequests.get(client);
    if (!pending) {
      pending = new Map();
      discoveryRequests.set(client, pending);
    }
    const requestKey = JSON.stringify([
      scope,
      connectionGeneration,
      destination.agentId,
      destination.sessionKey,
    ]);
    const current = () =>
      !signal.aborted &&
      requestGeneration === generation &&
      client === context.gateway.snapshot.client &&
      client.connectionGeneration === connectionGeneration &&
      context.gateway.snapshot.phase === "connected" &&
      hello === context.gateway.snapshot.hello &&
      scope === gatewayPresentationScope(context.gateway).key &&
      JSON.stringify(destination) === JSON.stringify(target());
    try {
      if (prepareSession() && preparedSessionIdentity !== identity) {
        const sessionTarget = { key: destination.sessionKey, agentId: destination.agentId };
        const described = await context.sessions.describe(sessionTarget);
        if (!current()) {
          return;
        }
        if (!described.session) {
          const session = await context.sessions.createResult(sessionTarget, {
            reconciliation: "background",
            signal,
          });
          if (!current()) {
            return;
          }
          if (!session) {
            throw new Error(context.sessions.state.error ?? t("mcpApp.errors.sessionUnavailable"));
          }
          pending.delete(requestKey);
        }
        preparedSessionIdentity = identity;
      }
      let discoveryRequest = pending.get(requestKey);
      if (!discoveryRequest) {
        discoveryRequest = client.request<McpAppDiscoverResult>("mcp.app.discover", destination);
        const release = () => {
          if (pending.get(requestKey) === discoveryRequest) {
            pending.delete(requestKey);
          }
        };
        void discoveryRequest.then(release, release);
        pending.set(requestKey, discoveryRequest);
      }
      const result = await discoveryRequest;
      if (current()) {
        setState((draft) => {
          draft.servers = result.servers;
          draft.onboarding = result.onboarding ?? [];
        });
      }
    } catch (error) {
      if (current()) {
        throw error;
      }
    }
  }
  const snapshot = () => {
    const servers = state.servers;
    const onboarding = state.onboarding;
    return discoveryIdentity() === identity && gateway.read().snapshot.client === identityClient
      ? { servers, onboarding }
      : { servers: [], onboarding: [] };
  };
  return {
    target,
    snapshot,
    request,
    available,
    visible: () =>
      available() ||
      (gateway.read().snapshot.phase !== "connected" &&
        (state.servers.length > 0 || state.onboarding.length > 0)),
    refresh,
    refreshDeferred,
  };
}
