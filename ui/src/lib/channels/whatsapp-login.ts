import { retryAsync, sleepWithAbort } from "@openclaw/retry";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import { isSetupAdmissionBusyError } from "../gateway-errors.ts";
import type { ChannelGatewayClient, ChannelsState } from "./state.ts";

// A QR login lives three minutes, so one wait covers it unless the code rotates.
const WHATSAPP_QR_LOGIN_LIFETIME_MS = 180_000;

/** Owns WhatsApp QR login for the channels capability: start, scan watch, wait and logout. */
export function createWhatsAppLogin(owner: {
  state: ChannelsState;
  run: <T>(task: () => Promise<T>) => Promise<T | undefined>;
  refreshChannels: (probe?: boolean) => Promise<void>;
  publish: () => void;
}) {
  const { state, run, refreshChannels, publish } = owner;
  let requests = new AbortController();
  let whatsappWatch = 0;
  function retireWhatsAppRequests() {
    requests.abort();
    requests = new AbortController();
    whatsappWatch += 1;
  }
  const runWhatsApp = (task: () => Promise<boolean>): Promise<void> =>
    run(async () => {
      if (await task()) {
        await refreshChannels(true);
      }
    });

  /** A passive request neither waits for nor blocks other WhatsApp actions; it stays current while `passive` holds. */
  async function runWhatsAppRequest<T>(
    request: (client: ChannelGatewayClient, signal: AbortSignal) => Promise<T>,
    onResult: (result: T) => void,
    onError?: () => void,
    passive?: () => boolean,
  ): Promise<boolean> {
    const client = state.client;
    if (!client || !state.connected || (!passive && state.whatsappBusy)) {
      return false;
    }
    if (!passive) {
      state.whatsappBusy = true;
    }
    const { signal } = requests;
    const isCurrent = () =>
      state.connected && state.client === client && !signal.aborted && (passive?.() ?? true);
    try {
      const result = await request(client, signal);
      if (!isCurrent()) {
        return false;
      }
      onResult(result);
    } catch (err) {
      if (isCurrent()) {
        state.whatsappLoginExpired = false;
        state.whatsappLoginMessage = formatUiError(err);
        onError?.();
      }
      return false;
    } finally {
      if (!passive && isCurrent()) {
        state.whatsappBusy = false;
      }
    }
    return true;
  }

  function startWhatsAppLogin(force: boolean, accountId?: string) {
    return runWhatsAppRequest(
      (client, signal) =>
        retryAsync(
          () =>
            client.request<{
              message?: string;
              qrDataUrl?: string;
              sessionKey?: string;
              code?: string;
              connected?: boolean;
            }>(
              "web.login.start",
              {
                channel: "whatsapp",
                force,
                timeoutMs: 30_000,
                ...(accountId ? { accountId } : {}),
              },
              { signal },
            ),
          {
            attempts: 6,
            minDelayMs: 300,
            maxDelayMs: 2_000,
            shouldRetry: isSetupAdmissionBusyError,
            sleep: (ms) => sleepWithAbort(ms, signal),
          },
        ),
      (res) => {
        state.whatsappLoginSessionKey = res.connected ? null : (res.sessionKey ?? null);
        // A shown code speaks for itself; only an outcome without one needs the Gateway's words.
        state.whatsappLoginExpired = false;
        state.whatsappLoginMessage =
          res.code === "signed-out"
            ? t("channels.setup.whatsappSignedOut")
            : res.message && !res.qrDataUrl
              ? formatUiError(res.message)
              : null;
        state.whatsappLoginQrDataUrl = res.qrDataUrl ?? null;
        state.whatsappLoginConnected = typeof res.connected === "boolean" ? res.connected : null;
      },
      () => {
        state.whatsappLoginQrDataUrl = null;
        state.whatsappLoginSessionKey = null;
        state.whatsappLoginConnected = null;
      },
    );
  }

  function waitWhatsAppLogin(accountId?: string, passive?: () => boolean) {
    return runWhatsAppRequest(
      (client, signal) =>
        client.request<{
          message?: string;
          connected?: boolean;
          qrDataUrl?: string;
          code?: string;
        }>(
          "web.login.wait",
          {
            channel: "whatsapp",
            timeoutMs: WHATSAPP_QR_LOGIN_LIFETIME_MS,
            currentQrDataUrl: state.whatsappLoginQrDataUrl ?? undefined,
            ...(state.whatsappLoginSessionKey ? { sessionKey: state.whatsappLoginSessionKey } : {}),
            ...(accountId ? { accountId } : {}),
          },
          { signal },
        ),
      (res) => {
        // Our wait spans the entire QR lifetime; a timeout here also needs a new code.
        state.whatsappLoginExpired = res.code === "qr-expired" || res.code === "wait-timeout";
        state.whatsappLoginMessage = state.whatsappLoginExpired
          ? t("channels.setup.whatsappShowNewCode")
          : res.code === "signed-out"
            ? t("channels.setup.whatsappSignedOut")
            : res.message && (res.connected || !res.qrDataUrl)
              ? formatUiError(res.message)
              : null;
        state.whatsappLoginConnected = res.connected ?? null;
        if (res.connected) {
          state.whatsappLoginSessionKey = null;
        }
        // Without a link or a fresh code, the shown code has expired or failed.
        state.whatsappLoginQrDataUrl = res.connected ? null : (res.qrDataUrl ?? null);
      },
      () => {
        state.whatsappLoginConnected = null;
        state.whatsappLoginQrDataUrl = null;
      },
      passive,
    );
  }

  // The phone can be scanned whenever the code shows. Waiting at once lets the Gateway see the
  // link, start the channel and report it here, without a separate wait action. The wait is
  // passive, so Relink and Logout stay usable while the code shows.
  async function watchWhatsAppLogin(accountId?: string): Promise<void> {
    const watch = ++whatsappWatch;
    const watching = () => whatsappWatch === watch;
    // Read through a call: each wait updates the shared state while this loop is suspended.
    const linked = () => state.whatsappLoginConnected === true;
    while (watching() && state.whatsappLoginQrDataUrl && !linked()) {
      if (!(await run(() => waitWhatsAppLogin(accountId, watching)))) {
        return;
      }
      if (watching() && linked()) {
        await refreshChannels(true);
      }
    }
  }

  function logoutWhatsApp(accountId?: string) {
    return runWhatsAppRequest(
      (client) =>
        client.request<{
          cleared: boolean;
        }>("channels.logout", {
          channel: "whatsapp",
          ...(accountId ? { accountId } : {}),
        }),
      (result) => {
        state.whatsappLoginExpired = false;
        if (result.cleared) {
          state.whatsappLoginMessage = t("channels.whatsapp.loggedOut");
          state.whatsappLoginQrDataUrl = null;
          state.whatsappLoginSessionKey = null;
          state.whatsappLoginConnected = null;
        } else {
          state.whatsappLoginMessage = t("channels.whatsapp.logoutNotCleared");
        }
      },
    );
  }

  return {
    retireWhatsAppRequests,
    /** Resolves once a code shows; watching it for a scan continues in the background. */
    async startWhatsApp(force: boolean, accountId?: string) {
      if (state.whatsappBusy) {
        return;
      }
      const watch = ++whatsappWatch;
      await runWhatsApp(() => startWhatsAppLogin(force, accountId));
      if (watch === whatsappWatch) {
        void watchWhatsAppLogin(accountId);
      }
    },
    waitWhatsApp: (accountId?: string) => runWhatsApp(() => waitWhatsAppLogin(accountId)),
    /** Stops watching the shown code; a scan the Gateway is already waiting on still links. */
    stopWhatsAppLogin() {
      retireWhatsAppRequests();
      state.whatsappBusy = false;
      state.whatsappLoginSessionKey = null;
      state.whatsappLoginMessage = null;
      state.whatsappLoginExpired = false;
      state.whatsappLoginQrDataUrl = null;
      state.whatsappLoginConnected = null;
      publish();
    },
    async logoutWhatsApp(accountId?: string) {
      if (state.whatsappBusy) {
        return;
      }
      // A logout ends the pending wait; a code that is still shown afterwards is watched again.
      whatsappWatch += 1;
      await runWhatsApp(() => logoutWhatsApp(accountId));
      void watchWhatsAppLogin(accountId);
    },
  };
}
