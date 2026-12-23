import { createMemo, createSignal, For, Loading, refresh, Show } from "solid-js";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import {
  SettingsLoadingSkeleton,
  SettingsRow,
  SettingsSection,
} from "../../components/solid/settings-ui.tsx";
import { createChannelCapability } from "../../lib/channels/index.ts";
import type { ChannelGatewayClient, ReefReview } from "../../lib/channels/state.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import {
  findUiSessionRow,
  openPreferredApplicationSession,
} from "../../lib/sessions/route-navigation.ts";

type Friend = { peer: string; chat?: { key: string; agentId: string; shared: boolean } };
type Invite = { link: string; expires: number };
type InviteError = { error: "handle" | "recipient" | "relay" | "upgrade" | "invalid" };

export function ReefFriends(props: {
  client: ChannelGatewayClient;
  refreshed: number | null;
  reviews?: ReefReview[];
}) {
  const app = useApplication();
  const arrival = projectOwner(
    app.router,
    (router) => new URLSearchParams(router.getState().location.search).get("reefInvite") ?? "",
    Object.is,
  );
  const hash = projectOwner(app.router, (router) => router.getState().location.hash, Object.is);
  const [input, setInput] = createSignal(() => arrival.read());
  const [invite, setInvite] = createSignal<Invite>();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const handle = /^@?[a-z0-9][a-z0-9_-]{0,62}$/i;
  const from = createMemo(() => {
    const url = URL.parse(input().trim());
    if (!url || url.pathname !== "/invite") {
      return "";
    }
    const peer = new URLSearchParams(url.hash.slice(1)).get("from");
    return peer && handle.test(peer) ? peer : "";
  });
  const refreshed = createMemo(() => props.refreshed);
  const friends = createMemo(() => {
    refreshed();
    return props.client.request<Friend[]>("reef.friends.list", {}).catch(() => null);
  });

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError(t("channels.reef.failed"));
    } finally {
      setBusy(false);
    }
  }

  function clearInvite() {
    change("");
    const location = app.router.getState().location;
    const params = new URLSearchParams(location.search);
    if (params.has("reefInvite")) {
      params.delete("reefInvite");
      void app.router.navigate(
        "channels",
        app,
        { history: "replace" },
        {
          ...location,
          search: params.size ? "?" + params.toString() : "",
        },
      );
    }
  }

  async function submit() {
    const value = input().trim();
    const result = from()
      ? await props.client.request<{ peer: string } | InviteError>("reef.invite.accept", {
          link: value,
        })
      : await props.client.request<Invite | InviteError>("reef.invite.create", { peer: value });
    if ("error" in result) {
      setError(t(`channels.reef.${result.error}`));
    } else if ("link" in result) {
      setInvite(result);
    } else {
      clearInvite();
      await refresh(friends);
    }
  }

  async function open(friend: Friend) {
    const { chat } = friend;
    if (!chat) {
      return;
    }
    const location = app.router.getState().location;
    const key =
      chat.shared || findUiSessionRow(app, chat.key, chat.agentId)
        ? chat.key
        : await app.sessions.create({
            key: chat.key,
            agentId: chat.agentId,
            displayName: `@${friend.peer} · Reef`,
          });
    if (!key) {
      setError(t("channels.reef.chatFailed"));
    } else if (
      app.gateway.snapshot.client === props.client &&
      app.router.getState().location === location
    ) {
      openPreferredApplicationSession(app, key, chat.agentId);
    }
  }

  async function decide(review: ReefReview, approved: boolean) {
    const channels = app.acquireChannels(createChannelCapability);
    if (channels.state.client === props.client) {
      const decided = await channels.decideReefReview(review.id, approved);
      if (!decided && channels.state.client === props.client) {
        setError(t("channels.reef.alreadyHandled"));
      }
    }
  }

  function change(value: string) {
    setInput(value);
    setInvite(undefined);
    setError("");
  }

  return (
    <SettingsSection title={t("channels.reef.title")}>
      <For each={props.reviews} keyed={(review) => review.id}>
        {(review) => {
          const id = createMemo(() => review().id);
          const target = () => `channelsPage.reefReviews.${id()}`;
          const selected = createMemo(() => hash.read() === "#" + target());
          const message = createMemo(async () => {
            if (!selected()) {
              return undefined;
            }
            const result = await props.client
              .request<{ text?: string }>("reef.reviews.get", {
                id: id(),
                preview: true,
              })
              .catch(() => null);
            return result?.text;
          });
          return (
            <div id={target()}>
              <Loading fallback={<SettingsLoadingSkeleton rows={1} />}>
                <SettingsRow
                  info
                  stackedOnNarrow
                  title={t(
                    review().direction === "inbound"
                      ? "attention.reefInbound"
                      : "attention.reefOutbound",
                    { peer: review().peer },
                  )}
                  description={
                    selected() && (
                      <>
                        <Show
                          when={message()}
                          fallback={
                            <button
                              type="button"
                              class="btn btn--sm"
                              onClick={() => void refresh(message)}
                            >
                              {t("channels.reef.reloadMessage")}
                            </button>
                          }
                        >
                          {(text) => (
                            <span class="reef-review-text" dir="auto">
                              {text()}
                            </span>
                          )}
                        </Show>
                        {review().reason}
                        <Show when={review().direction === "outbound"}>
                          {" "}
                          {t("channels.reef.reviewOnly")}
                        </Show>
                      </>
                    )
                  }
                  control={
                    <Show
                      when={selected()}
                      fallback={
                        <button
                          type="button"
                          class="btn btn--sm"
                          onClick={() =>
                            void app.router.navigate(
                              "channels",
                              app,
                              { history: "replace" },
                              {
                                ...app.router.getState().location,
                                hash: "#" + target(),
                              },
                            )
                          }
                        >
                          {t("channels.reef.viewMessage")}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="btn btn--sm"
                        disabled={busy()}
                        onClick={() => void perform(() => decide(review(), false))}
                      >
                        {t("channels.reef.deny")}
                      </button>
                      <button
                        type="button"
                        class="btn btn--sm primary"
                        disabled={busy() || !message()}
                        onClick={() => void perform(() => decide(review(), true))}
                      >
                        {t("channels.pairing.approve")}
                      </button>
                    </Show>
                  }
                />
              </Loading>
            </div>
          );
        }}
      </For>
      <SettingsRow
        info
        stackedOnNarrow
        title={from() ? t("channels.reef.from", { peer: from() }) : t("channels.reef.input")}
        description={from() ? t("channels.reef.permission") : undefined}
        control={
          <>
            <Show
              when={!from()}
              fallback={
                <button type="button" class="btn btn--sm" disabled={busy()} onClick={clearInvite}>
                  {t("common.cancel")}
                </button>
              }
            >
              <input
                class="settings-input"
                type="text"
                aria-label={t("channels.reef.input")}
                spellcheck="false"
                autocomplete="off"
                value={input()}
                disabled={busy()}
                onInput={(event) => change(event.currentTarget.value)}
              />
            </Show>
            <button
              type="button"
              class="btn btn--sm primary"
              disabled={busy() || !input().trim()}
              onClick={() => void perform(submit)}
            >
              {t(
                busy()
                  ? "common.loading"
                  : from()
                    ? "channels.reef.accept"
                    : "channels.reef.invite",
              )}
            </button>
          </>
        }
      />
      <Show when={error()}>
        <InlineAlert tone="danger" role="alert">
          {error()}
        </InlineAlert>
      </Show>
      <Show when={invite()}>
        {(link) => (
          <SettingsRow
            info
            title={t("channels.reef.share", { peer: input().trim().replace(/^@/, "") })}
            description={t("channels.reef.expires", {
              time: new Date(link().expires * 1000).toLocaleTimeString([], {
                hour: "numeric",
                minute: "2-digit",
              }),
            })}
            control={<CopyButton text={link().link} idleLabel={t("channels.reef.copy")} />}
          />
        )}
      </Show>
      <Loading>
        <Show when={friends() === null}>
          <InlineAlert tone="warning">{t("channels.reef.failed")}</InlineAlert>
        </Show>
        <For each={friends() ?? []} keyed={(friend) => friend.peer}>
          {(friend) => (
            <SettingsRow
              info
              title={
                friend().chat
                  ? `@${friend().peer}`
                  : t("channels.reef.waiting", { peer: friend().peer })
              }
              control={
                friend().chat && (
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={busy()}
                    onClick={() => void perform(() => open(friend()))}
                  >
                    {t("channels.reef.open")}
                  </button>
                )
              }
            />
          )}
        </For>
      </Loading>
    </SettingsSection>
  );
}
