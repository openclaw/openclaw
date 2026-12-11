// The Control UI owners the Access page uses, scoped to one mounted page.
import type { ApplicationContext } from "../../app/context.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { redactToolDetail } from "../../lib/browser-redact.ts";
import { normalizeSessionKeyForUiComparison } from "../../lib/sessions/session-key.ts";
import { accessPageHref, type AccessParams } from "./access-location.ts";

type SessionRow = {
  key: string;
  derivedTitle?: string;
  displayName?: string;
  label?: string;
};

export type AccessRequest = <T = unknown>(
  method: string,
  params?: Record<string, unknown>,
) => Promise<T>;

export type AccessHost = {
  /** Aborted when the page unmounts. */
  readonly signal: AbortSignal;
  redact: (text: string) => string;
  pageHref: (params?: AccessParams) => string;
  readonly connection: { readonly connected: boolean; readonly canAdmin: boolean };
  request: AccessRequest;
  /** Requests bound to the current connection; they refuse once it or the page ends. */
  bindRequest: () => AccessRequest;
  /** Called on every Gateway connection change. */
  subscribe: (listener: () => void) => () => void;
  onEvent: (event: string, listener: (payload: unknown) => void) => () => void;
  sessions: {
    readonly rows: readonly SessionRow[];
    normalizeKey: (sessionKey: string) => string;
    create: (params: {
      agentId: string;
      displayName: string;
      surface: "plugin-dock";
    }) => Promise<string | null>;
  };
  agents: { readonly defaultId: string | null; readonly selectedId: string | null };
  dock: {
    openSession: (params: {
      sessionKey: string;
      agentId: string;
      label: string;
      context: { page: string };
    }) => void;
  };
};

// The dock keeps one conversation per opener; every Access page shares this one.
const dockActivation = {};

export function createAccessHost(context: ApplicationContext, signal: AbortSignal): AccessHost {
  const gateway = context.gateway;
  return {
    signal,
    redact: redactToolDetail,
    pageHref: (params) => accessPageHref(context.basePath, params),
    get connection() {
      const snapshot = gateway.snapshot;
      return {
        connected: snapshot.phase === "connected",
        canAdmin: readGatewayOperatorAccess(snapshot).canAdmin,
      };
    },
    request: async (method, params = {}) => {
      const client = gateway.snapshot.client;
      if (!client) {
        throw new Error("Not connected to the Gateway.");
      }
      return await client.request(method, params);
    },
    bindRequest: () => {
      const client = gateway.snapshot.client;
      return async (method, params = {}) => {
        if (!client || signal.aborted || gateway.snapshot.client !== client) {
          throw new Error("The Gateway connection changed. Review access and try again.");
        }
        return await client.request(method, params);
      };
    },
    subscribe: (listener) => gateway.subscribe(listener),
    onEvent: (event, listener) =>
      gateway.subscribeEvents((frame) => {
        if (frame.event === event) {
          listener(frame.payload);
        }
      }),
    sessions: {
      get rows() {
        return context.sessions.state.result?.sessions ?? [];
      },
      normalizeKey: normalizeSessionKeyForUiComparison,
      create: (params) => context.sessions.create(params, { signal }),
    },
    agents: {
      get defaultId() {
        return context.agents.state.agentsList?.defaultId ?? null;
      },
      get selectedId() {
        return context.agentSelection.state.selectedId;
      },
    },
    dock: {
      openSession: (params) => context.assistantDock.openSession(params, dockActivation),
    },
  };
}
