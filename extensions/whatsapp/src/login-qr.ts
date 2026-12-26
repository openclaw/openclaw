import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { mutateConfigFile } from "openclaw/plugin-sdk/config-mutation";
import { logInfo } from "openclaw/plugin-sdk/logging-core";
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
  getLoginStart,
  isLoginFresh,
  LINK_CLEARED,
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
      start.retireOthers("cleared");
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
  return await openQrLogin({
    account,
    runtime,
    verbose: Boolean(opts.verbose),
    timeoutMs: opts.timeoutMs,
    start,
    beforeBootstrapPersistence,
    assertCredentialPersistenceCurrent: opts.assertCredentialPersistenceCurrent,
  });
}

async function checkLinkedLogin(login: QrLogin) {
  const auth = await readWebAuthExistsForDecision(login.authDir);
  if (auth.outcome === "stable" && !auth.exists) {
    login.start.cancellation = LINK_CLEARED;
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
  const { accountId } = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  let start = getLoginStart(accountId);
  const followReplacements = !currentQrDataUrl || start?.isPending();
  const connectedAtEntry = start?.session?.connected ? start.session : undefined;
  const deadline = performance.now() + resolveTimerTimeoutMs(opts.timeoutMs, 120_000, 1000);
  let login: QrLogin | undefined;
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      break;
    }
    if (followReplacements && start?.replacement) {
      start = start.replacement;
      continue;
    }
    if (start?.isPending()) {
      if (currentQrDataUrl && start.previousQrClosed) {
        return qrExpired();
      }
      if (await raceWithTimeout(start.finished.promise, remaining, () => true)) {
        break;
      }
      if (!start.replacement && !start.cancellation && !start.session?.confirmation) {
        start = getLoginStart(accountId) ?? start;
      }
      continue;
    }
    if (!start?.session) {
      return qrExpired("No active WhatsApp login in progress.");
    }
    const expired = login !== start.session && !isLoginFresh(start.session);
    login = start.session;
    const { signal } = login.lifetime;
    if (expired || login.error !== undefined || signal.aborted) {
      closeLogin(login);
      const canRetry = followReplacements && !start.cancellation && !login.confirmation;
      const next = canRetry && getLoginStart(accountId);
      if (next) {
        start = next;
        continue;
      }
      if (expired) {
        return qrExpired("The WhatsApp QR code expired. Start a new login to get another code.");
      }
      if (login.error === undefined) {
        return login.confirmation ?? qrExpired(start.cancellation);
      }
      const loggedOut = login.errorStatus === 401;
      const message = loggedOut
        ? WHATSAPP_LOGGED_OUT_QR_MESSAGE
        : `WhatsApp login failed: ${login.error}`;
      logInfo(message);
      runtime.log(danger(message));
      return loggedOut
        ? { connected: false, code: "signed-out", message }
        : { connected: false, message };
    }
    const onClose = { signal, onAbort: () => "closed" as const };
    if (login === connectedAtEntry) {
      const check = checkLinkedLogin(login);
      const state = await raceWithTimeout(check, remaining, () => "unstable", onClose);
      if (signal.aborted) {
        continue;
      }
      if (state === "unstable") {
        break;
      }
    }
    if (login.connected) {
      login.confirmation = { connected: true, message: "✅ Linked! WhatsApp is ready." };
      login.start.retireOthers("connected");
      runtime.log(success(login.confirmation.message));
      closeLogin(login);
      qrLinkedAccounts.add(accountId);
      return login.confirmation;
    }
    if (login.qrDataUrl && currentQrDataUrl && login.qrDataUrl !== currentQrDataUrl) {
      return {
        connected: false,
        message: "QR refreshed. Scan the latest code in WhatsApp → Linked Devices.",
        qrDataUrl: login.qrDataUrl,
      };
    }

    const update = Promise.race([login.waitPromise, login.qrUpdate.promise]);
    const result = await raceWithTimeout(update, remaining, () => "timeout", onClose);
    if (result === "timeout") {
      break;
    }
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
