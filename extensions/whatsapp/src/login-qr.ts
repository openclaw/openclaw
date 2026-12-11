import { randomUUID } from "node:crypto";
import { setImmediate as waitForNextTask } from "node:timers/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { mutateConfigFile } from "openclaw/plugin-sdk/config-mutation";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { logInfo } from "openclaw/plugin-sdk/logging-core";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import {
  danger,
  info,
  success,
  defaultRuntime,
  type RuntimeEnv,
} from "openclaw/plugin-sdk/runtime-env";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { resolveWhatsAppAccount } from "./accounts.js";
import { getActiveWebListener } from "./active-listener.js";
import { closeWaSocket, WHATSAPP_LOGGED_OUT_QR_MESSAGE } from "./connection-controller.js";
import { waitForWhatsAppLoginResult } from "./login-result.js";
import { renderQrPngDataUrl } from "./qr-image.js";
import {
  createWaSocket,
  formatError,
  prepareWebAuthForLogin,
  readWebAuthExistsForDecision,
  readWebSelfId,
  WHATSAPP_AUTH_UNSTABLE_CODE,
} from "./session.js";
import { addWhatsAppLinkedOwner } from "./setup-finalize.js";
import { resolveWhatsAppSocketTiming, type WhatsAppSocketTimingOptions } from "./socket-timing.js";

type WaSocket = Awaited<ReturnType<typeof createWaSocket>>;
type StartWebLoginWithQrResult = {
  qrDataUrl?: string;
  message: string;
  connected?: boolean;
  code?: typeof WHATSAPP_AUTH_UNSTABLE_CODE | "signed-out";
};

type ActiveLogin = {
  authDir: string;
  isLegacyAuthDir: boolean;
  id: string;
  sock: WaSocket;
  startedAt: number;
  qr?: string;
  qrDataUrl?: string;
  qrDataUrlVersion?: number;
  qrVersion: number;
  connected: boolean;
  error?: string;
  errorStatus?: number;
  waitPromise: Promise<void>;
  qrUpdate: ReturnType<typeof createDeferred<void>>;
  qrRenderPromise: Promise<string> | null;
  verbose: boolean;
  runtime: RuntimeEnv;
  socketTiming: WhatsAppSocketTimingOptions;
  beforeCredentialPersistence?: () => Promise<void>;
  assertCredentialPersistenceCurrent?: () => void;
};

type LoginQrRaceResult =
  | { outcome: "qr"; qr: string }
  | { outcome: "connected" }
  | { outcome: "failed"; message: string };

const ACTIVE_LOGIN_TTL_MS = 3 * 60_000;
const activeLogins = new Map<string, ActiveLogin>();
// Accounts a QR login linked since their channel last started; that start records the number.
const qrLinkedAccounts = new Set<string>();

async function resetActiveLogin(accountId: string, reason?: string) {
  const login = activeLogins.get(accountId);
  if (login) {
    // Revoke the operation before closing its socket so close-triggered credential
    // work cannot race through with authority from the retired login instance.
    activeLogins.delete(accountId);
    closeWaSocket(login.sock);
  }
  if (reason) {
    logInfo(reason);
  }
}

function isLoginFresh(login: ActiveLogin) {
  return Date.now() - login.startedAt < ACTIVE_LOGIN_TTL_MS;
}

function notifyQrUpdate(login: ActiveLogin) {
  const previous = login.qrUpdate;
  login.qrUpdate = createDeferred<void>();
  previous.resolve();
}

function updateLoginQrState(accountId: string, login: ActiveLogin, qr: string, notify = false) {
  login.qr = qr;
  login.qrVersion += 1;
  // A rotated QR must not join the previous version's in-flight render.
  login.qrRenderPromise = null;
  if (notify) {
    notifyQrUpdate(login);
  }
  void ensureQrDataUrl({
    accountId,
    loginId: login.id,
    qr,
    qrVersion: login.qrVersion,
  }).catch(() => {
    // Background rendering must not clobber the active login; foreground callers report errors.
  });
}

