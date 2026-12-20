import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { ApplicationGateway } from "../../../app/context-types.ts";
import { BROWSER_PANEL_TOGGLE_EVENT } from "../../../components/panel-toggle-contract.ts";
import { registerBrowserEnglish } from "../../../i18n/locales/en-browser.ts";
import { latestBrowserTabCards } from "../../../lib/chat/browser-tab-preview.ts";
import { resolveGatewayReadRetryDelayMs } from "../../../lib/gateway-availability.ts";
import { createPageRequestDelay } from "../../../lib/page-request.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { ChatActionCard } from "./chat-action-card.tsx";

registerEnglishCatalog(registerBrowserEnglish);

type SignIn = { id: string; site?: string; canSubmit: boolean };

export default function ChatBrowserSignIn(props: { chat: ChatProps; sessionKey: string }) {
  const source = useApplication().gateway;
  const gateway = projectGateway(source);
  const scope = createMemo(
    () => {
      const { client, hello } = gateway.read().snapshot;
      return client && props.sessionKey ? { client, hello, sessionKey: props.sessionKey } : null;
    },
    {
      equals: (a, b) =>
        a?.client === b?.client && a?.hello === b?.hello && a?.sessionKey === b?.sessionKey,
    },
  );
  return (
    <Show when={scope()} keyed>
      {(session) => (
        <BrowserSignIn
          client={session.client}
          source={source}
          sessionKey={session.sessionKey}
          recover={latestBrowserTabCards(props.chat.messages, props.chat.toolMessages).size > 0}
        />
      )}
    </Show>
  );
}

export function BrowserSignIn(props: {
  client: GatewayBrowserClient;
  source: ApplicationGateway;
  sessionKey: string;
  recover: boolean;
}) {
  const [pending, setPending] = createSignal<SignIn | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  let revision = 0;

  const request = (
    method: "GET" | "POST" | "DELETE",
    id?: string,
    credentials?: { username: string; password: string },
  ) =>
    props.client.request<{
      login?: { id: string } | null;
      site?: string;
      canSubmit?: boolean;
      pendingLoginId?: string;
    }>("browser.request", {
      method,
      path: credentials ? "/login/form" : method === "POST" ? "/login/view" : "/login",
      tabScope: { sessionKey: props.sessionKey },
      ...(method === "GET" && { query: { card: true } }),
      ...(id && { body: { id, ...credentials } }),
    });

  const current = (version: number) =>
    version === revision &&
    props.source.snapshot.client === props.client &&
    props.source.snapshot.phase === "connected";

  function display(id: string | null, site?: string, canSubmit = false) {
    revision++;
    setBusy(false);
    setError("");
    setPending(id ? { id, site, canSubmit } : null);
  }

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
      display(id && !ignored.has(id) ? id : null, response.site, response.canSubmit === true);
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

  onSettled(() => {
    const stop = props.source.subscribeEvents(({ event, payload }) => {
      if (typeof payload !== "string") {
        return;
      }
      if (
        event === "plugin.browser.login_requested" &&
        areUiSessionKeysEquivalent(payload, props.sessionKey)
      ) {
        void read();
      } else if (
        event === "plugin.browser.login_view_changed" &&
        areUiSessionKeysEquivalent(payload, props.sessionKey)
      ) {
        const login = pending();
        if (login) {
          setPending({ ...login, canSubmit: false });
        }
      } else if (event === "plugin.browser.login_ended") {
        ended?.add(payload);
        if (pending()?.id === payload) {
          display(null);
        }
      }
    });
    return () => {
      revision++;
      stop();
    };
  });

  async function act(cancel: boolean, form?: HTMLFormElement) {
    const login = pending();
    const version = revision;
    if (!login || busy() || !current(version) || (form && !login.canSubmit)) {
      return;
    }
    let credentials: { username: string; password: string } | undefined;
    if (form) {
      const fields = Array.from(form.elements).filter(
        (el): el is HTMLInputElement => el instanceof HTMLInputElement,
      );
      const username = fields[0]?.value ?? "";
      const password = fields[1]?.value ?? "";
      form.reset();
      if (!username || !password) {
        return;
      }
      credentials = { username, password };
    }
    setBusy(true);
    setError("");
    try {
      await request(cancel ? "DELETE" : "POST", login.id, credentials);
      if (current(version)) {
        if (cancel || credentials) {
          display(null);
        } else {
          window.dispatchEvent(
            new CustomEvent(BROWSER_PANEL_TOGGLE_EVENT, {
              detail: { open: true, sessionKey: props.sessionKey },
            }),
          );
        }
      }
    } catch {
      if (current(version)) {
        if (credentials) {
          setPending({ ...login, canSubmit: false });
        } else {
          setError(t(cancel ? "browser.signInNotifyFailed" : "browser.signInViewFailed"));
        }
      }
    } finally {
      form?.reset();
      if (current(version)) {
        setBusy(false);
      }
    }
  }

  return (
    <>
      <Show when={props.recover} keyed>
        {(_eligible) => {
          onSettled(() => {
            if (!pending() && !ended) {
              void read();
            }
          });
          return null;
        }}
      </Show>
      <Show when={pending()} keyed>
        {(login) => (
          <ChatActionCard
            icon="lock"
            title={login.site ? t("browser.signInTo", { site: login.site }) : t("browser.signIn")}
            subtitle={error()}
            inline={!login.canSubmit}
          >
            <form
              class="chat-sign-in"
              autocomplete="off"
              onSubmit={(event) => {
                event.preventDefault();
                void act(false, login.canSubmit ? event.currentTarget : undefined);
              }}
            >
              <Show when={login.canSubmit}>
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
                <Show when={login.canSubmit}>
                  <button
                    type="button"
                    class="btn btn--sm btn--ghost"
                    disabled={busy()}
                    onClick={() => void act(false)}
                  >
                    {t("browser.signInInstead")}
                  </button>
                </Show>
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={busy()}
                  onClick={() => void act(true)}
                >
                  {t("browser.signInSkip")}
                </button>
                <button type="submit" class="btn primary btn--sm" disabled={busy()}>
                  {t(login.canSubmit ? "browser.signIn" : "browser.signInOpen")}
                </button>
              </div>
            </form>
          </ChatActionCard>
        )}
      </Show>
    </>
  );
}
