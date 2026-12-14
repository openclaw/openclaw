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
  "controlling" | "controlAvailable" | "noticeText" | "login"
> {
  readonly host: Pick<BrowserPanelHost, "sessionKey" | "dashboardTarget">;
  showLogin(login?: BrowserLogin, reveal?: boolean): Promise<void>;
  readonly operations: Pick<BrowserPanelOperations, "route" | "captureClient">;
}

export function createBrowserPanelControl(host: BrowserPanelControlHost) {
  type Probe = { client: BrowserRequestClient; routeKey: string; ended?: Set<string> };
  let probed: Probe | undefined;
  let watch = 0;
  return {
    probe(client: BrowserRequestClient, force = false): void {
      const routeKey = browserRouteKey(host.operations.route);
      if (!force && probed?.client === client && probed.routeKey === routeKey) {
        return;
      }
      const reveal = !probed;
      const probe: Probe = { client, routeKey, ended: new Set() };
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
            const ended = login && probe.ended?.has(login.id);
            probe.ended = undefined;
            await host.showLogin(ended ? undefined : login, reveal);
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

    loginEnded(id: string): void {
      probed?.ended?.add(id);
      if (host.login?.id === id && !host.login.sending) {
        host.setState("login", null);
      }
    },

    invalidateProbe(): void {
      probed = undefined;
    },

    reset(): void {
      probed = undefined;
      host.setState("controlling", false);
      host.setState("controlAvailable", false);
    },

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
          } catch {}
        }
        if (live()) {
          setTimeout(() => void check(), CONTROL_CHECK_INTERVAL_MS);
        }
      };
      setTimeout(() => void check(), CONTROL_CHECK_INTERVAL_MS);
    },
  };
}
