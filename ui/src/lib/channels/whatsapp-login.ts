import { addTimerTimeoutGraceMs } from "@openclaw/normalization-core/number-coercion";
import { retryAsync, sleepWithAbort } from "@openclaw/retry";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../format-error.ts";
import { isSetupAdmissionBusyError } from "../gateway-errors.ts";
import { configuredUiTimeoutMs } from "../ui-timeouts.ts";
import type { ChannelGatewayClient, ChannelsState } from "./state.ts";

const WHATSAPP_QR_START_MIN_WAIT_MS = 5_000;
const WHATSAPP_QR_LOGIN_LIFETIME_MS = 180_000;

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
    const budgetMs = configuredUiTimeoutMs("ui.whatsapp.login-start");
    const deadline = budgetMs === undefined ? undefined : performance.now() + budgetMs;
    return runWhatsAppRequest(
      (client, signal) =>
        retryAsync(
          () => {
            const timeoutMs =
              deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
            if (timeoutMs !== undefined && timeoutMs <= 0) {
              throw new Error("WhatsApp login timed out");
            }
            return client.request<{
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
                timeoutMs: timeoutMs ?? 30_000,
                ...(accountId ? { accountId } : {}),
              },
              timeoutMs === undefined
                ? { signal, defaultTimeout: true }
                : {
                    signal,
                    timeoutMs: addTimerTimeoutGraceMs(
                      Math.max(timeoutMs, WHATSAPP_QR_START_MIN_WAIT_MS),
                    ),
                  },
            );
          },
          {
            attempts: budgetMs === undefined ? 6 : 1 + Math.ceil(budgetMs / 300),
            minDelayMs: 300,
            maxDelayMs: 2_000,
            shouldRetry: isSetupAdmissionBusyError,
            sleep: (ms) =>
              sleepWithAbort(
                deadline === undefined
                  ? ms
                  : Math.max(0, Math.min(ms, deadline - performance.now())),
                signal,
              ),
          },
        ),
      (res) => {
        state.whatsappLoginSessionKey = res.connected ? null : (res.sessionKey ?? null);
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
    const timeoutMs = configuredUiTimeoutMs("ui.whatsapp.login-wait");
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
            timeoutMs: timeoutMs ?? WHATSAPP_QR_LOGIN_LIFETIME_MS,
            currentQrDataUrl: state.whatsappLoginQrDataUrl ?? undefined,
            ...(state.whatsappLoginSessionKey ? { sessionKey: state.whatsappLoginSessionKey } : {}),
            ...(accountId ? { accountId } : {}),
          },
          { signal, timeoutMs: addTimerTimeoutGraceMs(timeoutMs) },
        ),
      (res) => {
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
        state.whatsappLoginQrDataUrl = res.connected ? null : (res.qrDataUrl ?? null);
      },
      () => {
        state.whatsappLoginConnected = null;
        state.whatsappLoginQrDataUrl = null;
      },
      passive,
    );
  }

  async function watchWhatsAppLogin(accountId?: string): Promise<void> {
    const watch = ++whatsappWatch;
    const watching = () => whatsappWatch === watch;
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
      whatsappWatch += 1;
      await runWhatsApp(() => logoutWhatsApp(accountId));
      void watchWhatsAppLogin(accountId);
    },
  };
}
