import type { ConversationListItem, ConversationListResult } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createStore } from "solid-js";
import { resolveCronDefaultDeliveryDestination } from "../../../../src/cron/delivery-config-defaults.js";
import { hasExplicitCronDeliveryTarget } from "../../../../src/cron/delivery-target-validation.js";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { invalidateStaleDeliveryRoute, normalizeCronFormState } from "../../lib/cron/form.ts";
import type { CronFormState, CronState } from "../../lib/cron/types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";

export function hasExplicitFormDelivery(form: CronFormState): boolean {
  return hasExplicitCronDeliveryTarget({
    target: form.deliveryTarget || undefined,
    channel: form.deliveryChannel,
    to: form.deliveryTo.trim(),
    accountId: form.deliveryAccountId.trim(),
    threadId: form.deliveryThreadId,
  });
}

export function requiresDirectoryReload(current: CronFormState, next: CronFormState): boolean {
  return (
    next.deliveryMode !== current.deliveryMode ||
    next.deliveryTarget !== current.deliveryTarget ||
    next.deliveryChannel !== current.deliveryChannel ||
    next.agentId !== current.agentId
  );
}

type DirectoryRoute = { mode: string; target: string; channel: string; agentId: string };

function readDirectoryRoute(cronState: CronState): DirectoryRoute {
  return {
    mode: cronState.cronForm.deliveryMode,
    target: cronState.cronForm.deliveryTarget,
    channel: cronState.cronForm.deliveryChannel.trim(),
    agentId: cronState.cronForm.agentId.trim() || cronState.cronAgentId?.trim() || "",
  };
}

function sameDirectoryRoute(read: DirectoryRoute | null, next: DirectoryRoute): boolean {
  return (
    read !== null &&
    read.mode === next.mode &&
    read.target === next.target &&
    read.channel === next.channel &&
    read.agentId === next.agentId
  );
}

type DeliveryConversationsDependencies = {
  context: () => ApplicationContext;
  resolveAgentId: (form: CronFormState) => string | undefined;
  currentCronState: () => CronState;
  canManage: () => boolean;
  captureConnection: () => GatewayConnectionScope | null;
  isCurrentConnection: (scope: GatewayConnectionScope) => boolean;
};