async function ensureQrDataUrl(params: {
  accountId: string;
  loginId: string;
  qr: string;
  qrVersion: number;
}): Promise<string> {
  const current = activeLogins.get(params.accountId);
  if (
    current?.id !== params.loginId ||
    current.qrVersion !== params.qrVersion ||
    current.qr !== params.qr
  ) {
    return await renderQrPngDataUrl(params.qr);
  }

  if (current.qrDataUrl && current.qrDataUrlVersion === params.qrVersion) {
    return current.qrDataUrl;
  }

  if (current.qrRenderPromise) {
    return await current.qrRenderPromise;
  }

  const renderPromise = (async () => {
    const dataUrl = await renderQrPngDataUrl(params.qr);
    const latest = activeLogins.get(params.accountId);
    if (
      latest?.id === params.loginId &&
      latest.qrVersion === params.qrVersion &&
      latest.qr === params.qr
    ) {
      latest.qrDataUrl = dataUrl;
      latest.qrDataUrlVersion = params.qrVersion;
      notifyQrUpdate(latest);
    }
    return dataUrl;
  })();

  current.qrRenderPromise = renderPromise;
  try {
    return await renderPromise;
  } finally {
    const latest = activeLogins.get(params.accountId);
    if (latest?.id === params.loginId && latest.qrRenderPromise === renderPromise) {
      latest.qrRenderPromise = null;
    }
  }
}

function attachLoginWaiter(accountId: string, login: ActiveLogin) {
  login.waitPromise = waitForWhatsAppLoginResult({
    sock: login.sock,
    isLegacyAuthDir: login.isLegacyAuthDir,
    verbose: login.verbose,
    runtime: login.runtime,
    socketOptions: {
      authDir: login.authDir,
      ...login.socketTiming,
      beforeCredentialPersistence: login.beforeCredentialPersistence,
      onQr: (qr) => {
        const current = activeLogins.get(accountId);
        if (!current || current.id !== login.id) {
          return;
        }
        updateLoginQrState(accountId, current, qr, true);
      },
    },
    onSocketReplaced: (sock) => {
      const current = activeLogins.get(accountId);
      if (current?.id === login.id) {
        current.sock = sock;
        current.connected = false;
        current.error = undefined;
        current.errorStatus = undefined;
      }
    },
  })
    .then((result) => {
      const current = activeLogins.get(accountId);
      if (current?.id !== login.id) {
        return;
      }
      if (result.outcome === "connected") {
        current.sock = result.sock;
        current.connected = true;
        return;
      }
      current.error = result.message;
      current.errorStatus = result.statusCode;
    })
    .catch((err: unknown) => {
      const current = activeLogins.get(accountId);
      if (current?.id !== login.id) {
        return;
      }
      current.error = err instanceof Error ? err.message : String(err);
      current.errorStatus = undefined;
    });
}

async function waitForQrOrRecoveredLogin(params: {
  accountId: string;
  login: ActiveLogin;
  qrResult: Promise<LoginQrRaceResult>;
}): Promise<LoginQrRaceResult> {
  const readLoginResult = (fallbackMessage: string): LoginQrRaceResult => {
    const current = activeLogins.get(params.accountId);
    if (current?.id !== params.login.id) {
      return {
        outcome: "failed",
        message: "WhatsApp login was replaced by a newer request.",
      };
    }
    if (current.qr) {
      return { outcome: "qr", qr: current.qr };
    }
    if (current.connected) {
      return { outcome: "connected" };
    }
    return {
      outcome: "failed",
      message: current.error ? `WhatsApp login failed: ${current.error}` : fallbackMessage,
    };
  };
  const loginResult = params.login.waitPromise.then(async () => {
    if (activeLogins.get(params.accountId)?.id === params.login.id) {
      // A QR may already be queued for the next task even if the login waiter won first.
      await waitForNextTask();
    }
    return readLoginResult("WhatsApp login failed.");
  });
  const qrUpdateResult = params.login.qrUpdate.promise.then(() =>
    readLoginResult("WhatsApp QR update ended without an active QR."),
  );

  return await Promise.race([params.qrResult, loginResult, qrUpdateResult]);
}

