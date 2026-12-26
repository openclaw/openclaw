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

type LoginWaitOptions = Parameters<typeof waitForWhatsAppLoginResult>[0];
type WaSocket = Awaited<ReturnType<typeof createWaSocket>>;
type LoginOutcome = "timeout" | "ended" | { message: string };

export type QrLogin = {
  ready: ReturnType<typeof createDeferred<LoginOutcome>>;
  lifetime: AbortController;
  start: LoginStart;
  authDir: string;
  sock?: WaSocket;
  expiresAt?: number;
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

export const LINK_CLEARED =
  "The saved WhatsApp link was cleared. Start a new login and scan the QR code.";
export const LOGIN_REPLACED = "WhatsApp login was replaced by a newer request.";
const QR_UNAVAILABLE =
  "The WhatsApp QR code is no longer available. Start a new login to get another code.";
const ACTIVE_LOGIN_TTL_MS = 3 * 60_000;
const startingLogins = new Map<string, Set<LoginStart>>();
const activeLogins = new Map<string, QrLogin>();

export class LoginStart {
  private readonly starts: Set<LoginStart>;
  previousQrClosed = false;
  readonly isRetry: boolean;
  readonly finished = createDeferred<void>();
  replacement?: LoginStart;
  session?: QrLogin;
  cancellation?: string;

  constructor(readonly accountId: string) {
    this.starts = startingLogins.get(accountId) ?? new Set<LoginStart>();
    this.isRetry = this.starts.size > 0 || activeLogins.has(accountId);
    this.starts.add(this);
    startingLogins.set(accountId, this.starts);
  }

  isPending() {
    return this.starts.has(this);
  }

  assertPending() {
    if (!this.isPending()) {
      throw new Error(this.cancellation ?? LOGIN_REPLACED);
    }
  }

  retireOthers(cause: "published" | "connected" | "cleared") {
    const active = getActiveLogin(this.accountId)?.start;
    if (active !== this) {
      this.assertPending();
    }
    for (const other of [active, ...(startingLogins.get(this.accountId) ?? [])]) {
      if (other === this && cause === "published") {
        break;
      }
      if (other && other !== this && (other.session || cause !== "cleared")) {
        other.replacement = cause === "cleared" ? undefined : this;
        other.cancellation = cause === "cleared" ? LINK_CLEARED : undefined;
        other.finish();
        closeLogin(other.session);
      }
    }
  }

  publish(login: QrLogin) {
    if (login.lifetime.signal.aborted || (this.isRetry && login.error !== undefined)) {
      return false;
    }
    this.retireOthers(login.qrDataUrl ? "published" : "connected");
    this.starts.delete(this);
    if (login.qrDataUrl) {
      activeLogins.set(this.accountId, login);
    }
    return true;
  }

  finish() {
    this.finished.resolve();
    this.starts.delete(this);
    if (!this.starts.size && startingLogins.get(this.accountId) === this.starts) {
      startingLogins.delete(this.accountId);
    }
  }
}

export const getActiveLogin = (accountId: string) => activeLogins.get(accountId);
export const isLoginFresh = ({ expiresAt }: QrLogin) =>
  expiresAt !== undefined && Date.now() < expiresAt;
export const getLoginStart = (id: string) =>
  activeLogins.get(id)?.start ?? startingLogins.get(id)?.values().next().value;

export function closeLogin(login: QrLogin | undefined) {
  if (!login || login.lifetime.signal.aborted) {
    return;
  }
  login.lifetime.abort();
  login.ready.resolve("ended");
  if (activeLogins.get(login.start.accountId) === login) {
    activeLogins.delete(login.start.accountId);
    for (const pending of startingLogins.get(login.start.accountId) ?? []) {
      pending.previousQrClosed = true;
    }
  }
  if (!login.sock?.ws?.isClosed && !login.sock?.ws?.isClosing) {
    closeWaSocket(login.sock);
  }
}

async function updateLoginQrState(login: QrLogin, qr: string) {
  const render = renderQrPngDataUrl(qr);
  login.qrRenderPromise = render;
  const result = await render.catch((err: unknown) => ({
    message:
      err instanceof Error ? `Failed to render the WhatsApp QR: ${err.message}` : String(err),
  }));
  if (login.lifetime.signal.aborted || login.qrRenderPromise !== render) {
    return;
  }
  if (typeof result === "string") {
    login.qrDataUrl = result;
    login.qrUpdate.resolve();
    login.qrUpdate = createDeferred<void>();
  } else {
    login.ready.resolve(result);
  }
}

async function waitForConnection(login: QrLogin, options: LoginWaitOptions) {
  try {
    const result = await waitForWhatsAppLoginResult(options);
    if (result.outcome === "connected") {
      login.connected = !login.lifetime.signal.aborted;
    } else if (!login.lifetime.signal.aborted) {
      login.error = result.message;
      login.errorStatus = result.statusCode;
    }
  } catch (err) {
    if (!login.lifetime.signal.aborted) {
      login.error = err instanceof Error ? err.message : String(err);
    }
  }
  if (!login.lifetime.signal.aborted && !login.qrDataUrl) {
    await waitForNextTask();
    login.ready.resolve("ended");
  }
}

export async function openQrLogin(opts: {
  account: ResolvedWhatsAppAccount;
  runtime: RuntimeEnv;
  verbose: boolean;
  timeoutMs?: number;
  start: LoginStart;
  beforeBootstrapPersistence: (login?: QrLogin) => Promise<void>;
  assertCredentialPersistenceCurrent?: () => void;
}) {
  const { accountId, authDir, isLegacyAuthDir } = opts.account;
  const socketTiming = resolveWhatsAppSocketTiming();
  const login: QrLogin = {
    ready: createDeferred<LoginOutcome>(),
    lifetime: new AbortController(),
    start: opts.start,
    authDir,
    connected: false,
    waitPromise: Promise.resolve(),
    qrUpdate: createDeferred<void>(),
    assertCredentialPersistenceCurrent: opts.assertCredentialPersistenceCurrent,
  };
  opts.start.session = login;
  let expired = false;
  const timeoutMs = resolveTimerTimeoutMs(opts.timeoutMs, 30_000, 5000);
  const qrTimer = setTimeout(() => {
    expired = true;
    if (!login.qrRenderPromise) {
      login.ready.resolve("timeout");
    }
  }, timeoutMs);
  const attach = (sock: WaSocket) => {
    if (login.lifetime.signal.aborted) {
      closeWaSocket(sock);
      throw new Error(opts.start.cancellation ?? LOGIN_REPLACED);
    }
    login.sock = sock;
  };
  const beforeCredentialPersistence = async () => {
    if (!login.lifetime.signal.aborted && opts.start.isPending()) {
      return await opts.beforeBootstrapPersistence();
    }
    opts.assertCredentialPersistenceCurrent?.();
    if (login.lifetime.signal.aborted || !isLoginFresh(login)) {
      throw new Error("WhatsApp login is no longer active.");
    }
  };
  const onQr = (qr: string) => {
    if (!login.lifetime.signal.aborted) {
      void updateLoginQrState(login, qr);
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
    login.expiresAt = Date.now() + ACTIVE_LOGIN_TTL_MS;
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
      onAuthCleared: () => opts.start.retireOthers("cleared"),
      waitForConnection: async (socket, options) => {
        try {
          await waitForWaConnection(socket, options);
        } catch (err) {
          if (opts.start.isPending() && opts.start.isRetry) {
            onInitialQr = undefined;
            login.qrDataUrl = undefined;
            login.qrRenderPromise = undefined;
            if (expired) {
              login.ready.resolve("timeout");
            }
          }
          throw err;
        }
      },
    });
    await opts.beforeBootstrapPersistence();
    while (true) {
      const update = login.qrDataUrl ? undefined : login.qrUpdate.promise;
      const outcome = await Promise.race([login.ready.promise, update]);
      if (login.lifetime.signal.aborted) {
        return { message: opts.start.cancellation ?? QR_UNAVAILABLE };
      }
      if (outcome === "timeout") {
        return { message: "Failed to get QR: Error: Timed out waiting for WhatsApp QR" };
      }
      if (typeof outcome === "object") {
        logInfo(outcome.message);
        return outcome;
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
    const message = `WhatsApp recovered the existing linked session (${who}).`;
    login.confirmation = { connected: true, message };
    return login.confirmation;
  } catch (err) {
    return { message: `Failed to start WhatsApp login: ${String(err)}` };
  } finally {
    clearTimeout(qrTimer);
    if (activeLogins.get(accountId) !== login) {
      closeLogin(login);
    }
  }
}
