import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  ChannelsPairingApproveParams,
  ChannelsPairingDismissParams,
} from "../../../../packages/gateway-protocol/src/schema/channel-pairing.js";
import { registerListener } from "../../../../src/shared/listeners.js";
import { roleScopesAllow } from "../../../../src/shared/operator-scope-compat.ts";
import type { GatewayBrowserClient, GatewayEventListener } from "../../api/gateway.ts";
import type {
  ChannelAccountSnapshot,
  ChannelsPairingApproveResult,
  ChannelsPairingListResult,
  ChannelsStatusSnapshot,
} from "../../api/types.ts";
import type { ApplicationGatewayPhase } from "../../app/gateway.ts";
import { t } from "../../i18n/index.ts";
import { SettingsDrafts, settingsDraftFor } from "../config/settings-drafts.ts";
import { formatUiError } from "../format-error.ts";
import {
  formatMissingOperatorReadScopeMessage,
  isMissingOperatorReadScopeError,
} from "../gateway-errors.ts";
import { listen } from "../reactive/listener.ts";
import { createWhatsAppLogin } from "./whatsapp-login.ts";

export type ChannelGatewayClient = Pick<GatewayBrowserClient, "request">;

type ChannelGatewaySnapshot = {
  client: ChannelGatewayClient | null;
  phase: ApplicationGatewayPhase;
  hello?: {
    auth?: { role?: string; scopes?: readonly string[] } | null;
  } | null;
};

/** One admitted read; retirement settles even when the transport never responds. */
export type ChannelRead = {
  readonly completion: Promise<string | null>;
};

export type ChannelConfigEdit = { path: Array<string | number>; value: unknown };
/** The saved value at an edited path when the edit was made; Save compares it with the file. */
export type ChannelConfigBase = { path: Array<string | number>; value: unknown };

export type ChannelsState = {
  /** Unsaved form edits per channel. They stay out of the shared config draft, so
      nothing can autosave them and another page's write cannot carry them along. */
  configEdits: SettingsDrafts<readonly ChannelConfigEdit[]>["edits"];
  /** What each edited path held when first edited, per channel. */
  configEditBases: SettingsDrafts<readonly ChannelConfigBase[]>["bases"];
  /** The Gateway those edits were made against. */
  configEditsScope: number | null;
  client: ChannelGatewayClient | null;
  connected: boolean;
  channelsLoading: boolean;
  channelsLoadingProbe?: boolean | null;
  channelsRefreshSeq?: number;
  channelsSnapshot: ChannelsStatusSnapshot | null;
  channelsRead: ChannelRead | null;
  channelsError: string | null;
  channelsLastSuccess: number | null;
  pairingLoading: boolean;
  pairingRefreshSeq: number;
  pairingSnapshot: ChannelsPairingListResult | null;
  pairingRead: ChannelRead | null;
  /** Admitted mutation failure; read failures belong to their completion receipt. */
  pairingError: string | null;
  pairingLastSuccess: number | null;
  pairingBusy: { requestId: string; action: "approve" | "dismiss" } | null;
  whatsappLoginMessage: string | null;
  whatsappLoginExpired: boolean;
  whatsappLoginQrDataUrl: string | null;
  whatsappLoginSessionKey: string | null;
  whatsappLoginConnected: boolean | null;
  whatsappBusy: boolean;
};

export type ChannelCapability = ReturnType<typeof createChannelCapability>;

export function resolveChannelAccounts(
  channelAccounts: ChannelsStatusSnapshot["channelAccounts"] | null | undefined,
  channelId: string,
): ChannelAccountSnapshot[] {
  const accounts =
    channelAccounts && Object.hasOwn(channelAccounts, channelId) && channelAccounts[channelId];
  return Array.isArray(accounts) ? accounts : [];
}

export function channelSnapshotEntryIsActive(
  snapshot: ChannelsStatusSnapshot | null,
  channelId: string,
): boolean {
  if (!snapshot) {
    return false;
  }
  const status = asRecord(
    Object.hasOwn(snapshot.channels, channelId) ? snapshot.channels[channelId] : undefined,
  );
  if (status?.configured === true || status?.running === true || status?.connected === true) {
    return true;
  }
  return resolveChannelAccounts(snapshot.channelAccounts, channelId).some(
    (account) =>
      account.configured === true || account.running === true || account.connected === true,
  );
}

