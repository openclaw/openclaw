import { createSignal, onCleanup } from "solid-js";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { createWizardLogin } from "../../components/wizard-login-controller.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import type { McpCardOrigin, ModelSetupWizardCompletion } from "../model-setup/wizard-runner.ts";
import { pluginRowKey, type PluginRowMessage } from "./plugin-row-message.tsx";
import type { PluginsPageDetail } from "./plugins-page-model.ts";

type PluginMcpAccounts = NonNullable<PluginsPageDetail["inspection"]>["mcpAuth"];

/** Binds operator sign-in and sign-out to the selected plugin and live Gateway. */
export function createPluginMcpLogin(
  gateway: Pick<GatewayPageBinding, "client" | "snapshot" | "capture" | "isCurrent">,
  options: {
    getDetail: () => Pick<PluginsPageDetail, "pluginId" | "inspection"> | null;
    /** Catalog cards have no inspection: the plugin list carries and refreshes their accounts. */
    list?: {
      accounts: (pluginId: string) => PluginMcpAccounts;
      refresh: () => Promise<void>;
    };
    getName: (pluginId: string) => string | undefined;
    getChatOrigin?: () => McpCardOrigin | undefined;
    refresh: (pluginId: string) => Promise<void>;
    setMessage: (rowKey: string, message: PluginRowMessage | null) => void;
  },
) {
  const canCall = (method: "mcp.authLogin" | "mcp.authLogout") =>
    canCallGatewayMethod(gateway.snapshot, method, "operator.admin");
  let currentSelection: {
    pluginId: string;
    scope: GatewayConnectionScope;
    /** Started from a catalog card, which stays in place with no plugin selected. */
    listed: boolean;
  } | null = null;
  const [signingOut, setSigningOut] = createSignal(false, { ownedWrite: true });
  const [outcome, setOutcome] = createSignal<"cancelled" | "expired" | "failed">();
  const [subject, setSubject] = createSignal<string>();
  const dialog = createWizardLogin({
    // The chat card offers the real URL even if the browser blocks a late open.
    deferBrowserTab: Boolean(options.getChatOrigin),
    getClient: () => gateway.client,
    getAgentId: () => null,
    requestFailedMessage: () => t("pluginsPage.auth.requestFailed"),
    sessionExpiredMessage: () => t("pluginsPage.auth.sessionExpired"),
    onCancelled: () => setOutcome("cancelled"),
    onSessionMissing: () => setOutcome("expired"),
    onClose: () => {
      if (dialog.runner.state.phase === "error" && outcome() !== "expired") {
        setOutcome("failed");
      }
      const selection = currentSelection;
      reset(true);
      if (selection) {
        void refresh(selection);
      }
    },
    onAnswer: (value, includeValue) => {
      const selection = currentSelection;
      void dialog.runner.answer(value, includeValue).then((completion) => {
        if (selection === currentSelection) {
          void complete(completion);
        }
      });
    },
    onBackgroundCompletion: (completion) => complete(completion),
  });

  function busy() {
    return signingOut() || dialog.state().phase !== "idle";
  }

  function hasAccount(accounts: PluginMcpAccounts, serverName: string, authorized: boolean) {
    return Boolean(
      accounts?.some(
        (entry) => entry.serverName === serverName && (entry.state === "authorized") === authorized,
      ),
    );
  }

  /** Reread the owner of the state the sign-in started from: the list, or the open plugin. */
  async function refresh(selection: { pluginId: string; listed: boolean }): Promise<void> {
    if (selection.listed) {
      await options.list?.refresh();
    } else if (options.getDetail()?.pluginId === selection.pluginId) {
      await options.refresh(selection.pluginId);
    }
  }

  function reset(preserveOutcome = false) {
    if (!preserveOutcome) {
      setOutcome(undefined);
    }
    currentSelection = null;
    dialog.reset();
  }

  async function complete(completion: ModelSetupWizardCompletion | null): Promise<void> {
    const selection = currentSelection;
    if (
      !completion ||
      completion.isCurrent?.() === false ||
      !selection ||
      !gateway.isCurrent(selection.scope) ||
      (!selection.listed && options.getDetail()?.pluginId !== selection.pluginId)
    ) {
      return;
    }
    // Tokens are saved by the OAuth owner. Reread this same plugin instead
    // of optimistically marking a connection authenticated in the renderer.
    reset();
    await refresh(selection);
  }
  onCleanup(() => {
    currentSelection = null;
  });
  /** Sign in for the selected plugin, or for `listedPluginId`'s catalog card. */
  async function start(serverName: string, listedPluginId?: string): Promise<void> {
    const scope = gateway.capture();
    const pluginId = listedPluginId ?? options.getDetail()?.pluginId;
    const accounts = listedPluginId
      ? options.list?.accounts(listedPluginId)
      : options.getDetail()?.inspection?.mcpAuth;
    if (
      !scope ||
      !pluginId ||
      !canCall("mcp.authLogin") ||
      busy() ||
      !hasAccount(accounts, serverName, false)
    ) {
      return;
    }
    setOutcome(undefined);
    const selection = { pluginId, scope, listed: Boolean(listedPluginId) };
    currentSelection = selection;
    setSubject(pluginId);
    dialog.runner.prepareSignIn("oauth", options.getName(pluginId) ?? serverName);
    const completion = await dialog.runner.startMcpLogin(serverName, options.getChatOrigin?.());
    if (selection === currentSelection) {
      await complete(completion);
    }
  }
  return {
    dialog,
    outcome,
    /** The plugin whose sign-in the dialog presents. */
    subject,
    async retry(serverName: string): Promise<void> {
      if (dialog.runner.state.phase === "starting" || dialog.runner.state.phase === "step") {
        return;
      }
      reset();
      await start(serverName);
    },
    get busy() {
      return busy();
    },
    select(pluginId: string | null) {
      // A card's sign-in belongs to the catalog; leaving that route retires it.
      if (currentSelection && !currentSelection.listed && currentSelection.pluginId !== pluginId) {
        reset();
      }
    },
    reset,
    start,
    async signOut(serverName: string): Promise<void> {
      const scope = gateway.capture();
      const detail = options.getDetail();
      if (
        !scope ||
        !detail ||
        !canCall("mcp.authLogout") ||
        busy() ||
        !hasAccount(detail.inspection?.mcpAuth, serverName, true)
      ) {
        return;
      }
      const { pluginId } = detail;
      const name = options.getName(pluginId) ?? serverName;
      setSigningOut(true);
      let confirmed = false;
      try {
        confirmed = await showConfirmDialog({
          title: t("pluginsPage.auth.signOutConfirmTitle", { name }),
          message: t("pluginsPage.auth.signOutConfirmMessage", { name }),
          confirmLabel: t("pluginsPage.auth.signOut"),
          danger: true,
        });
        if (!confirmed || !gateway.isCurrent(scope)) {
          return;
        }
        options.setMessage(pluginRowKey(pluginId), null);
        await scope.client.request("mcp.authLogout", { serverName });
      } catch (error) {
        if (gateway.isCurrent(scope)) {
          // A confirmation that failed to open has no useful detail; the account is unchanged.
          options.setMessage(pluginRowKey(pluginId), {
            kind: "error",
            text: confirmed ? formatUiError(error) : t("pluginsPage.auth.signOutUnavailable"),
          });
        }
      } finally {
        setSigningOut(false);
      }
      // The credential owner decides the outcome; re-inspect instead of guessing it.
      if (confirmed && gateway.isCurrent(scope) && options.getDetail()?.pluginId === pluginId) {
        await options.refresh(pluginId);
      }
    },
  };
}