export async function startWebLoginWithQr(
  opts: {
    verbose?: boolean;
    timeoutMs?: number;
    force?: boolean;
    accountId?: string;
    runtime?: RuntimeEnv;
    beforeCredentialPersistence?: () => Promise<void>;
    assertCredentialPersistenceCurrent?: () => void;
  } = {},
): Promise<StartWebLoginWithQrResult> {
  const runtime = opts.runtime ?? defaultRuntime;
  const beforeBootstrapPersistence = async () => {
    await opts.beforeCredentialPersistence?.();
    opts.assertCredentialPersistenceCurrent?.();
  };
  const cfg = await captureRuntimeConfigAsyncReader()();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const socketTiming = resolveWhatsAppSocketTiming();
  let preparation: Awaited<ReturnType<typeof prepareWebAuthForLogin>>;
  try {
    preparation = await prepareWebAuthForLogin({
      authDir: account.authDir,
      isLegacyAuthDir: account.isLegacyAuthDir,
      mode: opts.force ? "clear-existing" : "preserve-linked",
      runtime,
      ...(opts.beforeCredentialPersistence || opts.assertCredentialPersistenceCurrent
        ? { beforeCredentialPersistence: beforeBootstrapPersistence }
        : {}),
    });
  } catch (err) {
    return {
      message: `WhatsApp login failed: ${formatError(err)}`,
    };
  }
  if (preparation === "unstable") {
    return {
      code: WHATSAPP_AUTH_UNSTABLE_CODE,
      message: "WhatsApp auth state is still stabilizing. Retry login in a moment.",
    };
  }
  if (preparation === "not-cleared") {
    return {
      message:
        "WhatsApp login failed: existing auth could not be cleared. Remove or fix the configured WhatsApp auth directory, then retry login.",
    };
  }
  const authState = await readWebAuthExistsForDecision(account.authDir);
  opts.assertCredentialPersistenceCurrent?.();
  if (authState.outcome === "unstable") {
    return {
      code: WHATSAPP_AUTH_UNSTABLE_CODE,
      message: "WhatsApp auth state is still stabilizing. Retry login in a moment.",
    };
  }
  if (authState.exists && !opts.force && getActiveWebListener(account.accountId)) {
    const selfId = readWebSelfId(account.authDir);
    const who = selfId.e164 ?? selfId.jid ?? "unknown";
    return {
      connected: true,
      message: `WhatsApp is already linked (${who}). Say “relink” if you want a fresh QR.`,
    };
  }
  let existing = activeLogins.get(account.accountId);
  if (existing && opts.assertCredentialPersistenceCurrent) {
    try {
      if (!existing.assertCredentialPersistenceCurrent) {
        throw new Error("The active QR login has no Gateway account binding.");
      }
      existing.assertCredentialPersistenceCurrent();
    } catch {
      await resetActiveLogin(account.accountId);
      existing = undefined;
    }
  }
  if (
    !opts.force &&
    existing &&
    isLoginFresh(existing) &&
    !existing.connected &&
    existing.error === undefined &&
    existing.qrDataUrl
  ) {
    return {
      qrDataUrl: existing.qrDataUrl,
      message: "QR already active. Scan it in WhatsApp → Linked Devices.",
    };
  }

  await resetActiveLogin(account.accountId);

  const qrReady = createDeferred<LoginQrRaceResult>();

  // Socket bootstrap may outlive the deadline before any waiter can attach.
  const qrTimer = setTimeout(
    () => {
      qrReady.resolve({
        outcome: "failed",
        message: "Failed to get QR: Error: Timed out waiting for WhatsApp QR",
      });
    },
    resolveTimerTimeoutMs(opts.timeoutMs, 30_000, 5000),
  );

  let sock: WaSocket;
  let pendingQr: string | null = null;
  const loginId = randomUUID();
  const operationOwner: { current?: ActiveLogin } = {};
  const beforeCredentialPersistence = async () => {
    const login = operationOwner.current;
    if (!login) {
      await beforeBootstrapPersistence();
      return;
    }
    opts.assertCredentialPersistenceCurrent?.();
    if (activeLogins.get(account.accountId) !== login || !isLoginFresh(login)) {
      throw new Error("WhatsApp login is no longer active.");
    }
  };
  try {
    sock = await createWaSocket(false, Boolean(opts.verbose), {
      authDir: account.authDir,
      ...socketTiming,
      beforeCredentialPersistence,
      onQr: (qr: string) => {
        pendingQr = qr;
        const current = activeLogins.get(account.accountId);
        if (current && current.id === loginId) {
          updateLoginQrState(account.accountId, current, qr);
        }
        clearTimeout(qrTimer);
        qrReady.resolve({ outcome: "qr", qr });
        runtime.log(info("WhatsApp QR received."));
      },
    });
  } catch (err) {
    clearTimeout(qrTimer);
    await resetActiveLogin(account.accountId);
    return {
      message: `Failed to start WhatsApp login: ${String(err)}`,
    };
  }
  const nextLogin: ActiveLogin = {
    authDir: account.authDir,
    isLegacyAuthDir: account.isLegacyAuthDir,
    id: loginId,
    sock,
    startedAt: Date.now(),
    connected: false,
    waitPromise: Promise.resolve(),
    qrVersion: 0,
    qrUpdate: createDeferred<void>(),
    qrRenderPromise: null,
    verbose: Boolean(opts.verbose),
    runtime,
    socketTiming,
    beforeCredentialPersistence,
    assertCredentialPersistenceCurrent: opts.assertCredentialPersistenceCurrent,
  };
  try {
    // Bootstrap authority is checked immediately before ownership transfers to
    // this exact login instance; stale, expired, or replaced instances fail later writes.
    await beforeBootstrapPersistence();
  } catch (err) {
    clearTimeout(qrTimer);
    closeWaSocket(sock);
    return {
      message: `Failed to start WhatsApp login: ${String(err)}`,
    };
  }
  operationOwner.current = nextLogin;
  activeLogins.set(account.accountId, nextLogin);
  if (pendingQr) {
    updateLoginQrState(account.accountId, nextLogin, pendingQr);
  }
  attachLoginWaiter(account.accountId, nextLogin);

  const loginStartResult = await waitForQrOrRecoveredLogin({
    accountId: account.accountId,
    login: nextLogin,
    qrResult: qrReady.promise,
  });
  clearTimeout(qrTimer);

  if (loginStartResult.outcome === "connected") {
    const selfId = readWebSelfId(account.authDir);
    const who = selfId.e164 ?? selfId.jid ?? "unknown";
    await resetActiveLogin(account.accountId);
    return {
      message: `WhatsApp recovered the existing linked session (${who}).`,
      connected: true,
    };
  }

  if (loginStartResult.outcome === "failed") {
    await resetActiveLogin(account.accountId);
    return {
      message: loginStartResult.message,
      ...(nextLogin.errorStatus === 401 ? { code: "signed-out" as const } : {}),
    };
  }

  const qr = nextLogin.qr ?? loginStartResult.qr;
  const qrVersion = nextLogin.qrVersion;
  if (qrVersion === 0) {
    await resetActiveLogin(account.accountId);
    return {
      message: "Failed to capture the active WhatsApp QR. Ask me to generate a new one.",
    };
  }

  let qrDataUrl: string;
  try {
    qrDataUrl = await ensureQrDataUrl({
      accountId: account.accountId,
      loginId: nextLogin.id,
      qr,
      qrVersion,
    });
  } catch (err) {
    const message =
      err instanceof Error ? `Failed to render the WhatsApp QR: ${err.message}` : String(err);
    await resetActiveLogin(account.accountId, message);
    return { message };
  }
  return {
    qrDataUrl,
    message: "Scan this QR in WhatsApp → Linked Devices.",
  };
}

