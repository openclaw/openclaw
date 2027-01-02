import type { ApplicationContext } from "../../app/context.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { openDialog } from "../../components/openclaw-id/open-dialog.ts";
import { redactToolDetail } from "../../lib/browser-redact.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { openOwnerInboxAction } from "../../lib/openclaw-id/open-browser-approval.ts";
import { normalizeSessionKeyForUiComparison } from "../../lib/sessions/session-key.ts";
import { accessPageHref, type AccessParams } from "./access-location.ts";
import { accessSearch } from "./access-params.ts";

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
  readonly signal: AbortSignal;
  redact: (text: string) => string;
  pageHref: (params?: AccessParams) => string;
  navigate: (params: AccessParams, options?: { replace?: boolean }) => void;
  readonly connection: {
    readonly connected: boolean;
    readonly canAdmin: boolean;
    readonly revision?: number;
    readonly client?: object | null;
  };
  request: AccessRequest;
  bindRequest: () => AccessRequest;
  subscribe: (listener: () => void) => () => void;
  onEvent: (event: string, listener: (payload: unknown) => void) => () => void;
  reviewDevice: (operationId?: string) => Promise<void>;
  resetAccess: () => void;
  sessions: {
    readonly rows: readonly SessionRow[];
    normalizeKey: (sessionKey: string) => string;
    create: (params: {
      agentId: string;
      displayName: string;
      surface: "plugin-dock";
    }) => Promise<string | null>;
  };
  agents: {
    readonly defaultId: string | null;
    readonly selectedId: string | null;
    loadIdentities: (agentIds: readonly string[]) => void;
  };
  config: {
    readonly canPatch: boolean;
    patch: (
      build: (
        base: Readonly<Record<string, unknown>>,
      ) => { raw: Record<string, unknown> } | { error: string },
      note: string,
    ) => Promise<{ saved: true } | { saved: false; error?: string }>;
  };
  dock: {
    openSession: (params: {
      sessionKey: string;
      agentId: string;
      label: string;
      context: { page: string };
    }) => void;
  };
};

const dockActivation = {};

export function createAccessHost(context: ApplicationContext, signal: AbortSignal): AccessHost {
  const gateway = context.gateway;
  return {
    signal,
    redact: redactToolDetail,
    pageHref: (params = {}) => accessPageHref(context.basePath) + accessSearch(params),
    navigate: (params, options) => {
      const target = { search: accessSearch(params) };
      if (options?.replace) {
        context.replace("access", target);
      } else {
        context.navigate("access", target);
      }
    },
    get connection() {
      const snapshot = gateway.snapshot;
      return {
        connected: snapshot.phase === "connected",
        revision: gateway.connectionRevision,
        client: snapshot.client,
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
      const revision = gateway.connectionRevision;
      return async (method, params = {}) => {
        if (
          !client ||
          signal.aborted ||
          gateway.snapshot.client !== client ||
          revision !== gateway.connectionRevision
        ) {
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
    reviewDevice: async (operationId) => {
      const revision = gateway.connectionRevision;
      await openOwnerInboxAction(
        context,
        {
          kind: "openClawIdBrowserApproval",
          enrollment: true,
          operationId,
          remote: false,
          label: "",
        },
        () => !signal.aborted && revision === gateway.connectionRevision,
      );
    },
    resetAccess: () => {
      const client = gateway.snapshot.client;
      const revision = gateway.connectionRevision;
      openDialog(async () => {
        const { showResetDialog } = await retryControlUiImport(
          () => import("../../components/openclaw-id/reset-dialog.tsx"),
        );
        if (client && !signal.aborted && revision === gateway.connectionRevision) {
          await showResetDialog({ client, gateway, revision });
        }
      });
    },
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
      loadIdentities: (agentIds) => void context.agentIdentity.ensure(agentIds),
    },
    config: {
      get canPatch() {
        return canCallGatewayMethod(gateway.snapshot, "config.patch", "operator.admin");
      },
      patch: async (build, note) => {
        const runtimeConfig = context.runtimeConfig;
        await runtimeConfig.ensureLoaded();
        const patched = await runtimeConfig.patchFromSnapshot((base) => {
          const built = build(base);
          return "error" in built ? built : { options: { raw: built.raw, note } };
        });
        return patched
          ? { saved: true }
          : { saved: false, error: runtimeConfig.state.lastError ?? undefined };
      },
    },
    dock: {
      openSession: (params) => context.assistantDock.openSession(params, dockActivation),
    },
  };
}
