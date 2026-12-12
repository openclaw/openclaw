import { logInfo } from "openclaw/plugin-sdk/logging-core";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { danger, success, defaultRuntime, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { resolveWhatsAppAccount } from "./accounts.js";
import {
  prepareWebAuthForLogin,
  restoreCredsFromBackupIfNeeded,
  WhatsAppAuthUnstableError,
} from "./auth-store.js";
import { closeWaSocket } from "./connection-controller.js";
import { formatWhatsAppAccountCommand, prepareWebAuthForLoginOrThrow } from "./login-auth.js";
import { createLoginPersistence, waitForWhatsAppLoginResult } from "./login-result.js";
import { createPhonePairing, normalizeWhatsAppPairingPhoneNumber } from "./phone-code.js";
import { renderQrTerminal } from "./qr-terminal.js";
import { createWaSocket, WHATSAPP_PHONE_CODE_BROWSER, waitForWaConnection } from "./session.js";
import { resolveWhatsAppSocketTiming } from "./socket-timing.js";

const QR_LINK_INSTRUCTION = "Open the WhatsApp app, go to Linked Devices, then scan this QR:";
const CLEAR_TERMINAL = "\x1b[2J\x1b[H";
const PHONE_CODE_PAIRING_READY_TIMEOUT_MS = 5 * 60_000;

function terminalQrHandler(runtime: RuntimeEnv) {
  let qrVersion = 0;
  return (qr: string) => {
    const currentQrVersion = ++qrVersion;
    void renderQrTerminal(qr, { small: true })
      .then((output) => {
        if (currentQrVersion !== qrVersion) {
          return;
        }
        const refreshPrefix = currentQrVersion > 1 && process.stdout.isTTY ? CLEAR_TERMINAL : "";
        const renderedQr = output.endsWith("\n") ? output.slice(0, -1) : output;
        runtime.log(`${refreshPrefix}${QR_LINK_INSTRUCTION}\n${renderedQr}`);
      })
      .catch((err: unknown) => {
        if (currentQrVersion !== qrVersion) {
          return;
        }
        runtime.error(`failed rendering WhatsApp QR: ${String(err)}`);
      });
  };
}

async function runWebLogin(
  verbose: boolean,
  waitForConnection: typeof waitForWaConnection | undefined,
  runtime: RuntimeEnv,
  accountId: string | undefined,
  options: { phoneNumber?: string; beforeCredentialPersistence?: () => Promise<void> },
): Promise<void> {
  const { phoneNumber, beforeCredentialPersistence } = options;
  const cfg = await captureRuntimeConfigAsyncReader()();
  const account = resolveWhatsAppAccount({ cfg, accountId });
  const { authDir, isLegacyAuthDir } = account;
  const socketTiming = resolveWhatsAppSocketTiming();
  await prepareWebAuthForLoginOrThrow({
    authDir,
    accountId: account.accountId,
    isLegacyAuthDir,
    runtime,
    beforeCredentialPersistence,
  });
  const restoredFromBackup = await restoreCredsFromBackupIfNeeded(authDir, {
    beforeCredentialPersistence,
  });
  const persistence = createLoginPersistence();
  const phone = phoneNumber
    ? createPhonePairing({
        phoneNumber,
        authDir,
        accountId: account.accountId,
        runtime,
        timeoutMs: Math.max(
          socketTiming.connectTimeoutMs ?? 0,
          PHONE_CODE_PAIRING_READY_TIMEOUT_MS,
        ),
      })
    : undefined;
  const socketOptions = {
    authDir,
    ...socketTiming,
    ...(phone
      ? {
          qrTimeoutMs: PHONE_CODE_PAIRING_READY_TIMEOUT_MS,
          browser: WHATSAPP_PHONE_CODE_BROWSER,
          onQr: phone.onQr,
        }
      : { onQr: terminalQrHandler(runtime) }),
    beforeCredentialPersistence,
    onCredentialPersistenceError: persistence.onCredentialPersistenceError,
    onCredentialPersistenceTask: persistence.onCredentialPersistenceTask,
  };
  let sock = await createWaSocket(false, verbose, socketOptions);
  if (!phone) {
    logInfo("Waiting for WhatsApp connection...", runtime);
  }
  try {
    const result = await waitForWhatsAppLoginResult({
      sock,
      socketOptions,
      isLegacyAuthDir,
      verbose,
      runtime,
      waitForConnection,
      phone,
      persistence,
      onSocketReplaced: (replacementSock) => {
        sock = replacementSock;
      },
    });
    persistence.throwIfFailed();
    if (result.outcome === "connected") {
      const linkedMessage = phone
        ? "✅ Linked with phone code! Credentials saved for future sends."
        : "✅ Linked! Credentials saved for future sends.";
      runtime.log(
        success(
          result.restarted
            ? "✅ Linked after restart; web session ready."
            : restoredFromBackup
              ? "✅ Recovered from creds.json.bak; web session ready."
              : linkedMessage,
        ),
      );
      return;
    }

    if (result.outcome === "logged-out") {
      const loginCommand = formatWhatsAppAccountCommand("login", account.accountId);
      const relinkInstruction = phone
        ? `${loginCommand}, choose phone-number linking, and link again.`
        : `${loginCommand} and scan the QR again.`;
      runtime.error(
        danger(
          `WhatsApp reported the session is logged out. Cleared cached web session; please rerun ${relinkInstruction}`,
        ),
      );
      throw new Error("Session logged out; cache cleared. Re-run login.", {
        cause: result.error,
      });
    }

    runtime.error(danger(`WhatsApp Web connection ended before fully opening. ${result.message}`));
    if (phone && result.error instanceof WhatsAppAuthUnstableError) {
      throw result.error;
    }
    throw new Error(result.message, { cause: result.error });
  } catch (error) {
    if (phone && !(error instanceof WhatsAppAuthUnstableError)) {
      await prepareWebAuthForLogin({
        authDir,
        isLegacyAuthDir,
        mode: "preserve-linked",
        runtime,
      });
    }
    throw error;
  } finally {
    // Let Baileys flush any final events before closing the socket.
    setTimeout(closeWaSocket, 500, sock);
  }
}

export async function loginWeb(
  verbose: boolean,
  waitForConnection?: typeof waitForWaConnection,
  runtime: RuntimeEnv = defaultRuntime,
  accountId?: string,
  options?: { beforeCredentialPersistence?: () => Promise<void> },
): Promise<void> {
  return runWebLogin(verbose, waitForConnection, runtime, accountId, {
    beforeCredentialPersistence: options?.beforeCredentialPersistence,
  });
}

export async function loginWebWithPhoneCode(
  verbose: boolean,
  phoneNumber: string,
  waitForConnection?: typeof waitForWaConnection,
  runtime: RuntimeEnv = defaultRuntime,
  accountId?: string,
): Promise<void> {
  return runWebLogin(verbose, waitForConnection, runtime, accountId, {
    phoneNumber: normalizeWhatsAppPairingPhoneNumber(phoneNumber),
  });
}
