import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { ApplicationGateway } from "../../../app/context-types.ts";
import { showConfirmDialog } from "../../../components/confirm-dialog.ts";
import { BROWSER_PANEL_TOGGLE_EVENT } from "../../../components/panel-toggle-contract.ts";
import { registerBrowserEnglish } from "../../../i18n/locales/en-browser.ts";
import { resolveGatewayReadRetryDelayMs } from "../../../lib/gateway-availability.ts";
import { createPageRequestDelay } from "../../../lib/page-request.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import { ChatActionCard } from "./chat-action-card.tsx";

registerEnglishCatalog(registerBrowserEnglish);

export function BrowserSignIn(props: {
  client: GatewayBrowserClient;
  source: ApplicationGateway;
  sessionKey: string;
}) {
  const { client, source, sessionKey } = untrack(() => ({
    client: props.client,
    source: props.source,
    sessionKey: props.sessionKey,
  }));
  const [pending, setPending] = createSignal<{ id: string; closed: boolean } | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let revision = 0;
  const request = (method: "GET" | "POST" | "DELETE", id?: string) =>
    client.request<{
      login?: { id: string } | null;
      pendingLoginId?: string;
      pendingCancellationId?: string;
    }>("browser.request", {
      method,
      path: method === "POST" ? "/login/view" : "/login",
      tabScope: { sessionKey },
      ...(id && { body: { id } }),
    });

  const current = (version: number) =>
    version === revision &&
    source.snapshot.client === client &&
    source.snapshot.phase === "connected";

  function display(id: string | null, closed = false) {
    revision++;
    setBusy(false);
    setError("");
    setPending(id ? { id, closed } : null);
  }

  onSettled(() => {
    let ended: Set<string> | undefined;
    async function read() {
      const version = ++revision;
      const ignored = new Set<string>();
      ended = ignored;
      try {
        const response = await request("GET").catch(async (err: unknown) => {
          if (!current(version) || (err instanceof GatewayProtocolRequestError && !err.retryable)) {
            return undefined;
          }
          await createPageRequestDelay(resolveGatewayReadRetryDelayMs(err)).ready;
          return current(version) ? request("GET") : undefined;
        });
        if (!current(version) || !response) {
          return;
        }
        const id = response.pendingLoginId ?? response.login?.id;
        const closed = response.pendingCancellationId;
        if (closed && !ignored.has(closed)) {
          try {
            await request("DELETE", closed);
          } catch {
            if (current(version) && !ignored.has(closed)) {
              display(closed, true);
            }
            return;
          }
        }
        if (current(version)) {
          display(id && !ignored.has(id) ? id : null);
        }
      } catch {
        if (version === revision) {
          display(null);
        }
      } finally {
        if (ended === ignored) {
          ended = undefined;
        }
      }
    }
    const stop = source.subscribeEvents(({ event, payload }) => {
      if (typeof payload !== "string") {
        return;
      }
      if (
        event === "plugin.browser.login_requested" &&
        areUiSessionKeysEquivalent(payload, sessionKey)
      ) {
        void read();
      } else if (event === "plugin.browser.login_ended") {
        ended?.add(payload);
        if (untrack(pending)?.id === payload) {
          display(null);
        }
      }
    });
    void read();
    return () => {
      revision++;
      stop();
    };
  });

  async function act(cancel: boolean) {
    const login = pending();
    if (!login || busy()) {
      return;
    }
    const version = revision;
    setBusy(true);
    try {
      if (
        cancel &&
        !login.closed &&
        !(await showConfirmDialog({
          title: t("browser.cancelSignInTitle"),
          message: t("browser.cancelSignInMessage"),
          confirmLabel: t("browser.cancelSignIn"),
          cancelLabel: t("browser.keepSigningIn"),
          canConfirm: () => current(version),
        }))
      ) {
        return;
      }
      if (!current(version)) {
        return;
      }
      await request(cancel ? "DELETE" : "POST", login.id);
      if (current(version)) {
        if (cancel) {
          display(null);
        } else {
          setError("");
          window.dispatchEvent(
            new CustomEvent(BROWSER_PANEL_TOGGLE_EVENT, { detail: { open: true, sessionKey } }),
          );
        }
      }
    } catch {
      if (current(version)) {
        setError(t(cancel ? "browser.signInNotifyFailed" : "browser.signInViewFailed"));
      }
    } finally {
      if (current(version)) {
        setBusy(false);
      }
    }
  }

  return (
    <Show when={pending()}>
      <ChatActionCard
        icon="lock"
        title={t(pending()?.closed ? "browser.signInNotifyFailed" : "browser.signInInTab")}
        subtitle={pending()?.closed ? undefined : error()}
        inline
      >
        <Show when={!pending()?.closed}>
          <button
            type="button"
            class="btn btn--sm"
            disabled={busy()}
            onClick={() => void act(true)}
          >
            {t("common.cancel")}
          </button>
        </Show>
        <button
          type="button"
          class="btn primary btn--sm"
          disabled={busy()}
          onClick={() => void act(pending()?.closed === true)}
        >
          {t(pending()?.closed ? "common.retry" : "browser.signInOpen")}
        </button>
      </ChatActionCard>
    </Show>
  );
}
