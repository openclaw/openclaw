import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, For, onSettled, Show } from "solid-js";
import { SettingsRow, SettingsStatus } from "../../components/solid/settings-ui.tsx";
import { projectCallbackOwner } from "../../lib/reactive/callback-owner.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ChannelAccountsState, channelAccountKey } from "./channel-accounts-state.ts";

export function ChannelAccounts() {
  const context = useApplication();
  const { owner: state, view } = projectCallbackOwner(
    (publish) => new ChannelAccountsState(publish),
    (owner) => owner,
  );
  onSettled(() => {
    const stop = context.gateway.subscribe((snapshot) => state.sync(snapshot));
    const stopEvents = context.gateway.subscribeEvents((event) => {
      if (
        event.event === "sessions.changed" &&
        asOptionalRecord(event.payload)?.reason === "profile-identity" &&
        !state.busy
      ) {
        void state.load();
      }
    });
    state.sync(context.gateway.snapshot);
    return () => {
      stop();
      stopEvents();
      state.dispose();
    };
  });
  const accounts = createMemo(() => view.read().accounts);
  const channelCounts = createMemo(() => {
    const counts = new Map<string, number>();
    for (const { channelId } of accounts()) {
      counts.set(channelId, (counts.get(channelId) ?? 0) + 1);
    }
    return counts;
  });
  const accountTitle = (label: string, channelId: string, accountId: string) =>
    (channelCounts().get(channelId) ?? 0) > 1 ? `${label} · ${accountId}` : label;
  return (
    <>
      <SettingsRow
        setting="profile.channelAccounts"
        title={t("profilePage.channelAccounts.title")}
        description={t("profilePage.channelAccounts.description")}
        control={
          <Show when={!view.read().loading && accounts().length === 0}>
            <SettingsStatus kind="muted" label={t("profilePage.channelAccounts.none")} />
          </Show>
        }
      />
      <Show when={accounts().length > 0}>
        <div class="settings-subrows">
          <For each={accounts()} keyed={channelAccountKey}>
            {(account) => {
              const key = () => channelAccountKey(account());
              const pending = () =>
                view.read().pending?.key === key() ? view.read().pending : null;
              return (
                <SettingsRow
                  info
                  title={accountTitle(account().label, account().channelId, account().accountId)}
                  stackedOnNarrow
                  description={
                    account().senderIds.length ? (
                      <span class="settings-row__meta">
                        <SettingsStatus kind="ok" label={t("profilePage.channelAccounts.linked")} />
                        <span class="identity-account">{account().senderIds.join(", ")}</span>
                      </span>
                    ) : (
                      <Show
                        when={pending()}
                        fallback={
                          <SettingsStatus
                            kind="muted"
                            label={t("profilePage.channelAccounts.notConnected")}
                          />
                        }
                      >
                        {(code) => (
                          <span class="profile-channel-code">
                            {t("profilePage.channelAccounts.sendCode", {
                              expires: new Date(code().expiresAt).toLocaleTimeString([], {
                                hour: "numeric",
                                minute: "2-digit",
                              }),
                            })}
                            <code class="profile-channel-code__value">link {code().code}</code>
                          </span>
                        )}
                      </Show>
                    )
                  }
                  control={
                    <Show
                      when={account().senderIds.length}
                      fallback={
                        <Show
                          when={pending()}
                          fallback={
                            <button
                              class="btn btn--sm"
                              disabled={!view.read().available || Boolean(view.read().busy)}
                              aria-label={t("profilePage.channelAccounts.connectLabel", {
                                channel: account().label,
                              })}
                              onClick={() => void state.mutate("code", account())}
                            >
                              {t("profilePage.channelAccounts.connect")}
                            </button>
                          }
                        >
                          <button
                            class="btn btn--sm"
                            disabled={Boolean(view.read().busy)}
                            onClick={() => void state.mutate("disconnect", account())}
                          >
                            {t("common.cancel")}
                          </button>
                        </Show>
                      }
                    >
                      <button
                        class="btn btn--sm"
                        disabled={!view.read().available || Boolean(view.read().busy)}
                        aria-label={t("profilePage.channelAccounts.removeLabel", {
                          channel: account().label,
                        })}
                        onClick={() => void state.mutate("disconnect", account())}
                      >
                        {t("profilePage.channelAccounts.remove")}
                      </button>
                    </Show>
                  }
                />
              );
            }}
          </For>
        </div>
      </Show>
      <Show when={view.read().error}>
        {(error) => (
          <div class="settings-row identity-error" role="alert" data-settings-info>
            <span class="settings-row__desc">{error()}</span>
            <div class="settings-row__control">
              <button class="btn btn--sm" onClick={() => void state.load()}>
                {t("common.retry")}
              </button>
            </div>
          </div>
        )}
      </Show>
    </>
  );
}
