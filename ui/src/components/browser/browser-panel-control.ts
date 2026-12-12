import { t } from "../../i18n/index.ts";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import {
  finishBrowserLogin,
  readBrowserLogin,
  requestBrowserOperatorControl,
  type BrowserRequestClient,
  type BrowserLogin,
} from "./browser-client.ts";
import type {
  BrowserPanelHost,
  BrowserPanelOperations,
} from "./browser-panel-operation-ownership.ts";
import type { BrowserPanelStateWriter } from "./browser-panel-state.ts";
import { browserRouteKey } from "./browser-target.ts";

registerBrowserEnglish();

const CONTROL_CHECK_INTERVAL_MS = 30_000;

interface BrowserPanelControlHost extends BrowserPanelStateWriter<
  "controlling" | "controlAvailable" | "noticeText"
> {
  readonly host: Pick<BrowserPanelHost, "sessionKey" | "dashboardTarget">;
  showLogin(login?: BrowserLogin): Promise<void>;
  readonly operations: Pick<BrowserPanelOperations, "route" | "captureClient">;
}

/** Take control in the Browser panel; the Gateway owns control, this mirrors it per route. */
export function createBrowserPanelControl(host: BrowserPanelControlHost) {
  let probed: { client: BrowserRequestClient; routeKey: string } | undefined;
  let watch = 0;
  return {
    /**
     * Default routing can resolve to a browser node, where takeover is unavailable; only the
     * Gateway knows the execution target, so ask it once per route and connection.
     */
    probe(client: BrowserRequestClient, force = false): void {
      const routeKey = browserRouteKey(host.operations.route);
      if (!force && probed?.client === client && probed.routeKey === routeKey) {
        return;
      }
      const probe = { client, routeKey };
      probed = probe;
      const current = () => probed === probe && host.operations.captureClient() === client;
      void requestBrowserOperatorControl(client, "read")
        .catch(async (error: unknown) => {
          if (!current() || !host.host.sessionKey || host.host.dashboardTarget) {
            throw error;
          }
          return { ...(await readBrowserLogin(client)), available: undefined };
        })
        .then(
          async (status) => {
            if (!current()) {
              return;
            }
            if (status.available !== undefined) {
              host.setState("controlAvailable", status.available);
            }
            const { login, pendingCancellationId } = status;
            await host.showLogin(login);
            if (!pendingCancellationId || !current()) {
              return;
            }
            try {
              await finishBrowserLogin(client, pendingCancellationId, true);
              if (current() && host.noticeText === t("browser.loginNotifyFailed")) {
                host.setState("noticeText", null);
              }
            } catch {
              if (current()) {
                probed = undefined;
                host.setState("noticeText", t("browser.loginNotifyFailed"));
              }
            }
          },
          () => {
            if (current()) {
              probed = undefined;
            }
          },
        );
    },

    invalidateProbe(): void {
      probed = undefined;
    },

    /** The Gateway releases control when the holding connection or route goes away. */
    reset(): void {
      probed = undefined;
      host.setState("controlling", false);
      host.setState("controlAvailable", false);
    },

    /**
     * The Gateway also releases control after idle input or from another window; keep the
     * button true. Scoped to the route, not the view epoch that navigation renews.
     */
    watch(): void {
      const current = ++watch;
      const routeKey = browserRouteKey(host.operations.route);
      const live = () =>
        current === watch &&
        host.controlling &&
        browserRouteKey(host.operations.route) === routeKey;
      const check = async () => {
        const client = live() ? host.operations.captureClient() : null;
        if (client) {
          try {
            const control = await requestBrowserOperatorControl(client, "read");
            if (live() && !control.byYou) {
              host.setState("controlling", false);
              host.setState("noticeText", t("browser.controlReleased"));
              if (host.operations.captureClient() === client) {
                await host.showLogin(control.login);
              }
            }
          } catch {
            // A transient read failure keeps the current state; the next check retries.
          }
        }
        if (live()) {
          setTimeout(() => void check(), CONTROL_CHECK_INTERVAL_MS);
        }
      };
      setTimeout(() => void check(), CONTROL_CHECK_INTERVAL_MS);
    },
  };
}
