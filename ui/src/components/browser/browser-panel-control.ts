import { t } from "../../i18n/index.ts";
import { registerBrowserEnglish } from "../../i18n/locales/en-browser.ts";
import {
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
  showLogin(login?: BrowserLogin, reveal?: boolean): void;
  readonly operations: Pick<BrowserPanelOperations, "route" | "captureClient">;
}

export function createBrowserPanelControl(host: BrowserPanelControlHost) {
  type Probe = { client: BrowserRequestClient; routeKey: string; ended?: Set<string> };
  let probed: Probe | undefined;
  let watch = 0;
  return {
    probe(client: BrowserRequestClient, refresh = false): void {
      const routeKey = browserRouteKey(host.operations.route);
      if (!refresh && probed?.client === client && probed.routeKey === routeKey) {
        return;
      }
      const reveal = !probed;
      const controlling = host.controlling;
      const probe: Probe = { client, routeKey, ended: new Set() };
      probed = probe;
      const current = () => probed === probe && host.operations.captureClient() === client;
      const readStatus = () =>
        requestBrowserOperatorControl(client, "read").catch(async (error: unknown) => {
          if (!current() || !host.host.sessionKey || host.host.dashboardTarget) {
            throw error;
          }
          return { ...(await readBrowserLogin(client)), available: undefined, byYou: false };
        });
      void readStatus()
        .then(
          (status) => {
            if (!current()) {
              return;
            }
            if (status.available !== undefined) {
              host.setState("controlAvailable", status.available);
              if (host.controlling === controlling && status.byYou !== controlling) {
                host.setState("controlling", status.byYou);
                if (status.byYou) {
                  this.watch();
                }
              }
            }
            const login = status.login;
            host.showLogin(login && !probe.ended?.has(login.id) ? login : undefined, reveal);
          },
          () => {
            if (current()) {
              probed = undefined;
            }
          },
        )
        .finally(() => {
          probe.ended = undefined;
        });
    },

    loginEnded(id: string): void {
      probed?.ended?.add(id);
      if (host.login?.id === id) {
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
