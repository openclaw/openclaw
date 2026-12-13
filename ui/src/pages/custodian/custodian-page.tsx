import type { SystemChangesListResult } from "@openclaw/gateway-protocol";
import { Portal } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  Errored,
  isPending,
  latest,
  lazy,
  Loading,
  onSettled,
  Show,
} from "solid-js";
import { type ShellLayoutOwner, shellLayoutOwnerForHost } from "../../app/shell-layout-owner.ts";
import "../../components/openclaw-mascot.tsx";
import type { SidebarAttentionElementAttributes } from "../../components/sidebar-attention-element.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { LazyViewError } from "../../components/solid/lazy-view-error.tsx";
import "../../components/tooltip.ts";
import {
  channelSnapshotHasActiveChannel,
  createChannelCapability,
} from "../../lib/channels/index.ts";
import { canCallGatewayMethod, canPresentGatewayMethod } from "../../lib/gateway-methods.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectChannels } from "../../lib/reactive/domain-capabilities.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import "../../styles/custodian.css";
import { createCustodianActions } from "./custodian-actions.ts";
import { CustodianChangeHistory, type HistorySnapshot } from "./custodian-history.tsx";
import { CustodianChannelOnboardingNudge } from "./custodian-nudge.tsx";
import { custodianSessionStore, type CustodianSessionStore } from "./custodian-session-store.ts";
import { CustodianSurface } from "./custodian-surface.tsx";
import type { CustodianRouteData } from "./route.tsx";

