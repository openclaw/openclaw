import type { ConnectionState } from "baileys";
import { logInfo } from "openclaw/plugin-sdk/logging-core";
import { success, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { formatInternationalPhoneNumber } from "openclaw/plugin-sdk/text-utility-runtime";
import { classifyWebCreds } from "./auth-store.js";
import { resolveComparableIdentity } from "./identity.js";
import { formatWhatsAppAccountCommand } from "./login-auth.js";
import type { createWaSocket } from "./session.js";

const MAX_PAIRING_PHONE_DIGITS = 15;
const PAIRING_PHONE_INPUT_PATTERN = /^\+?[\d\s().-]+$/;
type LoginSocket = Awaited<ReturnType<typeof createWaSocket>>;

export function normalizeWhatsAppPairingPhoneNumber(phoneNumber: string): string {
  const input = phoneNumber.trim();
  const digits = input.replace(/\D/g, "");
  const formatted =
    PAIRING_PHONE_INPUT_PATTERN.test(input) && digits.length <= MAX_PAIRING_PHONE_DIGITS
      ? formatInternationalPhoneNumber(input.startsWith("+") ? input : `+${input}`)
      : undefined;
  if (formatted?.replace(/\D/g, "") !== digits) {
    throw new Error(
      "WhatsApp phone-code login requires an international phone number with country code and no extension or national trunk prefix.",
    );
  }
  return digits;
}

function formatPairingCode(code: string): string {
  const trimmed = code.trim();
  return trimmed.length === 8 ? `${trimmed.slice(0, 4)} ${trimmed.slice(4)}` : trimmed;
}

export function createPhonePairing(params: {
  phoneNumber: string;
  accountId: string;
  authDir: string;
  runtime: RuntimeEnv;
  timeoutMs: number;
}) {
  const { phoneNumber, accountId, authDir, runtime, timeoutMs } = params;
  let ready = false;
  return {
    accountId,
    onQr: () => {
      ready = true;
    },
    reset() {
      ready = false;
    },
    async requestCode(sock: LoginSocket, initial: boolean) {
      const creds = sock.authState.creds;
      if (classifyWebCreds(creds) === "linked") {
        const { e164 } = resolveComparableIdentity(
          {
            jid: typeof creds.me?.id === "string" ? creds.me.id : null,
            lid: typeof creds.me?.lid === "string" ? creds.me.lid : null,
          },
          authDir,
        );
        if (e164 && e164.replace(/\D/g, "") !== phoneNumber) {
          const logout = formatWhatsAppAccountCommand("logout", accountId);
          throw new Error(
            `Existing WhatsApp credentials are linked to ${e164}, not +${phoneNumber}. Run ${logout} before linking a different phone number.`,
          );
        }
        if (initial) {
          logInfo("Existing WhatsApp credentials found; waiting for connection...", runtime);
        }
        return;
      }
      if (!ready) {
        await waitForPairingQr(sock, timeoutMs);
      }
      const code = await sock.requestPairingCode(phoneNumber);
      runtime.log(success(`WhatsApp pairing code: ${formatPairingCode(code)}`));
      runtime.log(
        "On your phone, open WhatsApp > Linked Devices > Link with phone number, then enter this code.",
      );
    },
  };
}

function waitForPairingQr(sock: LoginSocket, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WhatsApp to offer phone-code pairing."));
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      sock.ev.off("connection.update", handler);
    }
    function handler(update: Partial<ConnectionState>) {
      if (update.qr) {
        cleanup();
        resolve();
      } else if (update.connection === "close") {
        cleanup();
        reject(update.lastDisconnect?.error ?? new Error("Connection closed before pairing."));
      }
    }
    sock.ev.on("connection.update", handler);
  });
}
