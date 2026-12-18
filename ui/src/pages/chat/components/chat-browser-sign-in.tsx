import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { createSignal, onSettled, Show, untrack } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { ApplicationGateway } from "../../../app/context-types.ts";
import { BROWSER_PANEL_TOGGLE_EVENT } from "../../../components/panel-toggle-contract.ts";
import { registerBrowserEnglish } from "../../../i18n/locales/en-browser.ts";
import { resolveGatewayReadRetryDelayMs } from "../../../lib/gateway-availability.ts";
import { createPageRequestDelay } from "../../../lib/page-request.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import { ChatActionCard } from "./chat-action-card.tsx";

registerEnglishCatalog(registerBrowserEnglish);

type SignIn = { id: string; closed: boolean; site?: string; publicKey?: string };

async function encryptFields(form: HTMLFormElement, id: string, modulus: string) {
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", e: "AQAB", n: modulus },
    { name: "RSA-OAEP", hash: "SHA-256" },
    false,
    ["encrypt"],
  );
  const encoder = new TextEncoder();
  const fields = Array.from(form.elements).filter(
    (el): el is HTMLInputElement => el instanceof HTMLInputElement,
  );
  return Promise.all(
    fields.map(async (input, i) => {
      const ciphertext = await crypto.subtle.encrypt(
        { name: "RSA-OAEP", label: encoder.encode(id + ":" + i) },
        key,
        encoder.encode(input.value),
      );
      return btoa(String.fromCharCode(...new Uint8Array(ciphertext)));
    }),
  );
}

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
  const [pending, setPending] = createSignal<SignIn | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [sending, setSending] = createSignal(false);
  let revision = 0;
  const request = (method: "GET" | "POST" | "DELETE", id?: string) =>
    client.request<{
      login?: { id: string } | null;
      site?: string;
      publicKey?: string;
      pendingLoginId?: string;
      pendingCancellationId?: string;
    }>("browser.request", {
      method,
      path: method === "POST" ? "/login/view" : "/login",
      tabScope: { sessionKey },
      ...(method === "GET" && { query: { card: true } }),
      ...(id && { body: { id } }),
    });

  const current = (version: number) =>
    version === revision &&
    source.snapshot.client === client &&
    source.snapshot.phase === "connected";

  function display(id: string | null, closed = false, site?: string, publicKey?: string) {
    revision++;
    setBusy(false);
    setError("");
    setSending(false);
    setPending(
      id
        ? { id, closed, site, publicKey: globalThis.crypto?.subtle ? publicKey : undefined }
        : null,
    );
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
          display(id && !ignored.has(id) ? id : null, false, response.site, response.publicKey);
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
        (event === "plugin.browser.login_requested" ||
          event === "plugin.browser.login_view_changed") &&
        areUiSessionKeysEquivalent(payload, sessionKey)
      ) {
        if (event === "plugin.browser.login_view_changed") {
          const login = untrack(pending);
          if (login) {
            setPending({ ...login, publicKey: undefined });
          }
        } else {
          void read();
        }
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

  async function submit(form: HTMLFormElement, login: SignIn) {
    const version = revision;
    if (!current(version) || busy() || !login.publicKey || login !== pending()) {
      return;
    }
    setBusy(true);
    setSending(true);
    setError("");
    try {
      const answers = await encryptFields(form, login.id, login.publicKey);
      form.reset();
      if (!current(version) || login !== pending()) {
        return;
      }
      await client.request("browser.request", {
        method: "POST",
        path: "/login/form",
        tabScope: { sessionKey },
        body: { id: login.id, answers },
      });
      if (current(version)) {
        display(null);
      }
    } catch {
      if (current(version)) {
        setPending({ ...login, publicKey: undefined });
        setError(t("browser.signInCheck"));
      }
    } finally {
      form.reset();
      if (current(version)) {
        setBusy(false);
        setSending(false);
      }
    }
  }

  return (
    <Show when={pending()} keyed>
      {(login) => (
        <ChatActionCard
          icon="lock"
          title={
            login.closed
              ? t("browser.signInNotifyFailed")
              : login.site
                ? t("browser.signInTo", { site: login.site })
                : t("browser.signIn")
          }
          subtitle={error()}
        >
          <form
            class="chat-sign-in"
            autocomplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(event.currentTarget, login);
            }}
          >
            <Show when={login.publicKey}>
              <label class="field">
                <span>{t("browser.signInUsername")}</span>
                <input
                  type="text"
                  required
                  autocomplete="off"
                  autocapitalize="none"
                  spellcheck="false"
                  disabled={busy()}
                />
              </label>
              <label class="field">
                <span>{t("browser.signInPassword")}</span>
                <input type="password" required autocomplete="off" disabled={busy()} />
              </label>
            </Show>
            <div class="filters">
              <button
                type="button"
                class="btn btn--sm"
                disabled={busy()}
                onClick={() => void act(true)}
              >
                {t(login.closed ? "common.retry" : "browser.signInSkip")}
              </button>
              <Show when={login.publicKey}>
                <button type="submit" class="btn primary btn--sm" disabled={busy()}>
                  {t(sending() ? "browser.signingIn" : "browser.signIn")}
                </button>
              </Show>
            </div>
            <Show when={!login.closed}>
              <button
                type="button"
                class="btn btn--sm"
                disabled={busy()}
                onClick={() => void act(false)}
              >
                {t(login.publicKey ? "browser.signInInstead" : "browser.signInOpen")}
              </button>
            </Show>
          </form>
        </ChatActionCard>
      )}
    </Show>
  );
}