type Props = { onboarding: boolean; newAgentIntent: boolean; store: CustodianSessionStore };
const SidebarAttention = lazy(() => import("../../components/sidebar-attention.tsx"), {
  export: "SidebarAttention",
});
const propertyReceipts = new WeakMap<HTMLElement, (key: keyof Props) => void>();
function CustodianPageContent(props: Props, host: SolidBridgeElement<Props>) {
  const context = useApplication();
  const channelCapability = context.acquireChannels(createChannelCapability);
  const gateway = projectGateway(context.gateway);
  const channels = projectChannels(channelCapability);
  const store = projectOwner(host.store, (source) => source);
  const presentation = createCustodianActions(() => host.store);
  const historyAvailable = createMemo(() =>
    canPresentGatewayMethod(gateway.read().snapshot, "openclaw.changes.list", "operator.admin"),
  );
  const historyCanLoad = createMemo(
    () => historyAvailable() && gateway.read().snapshot.phase === "connected",
  );
  const historyConnection = createMemo(
    () => [gateway.read().snapshot.client, historyAvailable()] as const,
    { equals: (previous, next) => previous.every((value, index) => value === next[index]) },
  );
  const historyOwner = createMemo<{
    connection: ReturnType<typeof historyConnection>;
    busy: boolean;
    snapshot: HistorySnapshot;
  }>(() => ({
    connection: historyConnection(),
    busy: false,
    snapshot: { entries: [], nextCursor: null, error: null, loaded: false },
  }));
  // A transient transport loss retains the same client and its last admitted presentation.
  const [historyOpen, setHistoryOpen] = createSignal(() => {
    historyConnection();
    return false;
  });
  const [historyRead, setHistoryRead] = createSignal<{
    snapshot: HistorySnapshot;
    loading: "reset" | "more" | null;
  }>(() => ({ snapshot: historyOwner().snapshot, loading: null }));
  // Setup mode keeps its row for Exit setup, so History stays beside it.
  const [shellLayout, setShellLayout] = createSignal<ShellLayoutOwner>();
  const topbarSlot = createMemo(() =>
    !props.onboarding ? shellLayout()?.headerActionsSlot() : undefined,
  );
  function toggleHistory() {
    const open = !historyOpen();
    setHistoryOpen(open);
    if (open && !historyOwner().busy) {
      loadHistory(true);
    }
  }
  let disposed = false;
  function refreshChannelInventory() {
    const state = channelCapability.state;
    if (
      host.onboarding &&
      !host.store.channelOnboardingNudgeClosed &&
      state.connected &&
      !state.channelsSnapshot &&
      !state.channelsLoading &&
      !state.channelsError
    ) {
      void channelCapability.refresh(false);
    }
  }
  onSettled(() => {
    setShellLayout(() => shellLayoutOwnerForHost(host));
    propertyReceipts.set(host, (key) => {
      presentation.retire();
      if (key === "store") {
        store.replaceSource(host.store);
        void host.store.refreshTranscriptIfIdle();
      }
      refreshChannelInventory();
    });
    store.replaceSource(host.store);
    // Setup and channel receipts admit missing onboarding inventory before another refresh.
    const subscriptions = [store, channels].map((source) =>
      source.subscribe(refreshChannelInventory),
    );
    void host.store.refreshTranscriptIfIdle();
    refreshChannelInventory();
    return () => {
      disposed = true;
      propertyReceipts.delete(host);
      subscriptions.forEach((stop) => stop());
    };
  });
  useGatewayPage({
    getGateway: () => context.gateway,
    onSnapshot: ({ initial, becameConnected }) => {
      if (
        !initial &&
        becameConnected &&
        props.onboarding &&
        !props.store.channelOnboardingNudgeClosed
      ) {
        void channelCapability.refresh(false);
      }
    },
  });

  function loadHistory(reset: boolean) {
    const owner = historyOwner();
    const client = owner.connection[0];
    const cursor = reset ? undefined : (owner.snapshot.nextCursor ?? undefined);
    const snapshot = context.gateway.snapshot;
    if (
      !client ||
      snapshot.client !== client ||
      !canCallGatewayMethod(snapshot, "openclaw.changes.list", "operator.admin") ||
      owner.busy ||
      (!reset && !cursor)
    ) {
      return;
    }
    owner.busy = true;
    setHistoryRead({ snapshot: owner.snapshot, loading: reset ? "reset" : "more" });
    void client
      .request<SystemChangesListResult>("openclaw.changes.list", {
        limit: 50,
        ...(cursor ? { beforeCursor: cursor } : {}),
      })
      .catch(() => null)
      .then((result) => {
        if (disposed || historyOwner() !== owner || context.gateway.snapshot.client !== client) {
          return;
        }
        owner.busy = false;
        owner.snapshot = {
          ...owner.snapshot,
          loaded: true,
          error: result ? null : t("custodian.history.requestFailed"),
          ...(result
            ? {
                entries: reset ? result.entries : [...owner.snapshot.entries, ...result.entries],
                nextCursor: result.nextCursor ?? null,
              }
            : {}),
        };
        setHistoryRead({ snapshot: owner.snapshot, loading: null });
      });
  }
  const channelResult = createMemo(() => {
    const state = channels.read();
    const receipt = state.channelsRead;
    const snapshot = state.channelsSnapshot;
    const completion = receipt?.completion ?? Promise.resolve(state.channelsError);
    return completion.then((error) => ({
      error,
      snapshot: receipt ? state.channelsSnapshot : snapshot,
    }));
  });
  const channelSnapshot = createMemo(() => {
    const result = latest(channelResult);
    if (result.error) {
      throw new Error(result.error);
    }
    return result.snapshot;
  });
  const channelError = (retrying: boolean, retry: () => void) => (
    <CustodianChannelOnboardingNudge
      error
      retrying={retrying}
      onAction={retry}
      onDismiss={() => props.store.dismissChannelOnboardingNudge()}
    />
  );
  const PendingChannelInventory = () => (
    <Show when={channels.read().channelsError}>{channelError(true, () => {})}</Show>
  );
  const ChannelOnboarding = () => (
    <Show
      when={
        props.onboarding && !store.read().channelOnboardingNudgeClosed && channels.read().connected
      }
    >
      <Loading fallback={<PendingChannelInventory />}>
        {/* Retained errors must not hide the pending reconnect or retry state. */}
        <Show when={!isPending(channelResult)} fallback={<PendingChannelInventory />}>
          <Errored
            fallback={(_error, reset) =>
              channelError(false, () => {
                void channelCapability.refresh(false);
                reset();
              })
            }
          >
            <Show
              when={
                channelSnapshot() !== null &&
                channelSnapshot()?.partial !== true &&
                !channelSnapshotHasActiveChannel(channelSnapshot())
              }
            >
              <CustodianChannelOnboardingNudge
                error={false}
                retrying={false}
                onAction={() => props.store.openChannelsFromOnboarding()}
                onDismiss={() => props.store.dismissChannelOnboardingNudge()}
              />
            </Show>
          </Errored>
        </Show>
      </Loading>
    </Show>
  );
  return (
    <section
      class={[
        "custodian custodian--page",
        {
          "custodian--setup-required": store.read().setupRequired,
          "custodian--actions-in-topbar": topbarSlot() !== undefined,
        },
      ]}
    >
      <header
        class={[
          "custodian__header custodian__column",
          { "custodian__header--minimal": props.onboarding },
        ]}
      >
        <Show when={!props.onboarding}>
          <div class="custodian__identity">
            <div class="custodian__mark" aria-hidden="true">
              <openclaw-mascot mood={store.read().sending ? "thinking" : "idle"} prop:size={38} />
            </div>
            <div>
              <h1>{t("custodian.title")}</h1>
              <p>{t("custodian.subtitleCaretaker")}</p>
            </div>
          </div>
        </Show>
        <div class="custodian__header-actions">
          <Show when={props.onboarding}>
            <Errored
              fallback={(error, reset) => <LazyViewError error={error()} onRetry={reset} inline />}
            >
              <Loading
                fallback={
                  <span
                    class="sidebar-issues-button"
                    aria-hidden="true"
                    style={{ visibility: "hidden" }}
                  />
                }
              >
                <SidebarAttention />
              </Loading>
            </Errored>
          </Show>
          <Show when={historyAvailable() && !topbarSlot()}>
            <button
              class="btn btn--ghost custodian__history-toggle"
              type="button"
              aria-expanded={historyOpen() ? "true" : "false"}
              disabled={!historyOpen() && !historyCanLoad()}
              onClick={toggleHistory}
            >
              {t("custodian.history.button")}
            </button>
          </Show>
          <Show when={props.onboarding}>
            <button class="btn btn--ghost" type="button" onClick={() => props.store.exitSetup()}>
              {t("custodian.exitSetup")}
            </button>
          </Show>
        </div>
      </header>
      <Show when={historyAvailable() ? topbarSlot() : undefined}>
        {(slot) => (
          <Portal mount={slot()}>
            <openclaw-tooltip prop:content={t("custodian.history.button")}>
              <button
                class="custodian__history-toggle custodian__history-toggle--topbar"
                type="button"
                aria-label={t("custodian.history.button")}
                aria-expanded={historyOpen() ? "true" : "false"}
                disabled={!historyOpen() && !historyCanLoad()}
                onClick={toggleHistory}
              >
                <Icon name="history" />
              </button>
            </openclaw-tooltip>
          </Portal>
        )}
      </Show>
      <CustodianSurface
        class="custodian__column"
        store={props.store}
        actions={presentation.actions}
        onboarding={props.onboarding}
        newAgentIntent={props.newAgentIntent}
        channelOnboardingContent={<ChannelOnboarding />}
        historyContent={
          <Show when={historyOpen() && historyAvailable()}>
            <CustodianChangeHistory
              snapshot={historyRead().snapshot}
              loading={historyRead().loading}
              canLoad={historyCanLoad()}
              onLoad={loadHistory}
            />
          </Show>
        }
      />
    </section>
  );
}

export const CustodianPage = defineSolidBridge<Props>(
  "openclaw-custodian-page",
  CustodianPageContent,
  {
    properties: {
      onboarding: { default: false, attribute: false },
      newAgentIntent: { default: false, attribute: false },
      store: { default: custodianSessionStore, attribute: false },
    },
    propertyChanged: (host, key) => {
      propertyReceipts.get(host)?.(key);
    },
  },
);

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-custodian-page": SolidBridgeElement<Props>;
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-sidebar-attention": SidebarAttentionElementAttributes;
    }
  }
}

export function CustodianRoute(props: { data?: CustodianRouteData }) {
  return (
    <Show when={props.data}>
      {(data) => (
        <CustodianPage
          onboarding={data().onboarding}
          newAgentIntent={data().intent === "new-agent"}
        />
      )}
    </Show>
  );
}
