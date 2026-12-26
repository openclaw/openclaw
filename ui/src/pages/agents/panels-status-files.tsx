import type { JSX } from "@solidjs/web";
import { createMemo, Errored, For, isPending, Loading, Show } from "solid-js";
import type { ChannelAccountSnapshot, ChannelsStatusSnapshot } from "../../api/types.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RefreshButton } from "../../components/solid/refresh-button.tsx";
import {
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
} from "../../components/solid/settings-ui.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import type { AgentContext } from "../../lib/agents/display.ts";
import type { AgentsPanel } from "../../lib/agents/index.ts";
import {
  resolveChannelExtras as resolveChannelExtrasFromConfig,
  type ChannelRead,
} from "../../lib/channels/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import type { AgentsPageView } from "./agents-page-state.ts";
import { renderAgentContextSection } from "./panels-overview.tsx";

registerEnglishCatalog(registerSettingsEnglish);

function resolveChannelEntries(snapshot: ChannelsStatusSnapshot | null) {
  if (!snapshot) {
    return [];
  }
  const ids = new Set([
    ...(snapshot.channelOrder ?? []),
    ...(snapshot.channelMeta ?? []).map((entry) => entry.id),
    ...Object.keys(snapshot.channelAccounts ?? {}),
  ]);
  return Array.from(ids, (id) => ({
    id,
    label:
      snapshot.channelMeta?.find((entry) => entry.id === id)?.label ||
      (snapshot.channelLabels?.[id] ?? id),
    unavailable: snapshot.partial && !snapshot.channelAccounts?.[id],
    accounts: snapshot.channelAccounts?.[id] ?? [],
  }));
}

const CHANNEL_EXTRA_FIELDS = ["groupPolicy", "streamMode", "dmPolicy"] as const;

function summarizeChannelAccounts(accounts: ChannelAccountSnapshot[]) {
  let connected = 0;
  let configured = 0;
  let enabled = 0;
  for (const account of accounts) {
    const probeOk =
      account.probe && typeof account.probe === "object" && "ok" in account.probe
        ? Boolean(account.probe.ok)
        : false;
    if (account.connected ?? account.running ?? probeOk) {
      connected += 1;
    }
    if (account.configured) {
      configured += 1;
    }
    if (account.enabled) {
      enabled += 1;
    }
  }
  return {
    total: accounts.length,
    connected,
    configured,
    enabled,
  };
}

function ChannelReadBoundary(props: {
  read: ChannelRead | null;
  retainedError: string | null;
  children: (pending: boolean, error: string | null) => JSX.Element;
}) {
  return (
    <Show when={props.read} keyed fallback={props.children(false, props.retainedError)}>
      {(receipt) => {
        const complete = createMemo(async () => {
          const error = await receipt.completion;
          if (error) {
            throw new Error(error);
          }
          return null;
        });
        return (
          <Errored fallback={(error) => props.children(false, formatUiError(error()))}>
            <Loading fallback={props.children(true, props.retainedError)}>
              {props.children(
                isPending(() => complete()),
                complete(),
              )}
            </Loading>
          </Errored>
        );
      }}
    </Show>
  );
}

export function AgentChannels(
  params: AgentsPageView["channels"] & {
    context: AgentContext;
    configForm: Record<string, unknown> | null;
    readState: AgentsPageView["readChannels"];
    onSelectPanel: (panel: AgentsPanel) => void;
  },
) {
  const entries = createMemo(() => resolveChannelEntries(params.readState().channelsSnapshot));
  return (
    <>
      {renderAgentContextSection(
        params.context,
        t("agents.context.configurationSubtitle"),
        params.onSelectPanel,
      )}
      <ChannelReadBoundary
        read={params.readState().channelsRead}
        retainedError={params.readState().channelsError}
      >
        {(pending, error) =>
          error ? (
            <InlineAlert tone="danger" class="agent-channel-read-error">
              {error}
            </InlineAlert>
          ) : !params.readState().channelsSnapshot ? (
            <InlineAlert tone="info">
              {t(pending ? "common.loading" : "agents.channels.loadHint")}
            </InlineAlert>
          ) : undefined
        }
      </ChannelReadBoundary>
      {params.readState().channelsSnapshot?.partial ? (
        <InlineAlert tone="warning">{t("channels.hub.partialSnapshot")}</InlineAlert>
      ) : undefined}
      <SettingsSection
        title={t("agents.channels.title")}
        description={t("agents.channels.subtitle")}
        actions={
          <ChannelReadBoundary
            read={params.readState().channelsRead}
            retainedError={params.readState().channelsError}
          >
            {(pending) => (
              <RefreshButton
                label={t("common.refresh")}
                busy={pending}
                onClick={params.onRefresh}
              />
            )}
          </ChannelReadBoundary>
        }
      >
        <For
          each={entries()}
          keyed={(entry) => entry.id}
          fallback={
            <Show
              when={
                params.readState().channelsSnapshot !== null &&
                !params.readState().channelsSnapshot?.partial
              }
            >
              <SettingsEmpty message={t("agents.channels.empty")} />
            </Show>
          }
        >
          {(entry) => {
            const summary = createMemo(() => summarizeChannelAccounts(entry().accounts));
            const status = () =>
              summary().total
                ? t("agents.channels.connectedCount", {
                    connected: String(summary().connected),
                    total: String(summary().total),
                  })
                : t("agents.channels.noAccounts");
            const configLabel = () =>
              summary().configured
                ? t("agents.channels.configuredCount", { count: String(summary().configured) })
                : t("agents.channels.notConfigured");
            const enabled = () =>
              summary().total
                ? t("agents.channels.enabledCount", { count: String(summary().enabled) })
                : t("common.disabled");
            const extras = createMemo(() =>
              resolveChannelExtrasFromConfig({
                configForm: params.configForm,
                channelId: entry().id,
                fields: CHANNEL_EXTRA_FIELDS,
              }),
            );
            const metaParts = () => [
              entry().id,
              ...(entry().unavailable ? [] : [configLabel(), enabled()]),
              ...extras().map((extra) => `${extra.label}: ${extra.value}`),
            ];
            return (
              <SettingsRow
                info
                title={entry().label}
                description={metaParts().join(" · ")}
                control={
                  <>
                    {!entry().unavailable && summary().configured === 0 ? (
                      <a
                        class="settings-row__value"
                        href="https://docs.openclaw.ai/channels"
                        target="_blank"
                        rel="noopener"
                      >
                        {t("agents.channels.setupGuide")}
                      </a>
                    ) : undefined}
                    <SettingsStatus
                      kind={summary().connected > 0 ? "ok" : summary().total ? "warn" : "muted"}
                      label={entry().unavailable ? t("common.unknown") : status()}
                    />
                  </>
                }
              />
            );
          }}
        </For>
      </SettingsSection>
    </>
  );
}
