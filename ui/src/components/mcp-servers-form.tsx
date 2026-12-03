import { createSignal, Errored, For, Loading, Show } from "solid-js";
import type {
  McpAuthStatusResult,
  SecretStoreEntry,
} from "../../../packages/gateway-protocol/src/index.js";
import { hasOperatorReadAccess } from "../app/operator-access.ts";
import { registerMcpEnglish } from "../i18n/locales/en-mcp.ts";
import type { McpServerTransport } from "../lib/config/mcp-servers.ts";
import { formatUiError } from "../lib/format-error.ts";
import { useApplication, useOptionalApplication } from "../lib/reactive/context.ts";
import { t } from "../lib/reactive/i18n.ts";
import { createInitialSecretsStoreState, loadSecretsStore } from "../lib/secrets-store/index.ts";
import { createSettingsStatus } from "../pages/config/settings-status.ts";
import type { McpServerForm } from "./mcp-server-form.ts";
import { CopyButton } from "./solid/copy-button.tsx";
import { LearnMoreLink, SettingsSegmented } from "./solid/settings-ui.tsx";
import "../styles/mcp-server-form.css";

registerMcpEnglish();

const NEW_SECRET = "";
const OWN_APP_DOCS_URL = "https://docs.openclaw.ai/cli/mcp/transports#pre-registered-oauth-clients";

function suggestedIssuer(target: string): string {
  return URL.parse(target)?.hostname.endsWith(".googleapis.com")
    ? "https://accounts.google.com"
    : "";
}

function suggestedSecretName(name: string): string {
  const base = name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `${/^[A-Z]/.test(base) ? base : "MCP"}_CLIENT_SECRET`;
}

function RedirectAddress(props: { url: string }) {
  return (
    <div class="row">
      <code class="settings-row__desc">{props.url}</code>
      <CopyButton text={props.url} idleLabel={t("common.copy")} />
    </div>
  );
}

function GatewayLinkRedirectAddress() {
  const status = createSettingsStatus<McpAuthStatusResult>(useApplication(), {
    method: "mcp.authStatus",
    access: hasOperatorReadAccess,
    configHash: "appliedConfigHash",
  });
  const address = () => {
    const result = status.read();
    return result?.isCurrent() ? result.status.linkRedirectUrl : null;
  };
  return (
    <Show when={status.client()} fallback={t("common.offline")}>
      <Errored fallback={(error) => <span role="alert">{formatUiError(error())}</span>}>
        <Loading on={status.requestKey()} fallback={t("common.loading")}>
          <Show
            when={address()}
            fallback={
              status.pending() ? t("common.loading") : t("mcpServers.ownAppRedirectUnavailable")
            }
          >
            {(url) => <RedirectAddress url={url()} />}
          </Show>
        </Loading>
      </Errored>
    </Show>
  );
}

