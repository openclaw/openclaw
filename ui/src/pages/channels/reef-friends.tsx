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
type Invite = { link: string; expires: number; to: string };
type InviteError = { error: "handle" | "recipient" | "relay" | "upgrade" | "invalid" };

export function ReefFriends(props: {
  client: ChannelGatewayClient;
  refreshed: number | null;
  reviews?: ReefReview[];
}) {
  const app = useApplication();
  const hash = projectOwner(app.router, (router) => router.getState().location.hash, Object.is);
  const arrival = createMemo(
    () => new URLSearchParams(hash.read().slice(1)).get("reefInvite") ?? "",
  );
  const [input, setInput] = createSignal(() => arrival());
  const [invite, setInvite] = createSignal<Invite | undefined>(() => {
    arrival();
    return undefined;
  });
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [failure, setFailure] = createSignal<{ message: string; text: string }>();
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
    const target = app.router.getState().location;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      if (target === app.router.getState().location) {
        setError(t("channels.reef.failed"));
      }
    } finally {
      setBusy(false);
    }
  }

  function clearInvite() {
    change("");
    const location = app.router.getState().location;
    if (arrival()) {
      void app.router.navigate("channels", app, { history: "replace" }, { ...location, hash: "" });
    }
  }

  async function submit() {
    const value = input().trim();
    const target = app.router.getState().location;
    const result = from()
      ? await props.client.request<{ peer: string } | InviteError>("reef.invite.accept", {
          link: value,
        })
      : await props.client.request<Invite | InviteError>("reef.invite.create", { peer: value });
    if (target !== app.router.getState().location || input().trim() !== value) {
      return;
    }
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

  function change(value: string) {
    setInput(value);
    setInvite(undefined);
    setError("");
  }

  return (
    <SettingsSection title={t("channels.reef.title")}>
      <Show when={failure()?.text}>
        {(text) => (
          <InlineAlert tone="danger" title={text()} onDismiss={() => setFailure(undefined)}>
            {failure()?.message}
          </InlineAlert>
        )}
      </Show>
      <For each={props.reviews} keyed={(review) => review.id}>
        {(review) => {
          const [reviewError, setReviewError] = createSignal("");
          const id = createMemo(() => review().id);
          const target = () => `channelsPage.reefReviews.${id()}`;
          const selected = createMemo(() => hash.read() === "#" + target());
          const preview = createMemo(async () => {
            if (!selected()) {
              return undefined;
            }
            return props.client
              .request<{ status: string; text?: string }>("reef.reviews.get", {
                id: id(),
                preview: true,
              })
              .catch(() => null);
          });
          const closed = () => {
            const result = preview();
            return result && result.status !== "pending";
          };
          async function decide(approved: boolean) {
            const channels = app.acquireChannels(createChannelCapability);
            if (channels.state.client !== props.client) {
              return;
            }
            const text = preview()?.text ?? `@${review().peer}`;
            setReviewError("");
            const result = await channels.decideReefReview(id(), approved);
            if (!result || channels.state.client !== props.client) {
              return;
            }
            if (result.error && !result.decided) {
              setReviewError(result.error);
            } else if (result.error || !result.decided) {
              setFailure({ text, message: result.error ?? t("channels.reef.alreadyHandled") });
            }
          }
          return (
            <div id={target()}>
              <Loading fallback={<SettingsLoadingSkeleton rows={1} />}>
                <Show
                  when={!closed()}
                  fallback={
                    <InlineAlert tone="info">{t("channels.reef.alreadyHandled")}</InlineAlert>
                  }
                >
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
                          {preview()?.text ? (
                            <span class="reef-review-text" dir="auto">
                              {preview()?.text}
                            </span>
                          ) : preview() && review().direction === "outbound" ? (
                            <span class="reef-review-text">{t("channels.reef.unavailable")}</span>
                          ) : (
                            <button
                              type="button"
                              class="btn btn--sm"
                              onClick={() => void refresh(preview)}
                            >
                              {t("channels.reef.reloadMessage")}
                            </button>
                          )}
                          <span>{review().reason}</span>
                          <Show when={reviewError()}>
                            <span class="reef-review-error" role="alert">
                              {reviewError()}
                            </span>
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
                            onClick={() => app.navigate("channels", { hash: "#" + target() })}
                          >
                            {t("channels.reef.viewMessage")}
                          </button>
                        }
                      >
                        <button
                          type="button"
                          class="btn btn--sm"
                          disabled={busy()}
                          onClick={() => void perform(() => decide(false))}
                        >
                          {t("channels.reef.deny")}
                        </button>
                        <button
                          type="button"
                          class="btn btn--sm primary"
                          disabled={busy() || !preview()?.text}
                          onClick={() => void perform(() => decide(true))}
                        >
                          {t("channels.pairing.approve")}
                        </button>
                      </Show>
                    }
                  />
                </Show>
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
            title={t("channels.reef.share", { peer: link().to })}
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