/** Matches the Channels hub's definition of a transport the operator already uses. */
export function channelSnapshotHasActiveChannel(snapshot: ChannelsStatusSnapshot | null): boolean {
  if (!snapshot) {
    return false;
  }
  const channelIds = new Set([
    ...snapshot.channelOrder,
    ...Object.keys(snapshot.channels),
    ...Object.keys(snapshot.channelAccounts),
  ]);
  return [...channelIds].some((channelId) => channelSnapshotEntryIsActive(snapshot, channelId));
}

export function resolveChannelConfigValue(
  configForm: Record<string, unknown> | null | undefined,
  channelId: string,
): Record<string, unknown> | null {
  if (!configForm) {
    return null;
  }
  const channels = asRecord(configForm.channels);
  return asRecord(channels?.[channelId]) ?? asRecord(configForm[channelId]);
}

export function formatChannelExtraValue(raw: unknown): string {
  if (raw == null) {
    return t("common.na");
  }
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return t("common.na");
  }
}

export function resolveChannelExtras(params: {
  configForm: Record<string, unknown> | null | undefined;
  channelId: string;
  fields: readonly string[];
}): Array<{ label: string; value: string }> {
  const value = resolveChannelConfigValue(params.configForm, params.channelId);
  if (!value) {
    return [];
  }
  return params.fields.flatMap((field) =>
    field in value ? [{ label: field, value: formatChannelExtraValue(value[field]) }] : [],
  );
}

export function resolveChannelPairingAuthSignature(
  snapshot: Partial<ChannelGatewaySnapshot>,
): string {
  const auth = snapshot.hello?.auth;
  return JSON.stringify({
    role: auth?.role ?? null,
    scopes: auth?.scopes ? [...auth.scopes].toSorted() : null,
  });
}

function channelSnapshotAllowsScope(
  snapshot: Partial<ChannelGatewaySnapshot>,
  scope: string,
): boolean {
  const auth = snapshot.hello?.auth;
  if (!auth?.scopes) {
    return true;
  }
  return roleScopesAllow({
    role: auth.role ?? "operator",
    requestedScopes: [scope],
    allowedScopes: auth.scopes,
  });
}

