import { setImmediate as waitForNextTask } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { logInfo } from "openclaw/plugin-sdk/logging-core";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { info, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import type { ResolvedWhatsAppAccount } from "./accounts.js";
import { closeWaSocket, waitForWhatsAppLoginResult } from "./connection-controller.js";
import { renderQrPngDataUrl } from "./qr-image.js";
import { createWaSocket, readWebSelfId, waitForWaConnection } from "./session.js";
import { resolveWhatsAppSocketTiming } from "./socket-timing.js";

type WaSocket = Awaited<ReturnType<typeof createWaSocket>>;
type LoginOutcome = "timeout" | "ended" | { renderError: unknown };

export type QrLogin = {
  ready: ReturnType<typeof createDeferred<LoginOutcome>>;
  closed: boolean;
  start: LoginStart;
  authDir: string;
  sock?: WaSocket;
  startedAt: number;
  qrDataUrl?: string;
  qrRenderPromise?: Promise<string>;
  connected: boolean;
  confirmation?: { connected: true; message: string };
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
  start: LoginStart;
  beforeBootstrapPersistence: (login?: QrLogin) => Promise<void>;
  assertCredentialPersistenceCurrent?: () => void;
};

export const LOGIN_REPLACED = "WhatsApp login was replaced by a newer request.";
const QR_TIMEOUT_MESSAGE = "Failed to get QR: Error: Timed out waiting for WhatsApp QR";
const ACTIVE_LOGIN_TTL_MS = 3 * 60_000;
const startingLogins = new Map<string, Set<LoginStart>>();
const activeLogins = new Map<string, QrLogin>();

export class LoginStart {
  private readonly starts: Set<LoginStart>;
  readonly auth: { reads: Set<Promise<unknown>>; overlapped: boolean };
  session?: QrLogin;

  constructor(readonly accountId: string) {
    this.starts = startingLogins.get(accountId) ?? new Set<LoginStart>();
    const previous = activeLogins.get(accountId)?.start ?? this.starts.values().next().value;
    this.auth = previous?.auth ?? { reads: new Set(), overlapped: false };
    this.auth.overlapped = previous !== undefined;
    this.starts.add(this);
    startingLogins.set(accountId, this.starts);
  }

  isPending() {
    return this.starts.has(this);
  }

  assertPending() {
    if (!this.isPending()) {
      throw new Error(LOGIN_REPLACED);
    }
  }

  replacesLogin() {
    return activeLogins.has(this.accountId) || this.starts.values().next().value !== this;
  }

  publish(login: QrLogin) {
    this.assertPending();
    if (login.closed || (this.replacesLogin() && login.error !== undefined)) {
      return false;
    }
    for (const pending of this.starts) {
      this.starts.delete(pending);
      if (pending === this) {
        break;
      }
      closeLogin(pending.session);
    }
    closeLogin(activeLogins.get(this.accountId));
    if (login.qrDataUrl) {
      activeLogins.set(this.accountId, login);
    }
    return true;
  }

  finish() {
    this.starts.delete(this);
    if (!this.starts.size && startingLogins.get(this.accountId) === this.starts) {
      startingLogins.delete(this.accountId);
    }
  }
}

export const getActiveLogin = (accountId: string) => activeLogins.get(accountId);

export function closeLogin(login: QrLogin | undefined, reason?: string) {
  if (!login || login.closed) {
    return;
  }
  login.closed = true;
  login.ready.resolve("ended");
  if (activeLogins.get(login.start.accountId) === login) {
    activeLogins.delete(login.start.accountId);
  }
  if (!login.sock?.ws?.isClosed && !login.sock?.ws?.isClosing) {
    closeWaSocket(login.sock);
  }
  if (reason) {
    logInfo(reason);
  }
}

export const isLoginFresh = (login: QrLogin) => Date.now() - login.startedAt < ACTIVE_LOGIN_TTL_MS;

function updateLoginQrState(login: QrLogin, qr: string) {
  const render = renderQrPngDataUrl(qr);
  login.qrRenderPromise = render;
  void render
    .then((dataUrl) => {
      if (!login.closed && login.qrRenderPromise === render) {
        login.qrDataUrl = dataUrl;
        login.qrUpdate.resolve();
        login.qrUpdate = createDeferred<void>();
      }
    })
    .catch((renderError: unknown) => {
      if (!login.closed && login.qrRenderPromise === render) {
        login.ready.resolve({ renderError });
      }
    });
}

async function waitForConnection(
  login: QrLogin,
  options: Parameters<typeof waitForWhatsAppLoginResult>[0],
) {
  try {
    const result = await waitForWhatsAppLoginResult(options);
    if (result.outcome === "connected") {
      login.connected = !login.closed;
    } else if (!login.closed) {
      login.error = result.message;
      login.errorStatus = result.statusCode;
    }
  } catch (err) {
    if (!login.closed) {
      login.error = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (!login.closed && !login.qrDataUrl) {
      await waitForNextTask();
      login.ready.resolve("ended");
    }
  }
}

export async function openQrLogin(opts: LoginOptions) {
  const { accountId, authDir, isLegacyAuthDir } = opts.account;
  const socketTiming = resolveWhatsAppSocketTiming();
  const ready = createDeferred<LoginOutcome>();
  const qrTimer = setTimeout(
    () => ready.resolve("timeout"),
    resolveTimerTimeoutMs(opts.timeoutMs, 30_000, 5000),
  );
  const login: QrLogin = {
    ready,
    closed: false,
    start: opts.start,
    authDir,
    startedAt: Date.now(),
    connected: false,
    waitPromise: Promise.resolve(),
    qrUpdate: createDeferred<void>(),
    assertCredentialPersistenceCurrent: opts.assertCredentialPersistenceCurrent,
  };
  opts.start.session = login;
  const attach = (sock: WaSocket) => {
    if (login.closed) {
      closeWaSocket(sock);
      throw new Error(LOGIN_REPLACED);
    }
    login.sock = sock;
  };
  const beforeCredentialPersistence = async () => {
    if (!login.closed && opts.start.isPending()) {
      return await opts.beforeBootstrapPersistence();
    }
    opts.assertCredentialPersistenceCurrent?.();
    if (login.closed || !isLoginFresh(login)) {
      throw new Error("WhatsApp login is no longer active.");
    }
  };
  const onQr = (qr: string) => {
    if (!login.closed) {
      updateLoginQrState(login, qr);
      opts.runtime.log(info("WhatsApp QR received."));
    }
  };
  let onInitialQr: typeof onQr | undefined = onQr;
  try {
    const sock = await createWaSocket(false, opts.verbose, {
      authDir,
      ...socketTiming,
      beforeCredentialPersistence,
      onQr: (qr) => onInitialQr?.(qr),
    });
    attach(sock);
    login.waitPromise = waitForConnection(login, {
      sock,
      authDir,
      isLegacyAuthDir,
      runtime: opts.runtime,
      verbose: opts.verbose,
      socketTiming,
      beforeCredentialPersistence,
      onQr,
      onSocketReplaced: attach,
      waitForConnection: async (socket, options) => {
        try {
          await waitForWaConnection(socket, options);
        } catch (err) {
          if (opts.start.isPending() && opts.start.replacesLogin()) {
            onInitialQr = undefined;
            login.qrDataUrl = undefined;
            login.qrRenderPromise = undefined;
          }
          throw err;
        }
      },
    });
    await opts.beforeBootstrapPersistence();

    while (true) {
      const outcome = await Promise.race([
        ready.promise,
        login.qrDataUrl ? undefined : login.qrUpdate.promise,
      ]);
      if (login.closed) {
        return {
          message:
            "The WhatsApp QR code is no longer available. Start a new login to get another code.",
        };
      }
      if (outcome === "timeout") {
        return { message: QR_TIMEOUT_MESSAGE };
      }
      if (typeof outcome === "object") {
        const err = outcome.renderError;
        const message =
          err instanceof Error ? `Failed to render the WhatsApp QR: ${err.message}` : String(err);
        closeLogin(login, message);
        return { message };
      }
      await opts.beforeBootstrapPersistence(login);
      if (outcome === "ended" || login.qrDataUrl) {
        break;
      }
    }
    if ((!login.qrDataUrl && !login.connected) || !opts.start.publish(login)) {
      return {
        message: login.error ? `WhatsApp login failed: ${login.error}` : "WhatsApp login failed.",
        ...(login.errorStatus === 401 ? { code: "signed-out" as const } : {}),
      };
    }
    if (login.qrDataUrl) {
      return { qrDataUrl: login.qrDataUrl, message: "Scan this QR in WhatsApp → Linked Devices." };
    }
    const selfId = readWebSelfId(authDir);
    const who = selfId.e164 ?? selfId.jid ?? "unknown";
    return {
      message: `WhatsApp recovered the existing linked session (${who}).`,
      connected: true,
    };
  } catch (err) {
    return { message: `Failed to start WhatsApp login: ${String(err)}` };
  } finally {
    clearTimeout(qrTimer);
    if (activeLogins.get(accountId) !== login) {
      closeLogin(login);
    }
  }
}
