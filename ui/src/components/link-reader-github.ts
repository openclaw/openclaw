import type { ControlUiLinkReaderDocument } from "../../../src/shared/control-ui-link-reader.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../app/gateway.ts";
import { t } from "../i18n/index.ts";
import { registerLinkReaderEnglish } from "../i18n/locales/en-link-reader.ts";
import { reserveExternalWindowForDeferredNavigation } from "../lib/open-external-url.ts";
import { showToast } from "../lib/toast.ts";
import type { LinkReaderHovercardProvider } from "./link-reader-hovercard.types.ts";
import { linkReaderResponseMatchesTarget } from "./link-reader-response.ts";
import type { LinkReaderTarget } from "./link-reader-target.ts";
import type { LinkReaderPanelToggleDetail } from "./panel-toggle-contract.ts";

const overviews = new WeakMap<
  object,
  (
    target: LinkReaderTarget,
    client: GatewayBrowserClient,
    agentId?: string,
  ) => ControlUiLinkReaderDocument | undefined
>();

export function takeGitHubOverview(
  key: object,
  target: LinkReaderTarget,
  client: GatewayBrowserClient,
  agentId?: string,
) {
  const take = overviews.get(key);
  overviews.delete(key);
  return take?.(target, client, agentId);
}

export function openGitHubLink(
  target: LinkReaderTarget,
  request: CustomEvent<LinkReaderPanelToggleDetail>,
  client: GatewayBrowserClient,
  provider: LinkReaderHovercardProvider | null,
  snapshot: () => ApplicationGatewaySnapshot,
): void {
  const tab = reserveExternalWindowForDeferredNavigation();
  if (!tab) {
    const external = document.createElement("a");
    external.href = target.href;
    external.target = "_blank";
    external.rel = "noopener noreferrer";
    external.click();
    return;
  }
  registerLinkReaderEnglish();
  const doc = tab.document;
  doc.title = t("linkReader.checkingGitHub");
  const link = doc.createElement("a");
  link.href = target.href;
  link.rel = "noreferrer";
  link.textContent = t("linkReader.openExternal", { provider: target.reader.label });
  doc.body.append(doc.title, " ", link);
  const route = window.location.href;
  const { connectionGeneration, recoveryScope } = client;
  const agentId = provider?.agentId;
  const sessionKey = provider?.sessionKey;
  const current = () =>
    window.location.href === route &&
    snapshot().client === client &&
    client.connectionGeneration === connectionGeneration &&
    client.recoveryScope === recoveryScope &&
    provider?.agentId === agentId &&
    provider?.sessionKey === sessionKey;
  const ownsTab = () => !tab.closed && doc.defaultView === tab && link.isConnected;
  const external = () => {
    if (ownsTab()) {
      link.click();
    }
  };
  void client
    .request<ControlUiLinkReaderDocument>(target.reader.linkReader.detailMethod, {
      url: target.href,
      ...(agentId ? { agentId } : {}),
      ...(target.reader.linkReader.progressive ? { section: "overview" } : {}),
    })
    .then(
      (detail) => {
        if (!ownsTab()) {
          return;
        }
        if (!detail || !linkReaderResponseMatchesTarget(target, detail.url)) {
          external();
          return;
        }
        if (!current()) {
          tab.close();
          return;
        }
        overviews.set(request.detail, (next, owner, agent) =>
          owner === client &&
          agent === agentId &&
          next.href === target.href &&
          next.reader === target.reader &&
          current()
            ? detail
            : undefined,
        );
        if (window.dispatchEvent(request)) {
          external();
          return;
        }
        tab.close();
      },
      (error: unknown) => {
        if (
          current() &&
          error instanceof GatewayRequestError &&
          /reconnect the (?:agent's )?GitHub identity/i.test(error.message)
        ) {
          showToast({ severity: "info", message: t("linkReader.reconnectGitHub") });
        }
        external();
      },
    );
}