export function createChannelCapability(gateway: {
  readonly snapshot: ChannelGatewaySnapshot;
  subscribe: (listener: (snapshot: ChannelGatewaySnapshot) => void) => () => void;
  subscribeEvents: (listener: GatewayEventListener) => () => void;
}) {
  const initialSnapshot = gateway.snapshot;
  const drafts = new SettingsDrafts<readonly ChannelConfigEdit[]>(() => publish());
  const state: ChannelsState = {
    get configEdits() {
      return drafts.edits;
    },
    get configEditBases() {
      return drafts.bases;
    },
    configEditsScope: null,
    client: initialSnapshot.client ?? null,
    connected: initialSnapshot.phase === "connected",
    channelsLoading: false,
    channelsLoadingProbe: null,
    channelsRefreshSeq: 0,
    channelsSnapshot: null,
    channelsRead: null,
    channelsError: null,
    channelsLastSuccess: null,
    pairingLoading: false,
    pairingRefreshSeq: 0,
    pairingSnapshot: null,
    pairingRead: null,
    pairingError: null,
    pairingLastSuccess: null,
    pairingBusy: null,
    whatsappLoginMessage: null,
    whatsappLoginExpired: false,
    whatsappLoginQrDataUrl: null,
    whatsappLoginSessionKey: null,
    whatsappLoginConnected: null,
    whatsappBusy: false,
  };
  let pairingGeneration = 0;
  let settlePairingRead: ((error: string | null) => void) | undefined;

  function invalidatePairingRefresh(): void {
    settlePairingRead?.(null);
    settlePairingRead = undefined;
    // A mutation must supersede any list that started before it; otherwise that
    // stale list can put the resolved request back until the next poll.
    state.pairingRefreshSeq += 1;
    state.pairingLoading = false;
  }

  async function loadChannelPairing(options: { duringMutation?: boolean } = {}): Promise<void> {
    const client = state.client;
    if (
      !client ||
      !state.connected ||
      state.pairingLoading ||
      (state.pairingBusy && !options.duringMutation)
    ) {
      return;
    }
    const refreshSeq = state.pairingRefreshSeq + 1;
    const isCurrent = () =>
      state.connected && state.client === client && state.pairingRefreshSeq === refreshSeq;
    state.pairingRefreshSeq = refreshSeq;
    state.pairingLoading = true;
    state.pairingError = null;
    const { promise, resolve } = Promise.withResolvers<string | null>();
    settlePairingRead = resolve;
    state.pairingRead = { completion: promise };
    let failure: string | null = null;
    try {
      const snapshot = await client.request<ChannelsPairingListResult>("channels.pairing.list", {});
      if (!isCurrent()) {
        return;
      }
      state.pairingSnapshot = snapshot;
      state.pairingLastSuccess = Date.now();
    } catch (error) {
      failure = formatUiError(error);
    } finally {
      if (isCurrent()) {
        resolve(failure);
        settlePairingRead = undefined;
        state.pairingLoading = false;
      }
    }
  }

  async function mutateChannelPairing<T>(
    requestId: string,
    action: NonNullable<ChannelsState["pairingBusy"]>["action"],
    request: (client: ChannelGatewayClient) => Promise<T>,
  ): Promise<{ result: T } | null> {
    const client = state.client;
    if (!client || !state.connected || state.pairingBusy) {
      return null;
    }
    const pairingEpoch = pairingGeneration;
    const isCurrent = () =>
      state.connected &&
      state.client === client &&
      pairingGeneration === pairingEpoch &&
      state.pairingBusy?.requestId === requestId;
    invalidatePairingRefresh();
    state.pairingBusy = { requestId, action };
    state.pairingRead = null;
    state.pairingError = null;
    try {
      const result = await request(client);
      if (!isCurrent()) {
        return null;
      }
      const pairingSnapshot = state.pairingSnapshot;
      if (pairingSnapshot?.requests.some((row) => row.requestId === requestId)) {
        state.pairingSnapshot = {
          ...pairingSnapshot,
          requests: pairingSnapshot.requests.filter((row) => row.requestId !== requestId),
        };
      }
      invalidatePairingRefresh();
      await loadChannelPairing({ duringMutation: true });
      return isCurrent() ? { result } : null;
    } catch (error) {
      if (isCurrent()) {
        state.pairingError = formatUiError(error);
      }
      return null;
    } finally {
      if (isCurrent()) {
        state.pairingBusy = null;
      }
    }
  }

  const listeners = new Set<(state: ChannelsState) => void>();
  let currentChannelReadAccess = channelSnapshotAllowsScope(gateway.snapshot, "operator.read");
  let currentPairingAuthSignature = resolveChannelPairingAuthSignature(gateway.snapshot);
  let currentWhatsAppAdminAccess = channelSnapshotAllowsScope(gateway.snapshot, "operator.admin");
  let disposed = false;
  let channelsInvalidated = false;
  let settleChannelRead: ((error: string | null) => void) | undefined;

  function retireChannelRead() {
    settleChannelRead?.(null);
    settleChannelRead = undefined;
    state.channelsRead = null;
  }

  const publish = () => {
    if (disposed) {
      return;
    }
    for (const listener of listeners) {
      listener(state);
    }
  };
  const run = async <T>(task: () => Promise<T>): Promise<T | undefined> => {
    if (disposed) {
      return undefined;
    }
    const result = task();
    publish();
    try {
      return await result;
    } finally {
      publish();
    }
  };
  async function loadChannels(probe: boolean): Promise<void> {
    const client = state.client;
    if (!client || !state.connected) {
      return;
    }
    if (state.channelsLoading && (!state.channelsLoadingProbe || probe)) {
      return;
    }
    const refreshSeq = (state.channelsRefreshSeq ?? 0) + 1;
    const isCurrent = () => state.client === client && state.channelsRefreshSeq === refreshSeq;
    state.channelsRefreshSeq = refreshSeq;
    state.channelsLoading = true;
    state.channelsLoadingProbe = probe;
    if (!probe) {
      channelsInvalidated = false;
    }
    retireChannelRead();
    const { promise, resolve } = Promise.withResolvers<string | null>();
    settleChannelRead = resolve;
    state.channelsRead = { completion: promise };
    try {
      if (!currentChannelReadAccess) {
        // The Gateway refuses channels.status without operator.read; show that denial without the call.
        const message = await formatMissingOperatorReadScopeMessage(
          "channel status",
          "missing scope: operator.read",
        );
        if (isCurrent()) {
          state.channelsSnapshot = null;
          state.channelsError = message;
        }
        return;
      }
      const res = await client.request<ChannelsStatusSnapshot | null>("channels.status", {
        probe,
        timeoutMs: 8000,
      });
      if (!isCurrent()) {
        return;
      }
      state.channelsSnapshot = res;
      state.channelsError = null;
      state.channelsLastSuccess = Date.now();
    } catch (err) {
      if (!isCurrent()) {
        return;
      }
      if (isMissingOperatorReadScopeError(err)) {
        const message = await formatMissingOperatorReadScopeMessage(
          "channel status",
          formatUiError(err),
        );
        if (!isCurrent()) {
          return;
        }
        state.channelsSnapshot = null;
        state.channelsError = message;
      } else {
        state.channelsError = formatUiError(err);
      }
    } finally {
      if (isCurrent()) {
        state.channelsLoading = false;
        state.channelsLoadingProbe = null;
        resolve(state.channelsError);
        if (channelsInvalidated) {
          await refreshChannels();
        }
      }
    }
  }
  const refreshChannels = (probe = false): Promise<void> => run(() => loadChannels(probe));
  const { retireWhatsAppRequests, ...whatsappLogin } = createWhatsAppLogin({
    state,
    run,
    refreshChannels,
    publish,
  });
  // Gateway changes retire pairing and WhatsApp epochs independently, so pairing scope changes cannot cancel logins.
  const stopGateway = gateway.subscribe((snapshot) => {
    const clientChanged = state.client !== snapshot.client;
    const connected = snapshot.phase === "connected";
    const connectionChanged = state.connected !== connected;
    const nextChannelReadAccess = connected
      ? channelSnapshotAllowsScope(snapshot, "operator.read")
      : currentChannelReadAccess;
    const channelReadAccessChanged = currentChannelReadAccess !== nextChannelReadAccess;
    currentChannelReadAccess = nextChannelReadAccess;
    const nextPairingAuthSignature = connected
      ? resolveChannelPairingAuthSignature(snapshot)
      : currentPairingAuthSignature;
    const pairingAuthChanged = currentPairingAuthSignature !== nextPairingAuthSignature;
    currentPairingAuthSignature = nextPairingAuthSignature;
    const nextWhatsAppAdminAccess = connected
      ? channelSnapshotAllowsScope(snapshot, "operator.admin")
      : currentWhatsAppAdminAccess;
    const whatsappAdminAccessChanged = currentWhatsAppAdminAccess !== nextWhatsAppAdminAccess;
    currentWhatsAppAdminAccess = nextWhatsAppAdminAccess;
    state.client = snapshot.client;
    state.connected = connected;
    if (clientChanged || connectionChanged || channelReadAccessChanged) {
      retireChannelRead();
      channelsInvalidated = false;
      state.channelsLoading = false;
      state.channelsLoadingProbe = null;
      state.channelsRefreshSeq = (state.channelsRefreshSeq ?? 0) + 1;
      state.channelsError = connected || !nextChannelReadAccess ? null : state.channelsError;
      if (clientChanged || channelReadAccessChanged) {
        state.channelsSnapshot = null;
        state.channelsLastSuccess = null;
      }
    }
    if (clientChanged || connectionChanged || whatsappAdminAccessChanged) {
      retireWhatsAppRequests();
      state.whatsappBusy = false;
      if (
        clientChanged ||
        !nextWhatsAppAdminAccess ||
        (!connected && state.whatsappLoginQrDataUrl)
      ) {
        state.whatsappLoginSessionKey = null;
        state.whatsappLoginMessage = null;
        state.whatsappLoginExpired = false;
        state.whatsappLoginQrDataUrl = null;
        state.whatsappLoginConnected = null;
      }
    }
    if (clientChanged || connectionChanged || pairingAuthChanged) {
      pairingGeneration += 1;
      if (clientChanged || pairingAuthChanged) {
        state.pairingSnapshot = null;
        state.pairingRead = null;
        state.pairingError = null;
        state.pairingLastSuccess = null;
      }
      invalidatePairingRefresh();
      state.pairingBusy = null;
    }
    publish();
  });
  let configReview: string | null = null;
  const stopBeforeUnload =
    typeof window === "undefined"
      ? undefined
      : listen(window, "beforeunload", (event) => {
          if (Object.keys(state.configEdits).length > 0) {
            event.preventDefault();
            event.returnValue = "";
          }
        });
  const stopEvents = gateway.subscribeEvents((event) => {
    if (
      event.event !== "config.changed" ||
      !state.connected ||
      !currentChannelReadAccess ||
      (!state.channelsSnapshot && !state.channelsLoading && listeners.size === 0)
    ) {
      return;
    }
    channelsInvalidated = true;
    void refreshChannels();
  });

  return {
    get state() {
      return state;
    },
    refresh: refreshChannels,
    /** Review reopens this channel on the page; a plain return shows the list instead. */
    requestConfigReview(channelId: string) {
      configReview = channelId;
      publish();
    },
    takeConfigReview() {
      const channelId = configReview;
      configReview = null;
      return channelId;
    },
    /** A different Gateway never inherits edits made against the previous one. */
    syncConfigEditsScope(scope: number) {
      if (state.configEditsScope !== scope) {
        state.configEditsScope = scope;
        if (Object.keys(state.configEdits).length > 0) {
          drafts.clear();
        }
      }
    },
    /** The first edit at a path keeps its base: later edits there never saw a newer value. */
    editConfig(channelId: string, edit: ChannelConfigEdit, base?: ChannelConfigBase) {
      const bases = settingsDraftFor(drafts.bases, channelId);
      const key = base ? JSON.stringify(base.path) : null;
      drafts.replace(
        channelId,
        [...(settingsDraftFor(drafts.edits, channelId) ?? []), edit],
        base && !bases?.some((entry) => JSON.stringify(entry.path) === key)
          ? [...(bases ?? []), base]
          : bases,
      );
    },
    replaceConfigEdits(
      channelId: string,
      edits: readonly ChannelConfigEdit[],
      bases: readonly ChannelConfigBase[],
    ) {
      drafts.replace(channelId, edits.length ? edits : undefined, edits.length ? bases : undefined);
    },
    /** Drops the edits to one field, leaving what's saved in place. */
    restoreConfigField(channelId: string, path: ChannelConfigEdit["path"]) {
      const key = JSON.stringify(path);
      const remaining = settingsDraftFor(drafts.edits, channelId)?.filter(
        (edit) => JSON.stringify(edit.path) !== key,
      );
      drafts.replace(
        channelId,
        remaining?.length ? remaining : undefined,
        settingsDraftFor(drafts.bases, channelId),
      );
    },
    discardConfigEdits(channelId: string) {
      drafts.replace(channelId);
    },
    refreshPairing: (): Promise<void> => run(() => loadChannelPairing()),
    approvePairing: (params: Extract<ChannelsPairingApproveParams, { requestId: string }>) =>
      run(() =>
        mutateChannelPairing(params.requestId, "approve", (client) =>
          client.request<ChannelsPairingApproveResult>("channels.pairing.approve", params),
        ),
      ).then((mutation) => mutation?.result ?? null),
    dismissPairing: async (params: ChannelsPairingDismissParams) =>
      Boolean(
        await run(() =>
          mutateChannelPairing(params.requestId, "dismiss", (client) =>
            client.request("channels.pairing.dismiss", params),
          ),
        ),
      ),
    ...whatsappLogin,
    subscribe: (listener: (state: ChannelsState) => void) => registerListener(listeners, listener),
    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      retireChannelRead();
      channelsInvalidated = false;
      state.channelsRefreshSeq = (state.channelsRefreshSeq ?? 0) + 1;
      retireWhatsAppRequests();
      pairingGeneration += 1;
      invalidatePairingRefresh();
      state.pairingBusy = null;
      state.whatsappBusy = false;
      stopGateway();
      stopEvents();
      stopBeforeUnload?.();
      listeners.clear();
    },
  };
}
