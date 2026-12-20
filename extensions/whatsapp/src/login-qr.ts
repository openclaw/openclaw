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
  getActiveLogin,
  isLoginFresh,
  LOGIN_REPLACED,
  openQrLogin,
  resetActiveLogin,
} from "./login-qr-session.js";
import {
  formatError,
  logoutWeb,
  readWebAuthExistsForDecision,
  readWebSelfId,
  WHATSAPP_AUTH_UNSTABLE_CODE,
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

const startingLogins = new Map<string, Set<symbol>>();
const qrLinkedAccounts = new Set<string>();

export async function startWebLoginWithQr(
  opts: StartOptions = {},
): Promise<StartWebLoginWithQrResult> {
  const cfg = await captureRuntimeConfigAsyncReader()();
  const account = resolveWhatsAppAccount({ cfg, accountId: opts.accountId });
  const starts = startingLogins.get(account.accountId) ?? new Set<symbol>();
  const start = Symbol("WhatsApp QR login");
  starts.add(start);
  startingLogins.set(account.accountId, starts);
  try {
    return await startLogin(account, opts, starts, start);
  } finally {
    if (starts.delete(start) && starts.size === 0) {
      startingLogins.delete(account.accountId);
    }
  }
}

async function startLogin(
  account: ResolvedWhatsAppAccount,
  opts: StartOptions,
  starts: Set<symbol>,
  start: symbol,
): Promise<StartWebLoginWithQrResult> {
  const runtime = opts.runtime ?? defaultRuntime;
  const isCurrentStart = () => starts.has(start);
  const beforeBootstrapPersistence = async () => {
    await opts.beforeCredentialPersistence?.();
    opts.assertCredentialPersistenceCurrent?.();
    if (!isCurrentStart()) {
      throw new Error(LOGIN_REPLACED);
    }
  };
  const authState = await readWebAuthExistsForDecision(account.authDir);
  opts.assertCredentialPersistenceCurrent?.();
  if (!isCurrentStart()) {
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
      if (!isCurrentStart()) {
        return { message: LOGIN_REPLACED };
      }
      if (!cleared) {
        return {
          message:
            "WhatsApp login failed: existing auth could not be cleared. Remove or fix the configured WhatsApp auth directory, then retry login.",
        };
      }
    } catch (err) {
      return {
        message: `WhatsApp login failed: ${formatError(err)}`,
      };
    }
  }

  for (const pending of starts) {
    if (pending === start) {
      break;
    }
    starts.delete(pending);
  }

  let existing = getActiveLogin(account.accountId);
  if (existing && opts.assertCredentialPersistenceCurrent) {
    try {
      if (!existing.assertCredentialPersistenceCurrent) {
        throw new Error("The active QR login has no Gateway account binding.");
      }
      existing.assertCredentialPersistenceCurrent();
    } catch {
      resetActiveLogin(existing);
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
  if (existing) {
    resetActiveLogin(existing);
  }

  return await openQrLogin({
    account,
    runtime,
    verbose: Boolean(opts.verbose),
    timeoutMs: opts.timeoutMs,
    isCurrentStart,
    beforeBootstrapPersistence,
    assertCredentialPersistenceCurrent: opts.assertCredentialPersistenceCurrent,
  });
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
  const login = getActiveLogin(account.accountId);
  if (!login) {
    return {
      connected: false,
      code: "qr-expired",
      message: "No active WhatsApp login in progress.",
    };
  }

  if (!isLoginFresh(login)) {
    resetActiveLogin(login);
    return {
      connected: false,
      code: "qr-expired",
      message: "The WhatsApp QR code expired. Start a new login to get another code.",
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
      resetActiveLogin(login, message);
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
      resetActiveLogin(login);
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
    message:
      "OpenClaw couldn’t confirm the WhatsApp connection yet. Check again, or get a new QR code if it expired.",
  };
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