export async function waitForWebLogin(
  opts: {
    timeoutMs?: number;
    runtime?: RuntimeEnv;
    accountId?: string;
    currentQrDataUrl?: string;
  } = {},
): Promise<{
  connected: boolean;
  message: string;
  qrDataUrl?: string;
  code?: "qr-expired" | "wait-timeout" | "signed-out";
}> {
  const runtime = opts.runtime ?? defaultRuntime;
  const cfg = await captureRuntimeConfigAsyncReader()();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const activeLogin = activeLogins.get(account.accountId);
  if (!activeLogin) {
    return {
      connected: false,
      code: "qr-expired",
      message: "No active WhatsApp login in progress.",
    };
  }

  const login = activeLogin;
  if (!isLoginFresh(login)) {
    await resetActiveLogin(account.accountId);
    return {
      connected: false,
      code: "qr-expired",
      message: "The login QR expired. Ask me to generate a new one.",
    };
  }
  const timeoutMs = resolveTimerTimeoutMs(opts.timeoutMs, 120_000, 1000);
  const deadline = performance.now() + timeoutMs;
  const currentQrDataUrl = opts.currentQrDataUrl;

  while (true) {
    if (login.error) {
      const message =
        login.errorStatus === 401
          ? WHATSAPP_LOGGED_OUT_QR_MESSAGE
          : `WhatsApp login failed: ${login.error}`;
      await resetActiveLogin(account.accountId, message);
      runtime.log(danger(message));
      return {
        connected: false,
        message,
        ...(login.errorStatus === 401 ? { code: "signed-out" as const } : {}),
      };
    }

    if (login.connected) {
      const message = "✅ Linked! WhatsApp is ready.";
      runtime.log(success(message));
      await resetActiveLogin(account.accountId);
      qrLinkedAccounts.add(account.accountId);
      return { connected: true, message };
    }

    if (login.qrDataUrl && currentQrDataUrl && login.qrDataUrl !== currentQrDataUrl) {
      return {
        connected: false,
        message: "QR refreshed. Scan the latest code in WhatsApp → Linked Devices.",
        qrDataUrl: login.qrDataUrl,
      };
    }

    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      break;
    }
    const result = await raceWithTimeout(
      Promise.race([
        login.waitPromise.then(() => "done" as const),
        login.qrUpdate.promise.then(() => "qr-update" as const),
      ]),
      remaining,
      () => "timeout" as const,
    );

    if (result === "timeout") {
      break;
    }

    if (result === "qr-update" || login.connected || login.error) {
      continue;
    }
    return { connected: false, code: "qr-expired", message: "Login ended without a connection." };
  }
  return {
    connected: false,
    code: "wait-timeout",
    message: "Still waiting for the QR scan. Let me know when you’ve scanned it.",
  };
}

/**
 * Called as a channel starts. After a QR link on the owner's own phone, admits the linked number
 * through the config writer; allowlist changes reload without restarting the channel.
 */
export async function recordQrLinkedOwner(params: {
  cfg: OpenClawConfig;
  accountId: string;
  e164: string | null;
}): Promise<void> {
  const { accountId, e164 } = params;
  if (
    !qrLinkedAccounts.delete(accountId) ||
    !e164 ||
    !addWhatsAppLinkedOwner(params.cfg, accountId, e164)
  ) {
    return;
  }
  await mutateConfigFile({
    afterWrite: { mode: "auto" },
    mutate: (draft) => {
      const next = addWhatsAppLinkedOwner(draft, accountId, e164);
      if (next) {
        draft.channels = next.channels;
      }
    },
  });
}