export function McpServersForm(props: {
  busy: boolean;
  disabled: boolean;
  blockedReason: string | null;
  autofocus?: boolean;
  onNameRef?: (element: HTMLInputElement) => void;
  error?: string | null;
  /** Settings supplies its browser callback; chat uses the connected Gateway's sign-in link. */
  redirectUrl: string | null;
  onSubmit: (form: McpServerForm) => void;
  onCancel: () => void;
}) {
  const disabled = () => props.busy || props.disabled;
  const [transport, setTransport] = createSignal<McpServerTransport>("streamable-http");
  const context = useOptionalApplication();
  const [serverName, setServerName] = createSignal("");
  const [targetUrl, setTargetUrl] = createSignal("");
  const [ownApp, setOwnApp] = createSignal(false);
  const [secrets, setSecrets] = createSignal<SecretStoreEntry[]>([]);
  const [secretChoice, setSecretChoice] = createSignal(NEW_SECRET);
  const openOwnApp = async (open: boolean) => {
    setOwnApp(open);
    const snapshot = context?.gateway.snapshot;
    const store = createInitialSecretsStoreState({
      client: snapshot?.client ?? null,
      connected: snapshot?.phase === "connected",
    });
    if (open && (await loadSecretsStore(store))) {
      setSecrets(store.entries.filter((entry) => entry.kind === "secret"));
    }
  };
  return (
    <form
      class="mcp-server-form"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const name = data.get("mcp-name");
        const target = data.get("mcp-target");
        const text = (key: string) => {
          const value = data.get(key);
          return typeof value === "string" ? value.trim() : "";
        };
        props.onSubmit({
          name: typeof name === "string" ? name.trim() : "",
          transport: transport(),
          target: typeof target === "string" ? target.trim() : "",
          ...(ownApp() && transport() !== "stdio"
            ? {
                ownApp: {
                  clientId: text("mcp-oauth-client-id"),
                  issuer: text("mcp-oauth-issuer"),
                  ...(secretChoice() === NEW_SECRET
                    ? {
                        secretName: text("mcp-oauth-secret-name"),
                        newSecretValue: text("mcp-oauth-secret-value"),
                      }
                    : { secretName: secretChoice() }),
                },
              }
            : {}),
        });
      }}
    >
      <label>
        <span>{t("mcpServers.nameLabel")}</span>
        <input
          ref={props.onNameRef}
          name="mcp-name"
          autofocus={props.autofocus}
          class="settings-input"
          type="text"
          required
          placeholder="context7"
          autocomplete="off"
          title={props.blockedReason ?? ""}
          disabled={disabled()}
          onInput={(event) => setServerName(event.currentTarget.value.trim())}
        />
      </label>
      <div class="mcp-server-form__field">
        <span>{t("mcpServers.transportLabel")}</span>
        <SettingsSegmented<McpServerTransport>
          value={transport()}
          ariaLabel={t("mcpServers.transportLabel")}
          disabled={disabled()}
          options={[
            { value: "streamable-http", label: t("mcpServers.transportStreamableHttp") },
            { value: "sse", label: t("mcpServers.transportSse") },
            { value: "stdio", label: t("mcpServers.transportStdio") },
          ]}
          onChange={setTransport}
        />
      </div>
      <label>
        <span>{t("mcpServers.targetLabel")}</span>
        <input
          name="mcp-target"
          class="settings-input"
          type="text"
          required
          spellcheck="false"
          placeholder={
            transport() === "stdio" ? "npx some-mcp-server" : "https://mcp.example.com/mcp"
          }
          autocomplete="off"
          title={props.blockedReason ?? ""}
          disabled={disabled()}
          onInput={(event) => setTargetUrl(event.currentTarget.value.trim())}
        />
      </label>
      <Show when={transport() !== "stdio"}>
        <details
          class="stack"
          open={ownApp()}
          onToggle={(event) => void openOwnApp(event.currentTarget.open)}
        >
          <summary class="settings-row__title">{t("mcpServers.ownAppToggle")}</summary>
          <Show when={ownApp()}>
            <div class="settings-row__desc">
              {t("mcpServers.ownAppIntro")} <LearnMoreLink url={OWN_APP_DOCS_URL} />
            </div>
            <label>
              <span>{t("mcpServers.ownAppClientId")}</span>
              <input
                name="mcp-oauth-client-id"
                class="settings-input"
                type="text"
                required
                autocomplete="off"
                spellcheck="false"
                disabled={disabled()}
              />
            </label>
            <label>
              <span>{t("mcpServers.ownAppIssuer")}</span>
              <input
                name="mcp-oauth-issuer"
                class="settings-input"
                type="url"
                required
                autocomplete="off"
                spellcheck="false"
                placeholder="https://accounts.google.com"
                value={suggestedIssuer(targetUrl())}
                disabled={disabled()}
              />
            </label>
            <label>
              <span>{t("mcpServers.ownAppClientSecret")}</span>
              <select
                class="settings-select"
                disabled={disabled()}
                onChange={(event) => setSecretChoice(event.currentTarget.value)}
              >
                <For each={secrets()}>
                  {(entry) => (
                    <option value={entry.name} selected={secretChoice() === entry.name}>
                      {entry.name}
                    </option>
                  )}
                </For>
                <option value={NEW_SECRET} selected={secretChoice() === NEW_SECRET}>
                  {t("mcpServers.ownAppNewSecret")}
                </option>
              </select>
            </label>
            <Show when={secretChoice() === NEW_SECRET}>
              <label>
                <span>{t("mcpServers.ownAppSecretName")}</span>
                <input
                  name="mcp-oauth-secret-name"
                  class="settings-input mono"
                  type="text"
                  required
                  pattern="[A-Z][A-Z0-9_]*"
                  autocomplete="off"
                  spellcheck="false"
                  value={suggestedSecretName(serverName())}
                  disabled={disabled()}
                />
              </label>
              <label>
                <span>{t("secretsStore.value")}</span>
                <input
                  name="mcp-oauth-secret-value"
                  class="settings-input"
                  type="password"
                  required
                  autocomplete="off"
                  disabled={disabled()}
                />
                <small class="settings-row__desc">{t("mcpServers.ownAppSecretSaved")}</small>
              </label>
            </Show>
            <div class="mcp-server-form__field">
              <span>{t("mcpServers.ownAppRedirect")}</span>
              <Show when={props.redirectUrl} fallback={<GatewayLinkRedirectAddress />}>
                {(url) => <RedirectAddress url={url()} />}
              </Show>
            </div>
          </Show>
        </details>
      </Show>
      <Show when={props.error}>
        {(error) => (
          <div class="mcp-server-message mcp-server-message--error" role="alert">
            {error()}
          </div>
        )}
      </Show>
      <openclaw-modal-actions class="mcp-server-form__actions">
        <button
          type="button"
          class="btn btn--sm"
          disabled={props.busy}
          onClick={() => props.onCancel()}
        >
          {t("common.cancel")}
        </button>
        <button
          type="submit"
          class="btn btn--sm primary"
          title={props.blockedReason ?? ""}
          disabled={disabled()}
        >
          {props.busy ? t("mcpServers.adding") : t("mcpServers.add")}
        </button>
      </openclaw-modal-actions>
    </form>
  );
}
