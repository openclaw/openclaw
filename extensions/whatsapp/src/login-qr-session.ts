import { setImmediate as waitForNextTask } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { logInfo } from "openclaw/plugin-sdk/logging-core";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { info, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { ResolvedWhatsAppAccount } from "./accounts.js";
import { closeWaSocket, waitForWhatsAppLoginResult } from "./connection-controller.js";
import { renderQrPngDataUrl } from "./qr-image.js";
import { createWaSocket, readWebSelfId } from "./session.js";
import { resolveWhatsAppSocketTiming } from "./socket-timing.js";

type WaSocket = Awaited<ReturnType<typeof createWaSocket>>;

type ActiveLogin = {
  accountId: string;
  sock: WaSocket;
  startedAt: number;
  qrDataUrl?: string;
  qrRenderPromise?: Promise<string>;
  connected: boolean;
  error?: string;
  errorStatus?: number;
  waitPromise: Promise<void>;
  qrUpdate: ReturnType<typeof createDeferred<void>>;
  assertCredentialPersistenceCurrent?: () => void;
};

type LoginOptions = {
  account: ResolvedWhatsAppAccount;
  runtime: RuntimeEnv;
  verbose: boolean;
  timeoutMs?: number;
  isCurrentStart: () => boolean;
  beforeBootstrapPersistence: () => Promise<void>;
  assertCredentialPersistenceCurrent?: () => void;
};

export const LOGIN_REPLACED = "WhatsApp login was replaced by a newer request.";
const ACTIVE_LOGIN_TTL_MS = 3 * 60_000;
const activeLogins = new Map<string, ActiveLogin>();

export function getActiveLogin(accountId: string) {
  return activeLogins.get(accountId);
}

function isCurrent(login: ActiveLogin) {
  return activeLogins.get(login.accountId) === login;
}

export function resetActiveLogin(login: ActiveLogin, reason?: string) {
  if (!isCurrent(login)) {
    return;
  }
  activeLogins.delete(login.accountId);
  closeWaSocket(login.sock);
  if (reason) {
    logInfo(reason);
  }
}

export function isLoginFresh(login: ActiveLogin) {
  return Date.now() - login.startedAt < ACTIVE_LOGIN_TTL_MS;
}

function notifyQrUpdate(login: ActiveLogin) {
  const previous = login.qrUpdate;
  login.qrUpdate = createDeferred<void>();
  previous.resolve();
}

function updateLoginQrState(login: ActiveLogin, qr: string, notify = false) {
  const render = renderQrPngDataUrl(qr);
  login.qrRenderPromise = render;
  if (notify) {
    notifyQrUpdate(login);
  }
  void render
    .then((dataUrl) => {
      if (isCurrent(login) && login.qrRenderPromise === render) {
        login.qrDataUrl = dataUrl;
        notifyQrUpdate(login);
      }
    })
    .catch(() => {});
}

async function waitForConnection(
  login: ActiveLogin,
  options: Parameters<typeof waitForWhatsAppLoginResult>[0],
) {
  try {
    const result = await waitForWhatsAppLoginResult({
      ...options,
      onQr: (qr) => {
        if (isCurrent(login)) {
          updateLoginQrState(login, qr, true);
        }
      },
      onSocketReplaced: (sock) => {
        if (!isCurrent(login)) {
          closeWaSocket(sock);
          throw new Error(LOGIN_REPLACED);
        }
        login.sock = sock;
      },
    });
    if (!isCurrent(login)) {
      return;
    }
    if (result.outcome === "connected") {
      login.sock = result.sock;
      login.connected = true;
      return;
    }
    login.error = result.message;
    login.errorStatus = result.statusCode;
  } catch (err) {
    if (isCurrent(login)) {
      login.error = err instanceof Error ? err.message : String(err);
    }
  }
}

export async function openQrLogin(opts: LoginOptions) {
  const { accountId, authDir, isLegacyAuthDir } = opts.account;
  const socketTiming = resolveWhatsAppSocketTiming();
  const qrReady = createDeferred<"qr" | "timeout">();
  const qrTimer = setTimeout(
    () => qrReady.resolve("timeout"),
    resolveTimerTimeoutMs(opts.timeoutMs, 30_000, 5000),
  );
  let sock: WaSocket | undefined;
  const operationOwner: { current?: ActiveLogin } = {};
  let pendingQr: string | undefined;
  const beforeCredentialPersistence = async () => {
    const login = operationOwner.current;
    if (!login) {
      await opts.beforeBootstrapPersistence();
      return;
    }
    opts.assertCredentialPersistenceCurrent?.();
    if (!isCurrent(login) || !isLoginFresh(login)) {
      throw new Error("WhatsApp login is no longer active.");
    }
  };
  try {
    sock = await createWaSocket(false, opts.verbose, {
      authDir,
      ...socketTiming,
      beforeCredentialPersistence,
      onQr: (qr) => {
        const login = operationOwner.current;
        if (!login) {
          pendingQr = qr;
        } else if (isCurrent(login)) {
          updateLoginQrState(login, qr);
        }
        clearTimeout(qrTimer);
        qrReady.resolve("qr");
        opts.runtime.log(info("WhatsApp QR received."));
      },
    });
    await opts.beforeBootstrapPersistence();
  } catch (err) {
    clearTimeout(qrTimer);
    closeWaSocket(sock);
    return { message: `Failed to start WhatsApp login: ${String(err)}` };
  }
  if (!opts.isCurrentStart()) {
    clearTimeout(qrTimer);
    closeWaSocket(sock);
    return { message: LOGIN_REPLACED };
  }

  const login: ActiveLogin = {
    accountId,
    sock,
    startedAt: Date.now(),
    connected: false,
    waitPromise: Promise.resolve(),
    qrUpdate: createDeferred<void>(),
    assertCredentialPersistenceCurrent: opts.assertCredentialPersistenceCurrent,
  };
  operationOwner.current = login;
  activeLogins.set(accountId, login);
  if (pendingQr) {
    updateLoginQrState(login, pendingQr);
  }
  login.waitPromise = waitForConnection(login, {
    sock,
    authDir,
    isLegacyAuthDir,
    runtime: opts.runtime,
    verbose: opts.verbose,
    socketTiming,
    beforeCredentialPersistence,
  });

  try {
    return await waitForQrOrRecoveredLogin(login, authDir, qrReady.promise);
  } finally {
    clearTimeout(qrTimer);
  }
}

async function waitForQrOrRecoveredLogin(
  login: ActiveLogin,
  authDir: string,
  qrReady: Promise<"qr" | "timeout">,
) {
  const result = await Promise.race([
    qrReady,
    login.waitPromise.then(async () => {
      if (isCurrent(login)) {
        await waitForNextTask();
      }
      return "settled" as const;
    }),
    login.qrUpdate.promise.then(() => "updated" as const),
  ]);

  if (!isCurrent(login)) {
    return {
      message:
        result === "qr"
          ? "The WhatsApp QR code is no longer available. Start a new login to get another code."
          : LOGIN_REPLACED,
    };
  }
  if (result === "timeout") {
    resetActiveLogin(login);
    return { message: "Failed to get QR: Error: Timed out waiting for WhatsApp QR" };
  }
  if (!login.qrRenderPromise) {
    resetActiveLogin(login);
    if (login.connected) {
      const selfId = readWebSelfId(authDir);
      const who = selfId.e164 ?? selfId.jid ?? "unknown";
      return {
        message: `WhatsApp recovered the existing linked session (${who}).`,
        connected: true,
      };
    }
    return {
      message: login.error ? `WhatsApp login failed: ${login.error}` : "WhatsApp login failed.",
      ...(login.errorStatus === 401 ? { code: "signed-out" as const } : {}),
    };
  }

  try {
    const qrDataUrl = await login.qrRenderPromise;
    if (!isCurrent(login)) {
      return { message: LOGIN_REPLACED };
    }
    return { qrDataUrl, message: "Scan this QR in WhatsApp → Linked Devices." };
  } catch (err) {
    const message =
      err instanceof Error ? `Failed to render the WhatsApp QR: ${err.message}` : String(err);
    resetActiveLogin(login, message);
    return { message };
  }
}
