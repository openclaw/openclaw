import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";
import {
  advanceOpeningEntry,
  discardOpeningEntry,
  openingOutboxDecision,
  readOpeningEntry,
  subscribeOpeningEntry,
  subscribeOpeningFeedback,
  type OpeningAuthority,
  type OpeningEntry,
} from "./chat-opening-outbox.ts";

export type OpeningOutboxViewProps = {
  key: string;
  authority?: OpeningAuthority;
  readAuthority(): OpeningAuthority | undefined;
};

export function OpeningOutboxView(props: { outbox: OpeningOutboxViewProps }) {
  const [row, setRow] = createSignal<OpeningEntry | undefined>(undefined);
  const [error, setError] = createSignal(false);
  const [feedback, setFeedback] = createSignal<{ key: string; message: string }>();
  const [busy, setBusy] = createSignal(false);
  let refreshCurrent = () => {};
  const run = async (entry: OpeningEntry, outbox: OpeningOutboxViewProps, explicit: boolean) => {
    const hello = outbox.readAuthority()?.hello;
    setBusy(true);
    setError(false);
    try {
      await advanceOpeningEntry(entry, outbox.readAuthority, explicit);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
      if (props.outbox.readAuthority()?.hello !== hello) {
        refreshCurrent();
      }
    }
  };
  let release = () => {};
  onCleanup(() => release());
  createEffect(
    () => ({ key: props.outbox.key, authority: props.outbox.authority }),
    ({ key }) => {
      release();
      let current = true;
      const refresh = () => {
        void readOpeningEntry(key).then(
          (entry) => {
            if (!current) {
              return;
            }
            setRow(entry);
            const outbox = props.outbox;
            const authority = outbox.readAuthority();
            if (
              entry &&
              !busy() &&
              authority &&
              openingOutboxDecision(entry, authority, false) !== "hold"
            ) {
              void run(entry, outbox, false);
            }
          },
          () => current && setError(true),
        );
      };
      refreshCurrent = refresh;
      const unsubscribe = subscribeOpeningEntry(key, () => {
        setFeedback(undefined);
        refresh();
      });
      const unsubscribeFeedback = subscribeOpeningFeedback(key, (message) =>
        setFeedback({ key, message }),
      );
      release = () => {
        current = false;
        unsubscribe();
        unsubscribeFeedback();
      };
      refresh();
    },
  );
  return (
    <>
      <Show when={feedback()?.key === props.outbox.key ? feedback()?.message : undefined}>
        <span role="status">{feedback()?.message}</span>
      </Show>
      <Show when={row()?.key === props.outbox.key ? row() : undefined}>
        {(entry) => (
          <div class="session-chat__queue">
            <span role="status">
              {busy()
                ? t("chat.openingOutbox.checking")
                : error()
                  ? t("chat.openingOutbox.uncertain")
                  : entry().state === "pending"
                    ? t("chat.openingOutbox.pending")
                    : t("chat.openingOutbox.review")}
            </span>
            <Show
              when={
                !entry().binding ||
                entry().binding?.account === props.outbox.authority?.binding.account
              }
            >
              <span>{entry().message}</span>
            </Show>
            <Show
              when={
                (entry().state === "review" ||
                  entry().state === "terminal" ||
                  (entry().state === "attempted" && !props.outbox.authority?.hello)) &&
                props.outbox.authority &&
                openingOutboxDecision(entry(), props.outbox.authority!, true) === "send"
              }
            >
              <button
                type="button"
                class="btn"
                disabled={busy()}
                onClick={() => void run(entry(), props.outbox, true)}
              >
                {t("chat.openingOutbox.confirm")}
              </button>
            </Show>
            <Show
              when={
                !entry().binding ||
                entry().binding?.account === props.outbox.authority?.binding.account
              }
            >
              <button
                type="button"
                class="btn"
                disabled={busy()}
                onClick={() => {
                  void discardOpeningEntry(entry()).catch(() => setError(true));
                }}
              >
                {t("chat.openingOutbox.discard")}
              </button>
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}
