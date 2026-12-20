import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { mutateConfigFile } from "openclaw/plugin-sdk/config-mutation";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { danger, defaultRuntime, success, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { resolveWhatsAppAccount, type ResolvedWhatsAppAccount } from "./accounts.js";
import { getActiveWebListener } from "./active-listener.js";
import { WHATSAPP_LOGGED_OUT_QR_MESSAGE } from "./connection-controller.js";
import {
  closeLogin,
  getActiveLogin,
  isLoginFresh,
  LOGIN_REPLACED,
  openQrLogin,
  LoginStart,
  type QrLogin,
} from "./login-qr-session.js";
import {
  formatError,
  logoutWeb,
  readWebAuthExistsForDecision,
  readWebSelfId,
  WHATSAPP_AUTH_UNSTABLE_CODE,
  WhatsAppAuthUnstableError,
} from "./session.js";
import { addWhatsAppLinkedOwner } from "./setup-finalize.js";

type StartWebLoginWithQrResult = {
  qrDataUrl?: string;
  message: string;
  connected?: boolean;
  code?: typeof WHATSAPP_AUTH_UNSTABLE_CODE | "signed-out";
};

type StartOptions = {
  verbose?: boolean;
  timeoutMs?: number;
  force?: boolean;
  accountId?: string;
  runtime?: RuntimeEnv;
  beforeCredentialPersistence?: () => Promise<void>;
  assertCredentialPersistenceCurrent?: () => void;
};

const qrLinkedAccounts = new Set<string>();

export async function startWebLoginWithQr(
  opts: StartOptions = {},
): Promise<StartWebLoginWithQrResult> {
  const cfg = await captureRuntimeConfigAsyncReader()();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const start = new LoginStart(account.accountId);
  return await startLogin(account, opts, start).finally(() => start.finish());
}

async function startLogin(
  account: ResolvedWhatsAppAccount,
  opts: StartOptions,
  start: LoginStart,
): Promise<StartWebLoginWithQrResult> {
  const runtime = opts.runtime ?? defaultRuntime;
  const beforeBootstrapPersistence = async (login?: QrLogin) => {
    await opts.beforeCredentialPersistence?.();
    if (login?.connected) {
      if ((await checkLinkedLogin(login)) === "unstable") {
        throw new WhatsAppAuthUnstableError();
      }
      await opts.beforeCredentialPersistence?.();
    }
    opts.assertCredentialPersistenceCurrent?.();
    start.assertPending();
    start.auth.reads.clear();
  };
  const authState = await readWebAuthExistsForDecision(account.authDir);
  opts.assertCredentialPersistenceCurrent?.();
  if (!start.isPending()) {
    return { message: LOGIN_REPLACED };
  }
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
  if (authState.exists && opts.force) {
    try {
      const cleared = await logoutWeb({
        authDir: account.authDir,
        isLegacyAuthDir: account.isLegacyAuthDir,
        runtime,
        beforeCredentialPersistence: beforeBootstrapPersistence,
      });
      if (!start.isPending()) {
        return { message: LOGIN_REPLACED };
      }
      if (!cleared) {
        return {
          message:
            "WhatsApp login failed: existing auth could not be cleared. Remove or fix the configured WhatsApp auth directory, then retry login.",
        };
      }
      const linked = getActiveLogin(account.accountId);
      if (linked?.connected) {
        closeLogin(linked);
      }
    } catch (err) {
      return { message: `WhatsApp login failed: ${formatError(err)}` };
    }
  }

  let existing = getActiveLogin(account.accountId);
  if (existing && (!isLoginFresh(existing) || existing.error !== undefined)) {
    closeLogin(existing);
    existing = undefined;
  }
  if (existing && opts.assertCredentialPersistenceCurrent) {
    try {
      if (!existing.assertCredentialPersistenceCurrent) {
        throw new Error("The active QR login has no Gateway account binding.");
      }
      existing.assertCredentialPersistenceCurrent();
    } catch {
      closeLogin(existing);
      existing = undefined;
    }
  }
  if (!opts.force && existing?.qrDataUrl && !existing.connected) {
    return {
      qrDataUrl: existing.qrDataUrl,
      message: "QR already active. Scan it in WhatsApp → Linked Devices.",
    };
  }
  const result = await openQrLogin({
    account,
    runtime,
    verbose: Boolean(opts.verbose),
    timeoutMs: opts.timeoutMs,
    start,
    beforeBootstrapPersistence,
    assertCredentialPersistenceCurrent: opts.assertCredentialPersistenceCurrent,
  });
  const previous = getActiveLogin(account.accountId);
  if (start.isPending() && previous?.connected) {
    await checkLinkedLogin(previous);
  }
  return result;
}

async function checkLinkedLogin(login: QrLogin) {
  const { reads } = login.start.auth;
  let auth, current;
  do {
    const read = readWebAuthExistsForDecision(login.authDir);
    reads.add(read);
    try {
      auth = await read;
    } finally {
      current = reads.delete(read);
    }
  } while (!current && !login.closed);
  if (auth.outcome === "stable" && !auth.exists) {
    login.error = "The saved WhatsApp link was cleared. Start a new login and scan the QR code.";
    closeLogin(login);
  }
  return auth.outcome;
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
  const { runtime = defaultRuntime, currentQrDataUrl } = opts;
  const cfg = await captureRuntimeConfigAsyncReader()();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const login = getActiveLogin(account.accountId);
  if (!login) {
    return qrExpired("No active WhatsApp login in progress.");
  }
  if (!isLoginFresh(login)) {
    closeLogin(login);
    return qrExpired("The WhatsApp QR code expired. Start a new login to get another code.");
  }
  const alreadyConnected = login.connected;
  const deadline = performance.now() + resolveTimerTimeoutMs(opts.timeoutMs, 120_000, 1000);

  while (true) {
    if (login.error) {
      const message =
        login.errorStatus === 401
          ? WHATSAPP_LOGGED_OUT_QR_MESSAGE
          : `WhatsApp login failed: ${login.error}`;
      closeLogin(login, message);
      runtime.log(danger(message));
      return {
        connected: false,
        message,
        ...(login.errorStatus === 401 ? { code: "signed-out" as const } : {}),
      };
    }

    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      break;
    }
    if (login.connected && (alreadyConnected || login.start.auth.overlapped)) {
      const state = await raceWithTimeout(checkLinkedLogin(login), remaining, () => "unstable");
      if (state === "unstable" && !login.closed) {
        break;
      }
    }
    if (login.closed) {
      return login.confirmation ?? qrExpired(login.error);
    }
    if (login.connected) {
      login.confirmation = { connected: true, message: "✅ Linked! WhatsApp is ready." };
      runtime.log(success(login.confirmation.message));
      closeLogin(login);
      qrLinkedAccounts.add(account.accountId);
      return login.confirmation;
    }

    if (login.qrDataUrl && currentQrDataUrl && login.qrDataUrl !== currentQrDataUrl) {
      return {
        connected: false,
        message: "QR refreshed. Scan the latest code in WhatsApp → Linked Devices.",
        qrDataUrl: login.qrDataUrl,
      };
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
    return qrExpired();
  }
  return {
    connected: false,
    code: "wait-timeout" as const,
    message:
      "OpenClaw couldn’t confirm the WhatsApp connection yet. Check again, or get a new QR code if it expired.",
  };
}

function qrExpired(message = "Login ended without a connection.") {
  return { connected: false, code: "qr-expired" as const, message };
}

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