export function createDeliveryConversations(deps: DeliveryConversationsDependencies) {
  const [state, setState] = createStore<{
    conversations: ConversationListItem[];
    error: string | null;
  }>({ conversations: [], error: null });
  let requestId = 0;
  let editorGeneration = 0;
  let readRoute: DirectoryRoute | null = null;

  function canLinkReport(agentId: string | undefined) {
    const snapshot = deps.context().runtimeConfig.state.configSnapshot;
    const config = snapshot?.runtimeConfig ?? snapshot?.config;
    return Boolean(
      config &&
      !resolveCronDefaultDeliveryDestination({
        cronConfig: asNullableRecord(config.cron) ?? undefined,
        agentId,
        creatorProfileId: deps.context().gateway.snapshot.selfUser?.id,
      }),
    );
  }

  function resolveEditorForm(current: CronFormState, patch: Partial<CronFormState>) {
    const editing = deps.currentCronState().cronEditingJob;
    const resolved = invalidateStaleDeliveryRoute(current, patch, editing);
    const next = normalizeCronFormState({ ...current, ...resolved }, resolved);
    const leavingRecentChat =
      current.sessionTarget === "current" && next.sessionTarget !== "current";
    const pickingAgent = patch.agentId !== undefined || patch.clearAgent !== undefined;
    if (deps.currentCronState().cronCreateOpen && (pickingAgent || leavingRecentChat)) {
      const oldAgent = deps.resolveAgentId(current);
      const requestedAgent = pickingAgent
        ? (deps.resolveAgentId({ ...next, sessionKey: patch.sessionKey ?? "" }) ??
          deps.resolveAgentId(next))
        : oldAgent;
      const agentChanged = oldAgent !== requestedAgent;
      if (
        agentChanged &&
        patch.sessionTarget === undefined &&
        next.sessionTarget.startsWith("session:")
      ) {
        next.sessionTarget = "isolated";
      }
      if (current.sessionKey && patch.sessionKey === undefined) {
        const linkedReport =
          current.deliveryMode === "announce" &&
          !hasExplicitFormDelivery(current) &&
          canLinkReport(oldAgent);
        if (
          agentChanged ||
          (leavingRecentChat && (!linkedReport || next.sessionTarget === "main"))
        ) {
          next.sessionKey = "";
        }
        if (agentChanged && linkedReport && patch.deliveryMode === undefined) {
          next.deliveryMode = "none";
        }
      }
    }
    return next;
  }

  function clear() {
    requestId += 1;
    setState((draft) => {
      draft.conversations = [];
      draft.error = null;
    });
    readRoute = null;
  }

  function retireEditor() {
    editorGeneration += 1;
    clear();
  }

  function openEditor() {
    editorGeneration += 1;
    void load();
  }

  function retireExitedEditor(
    cronState: CronState,
    connectionScope: GatewayConnectionScope | null,
    generation: number,
  ) {
    if (ownedBy(cronState, connectionScope, generation)) {
      retireEditor();
    }
  }

  function afterSave(
    cronState: CronState,
    connectionScope: GatewayConnectionScope | null,
    generation: number,
    stillEditing: boolean,
  ) {
    if (!ownedBy(cronState, connectionScope, generation)) {
      return;
    }
    clear();
    if (stillEditing) {
      void load(cronState);
    } else {
      editorGeneration += 1;
    }
  }

  function reconcileRoute(
    cronState: CronState,
    connectionScope: GatewayConnectionScope | null,
    generation: number,
  ) {
    if (sameDirectoryRoute(readRoute, readDirectoryRoute(cronState))) {
      return;
    }
    afterSave(cronState, connectionScope, generation, Boolean(cronState.cronEditingJob));
  }

  function ownedBy(
    cronState: CronState,
    connectionScope: GatewayConnectionScope | null,
    generation?: number,
  ): boolean {
    return (
      deps.currentCronState() === cronState &&
      connectionScope !== null &&
      deps.isCurrentConnection(connectionScope) &&
      deps.canManage() &&
      (generation === undefined || editorGeneration === generation)
    );
  }

  async function load(cronState: CronState = deps.currentCronState()) {
    const request = ++requestId;
    setState((draft) => {
      draft.conversations = [];
      draft.error = null;
    });
    const client = cronState.client;
    const route = readDirectoryRoute(cronState);
    readRoute = route;
    const { mode, channel, agentId } = route;
    if (
      !deps.canManage() ||
      !client ||
      mode !== "announce" ||
      route.target === "owner" ||
      !agentId ||
      channel === "last"
    ) {
      return;
    }
    const connectionScope = deps.captureConnection();
    if (!connectionScope) {
      return;
    }
    const isCurrent = () => request === requestId && ownedBy(cronState, connectionScope);
    try {
      const result = await client.request<ConversationListResult>("conversations.list", {
        agentId,
        channel,
        limit: 100,
      });
      if (isCurrent()) {
        setState((draft) => {
          draft.conversations = result.conversations;
          draft.error = null;
        });
      }
    } catch (error) {
      if (isCurrent()) {
        setState((draft) => {
          draft.conversations = [];
          draft.error = t("cron.form.recipientSuggestionsUnavailable", {
            recipient: t("cron.form.to"),
            sendResults: t("cron.form.deliveryModeLabel"),
            details: formatUiError(error),
          });
        });
      }
    }
  }
  return {
    get conversations() {
      return state.conversations;
    },
    get error() {
      return state.error;
    },
    get generation() {
      return editorGeneration;
    },
    clear,
    canLinkReport,
    resolveEditorForm,
    retireEditor,
    openEditor,
    retireExitedEditor,
    afterSave,
    reconcileRoute,
    load,
  };
}
