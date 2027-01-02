import { info, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import {
  createWaSocket,
  formatError,
  getStatusCode,
  logoutWeb,
  readWebAuthExistsForDecision,
  waitForWaConnection,
  WhatsAppAuthUnstableError,
} from "./session.js";
import type { WhatsAppSocketTimingOptions } from "./socket-timing.js";

export const LOGGED_OUT_STATUS = 401;
const POST_PAIRING_RESTART_STATUS = 515;
const TIMED_OUT_STATUS = 408;
const WHATSAPP_LOGIN_RESTART_MESSAGE =
  "WhatsApp asked for a restart after pairing (code 515); waiting for creds to save…";
const WHATSAPP_LOGIN_TIMEOUT_RESTART_MESSAGE =
  "WhatsApp connection timed out before login; retrying with a fresh socket…";
const WHATSAPP_LOGGED_OUT_RELINK_MESSAGE =
  "WhatsApp reported the session is logged out. Cleared cached web session; please rerun openclaw channels login and scan the QR again.";
const WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE =
  "WhatsApp connected, but saving the linked credentials has not settled on disk yet. Retry login in a moment.";
const WHATSAPP_LOGIN_AUTH_NOT_PERSISTED_MESSAGE =
  "WhatsApp connected, but the linked credentials were not found on disk. Retry login in a moment.";
const WHATSAPP_LOGIN_AUTH_NOT_CLEARED_MESSAGE =
  "existing auth could not be cleared. Remove or fix the configured WhatsApp auth directory, then retry login.";
export const WHATSAPP_LOGGED_OUT_QR_MESSAGE =
  "WhatsApp reported the session is logged out. Cleared cached web session; please scan a new QR.";

type WaSocket = Awaited<ReturnType<typeof createWaSocket>>;

async function closeWebSocketBestEffort(sock: { ws?: { close?: () => void | Promise<void> } }) {
  try {
    await sock.ws?.close?.();
  } catch {}
}

export function closeWaSocket(
  sock:
    | {
        end?: (error: Error | undefined) => void | Promise<void>;
        ws?: { close?: () => void };
      }
    | null
    | undefined,
): void {
  try {
    if (typeof sock?.end === "function") {
      void Promise.resolve(sock.end(new Error("OpenClaw WhatsApp socket close"))).catch(
        async () => await closeWebSocketBestEffort(sock),
      );
      return;
    }
  } catch {}
  if (sock) {
    void closeWebSocketBestEffort(sock);
  }
}

type WhatsAppLoginWaitResult =
  | {
      outcome: "connected";
      restarted: boolean;
      sock: WaSocket;
    }
  | {
      outcome: "logged-out";
      message: string;
      statusCode: number;
      error: unknown;
    }
  | {
      outcome: "failed";
      message: string;
      statusCode?: number;
      error: unknown;
    };

type CredentialPersistenceFailure = { error: unknown };

async function waitForLoginSocket(params: {
  wait: () => Promise<void>;
  credentialPersistenceFailure?: Promise<CredentialPersistenceFailure>;
}): Promise<void> {
  if (!params.credentialPersistenceFailure) {
    await params.wait();
    return;
  }
  const outcome = await Promise.race([
    params.wait().then(() => ({ kind: "connected" }) as const),
    params.credentialPersistenceFailure.then((failure) => ({
      kind: "credential-persistence-failed" as const,
      failure,
    })),
  ]);
  if (outcome.kind === "credential-persistence-failed") {
    throw outcome.failure.error;
  }
}

function throwIfCredentialPersistenceFailed(
  getFailure?: () => CredentialPersistenceFailure | null,
): void {
  const failure = getFailure?.();
  if (failure) {
    throw failure.error;
  }
}

export async function waitForWhatsAppLoginResult(params: {
  sock: WaSocket;
  authDir: string;
  isLegacyAuthDir: boolean;
  verbose: boolean;
  runtime: RuntimeEnv;
  waitForConnection?: typeof waitForWaConnection;
  socketTiming?: WhatsAppSocketTimingOptions;
  onQr?: (qr: string) => void;
  onSocketReplaced?: (sock: WaSocket) => void;
  onAuthCleared?: () => void;
  beforeCredentialPersistence?: () => Promise<void>;
  onCredentialPersistenceError?: (error: unknown) => void;
  onCredentialPersistenceTask?: (task: Promise<unknown>) => void;
  waitForCredentialPersistence?: () => Promise<void>;
  credentialPersistenceFailure?: Promise<CredentialPersistenceFailure>;
  getCredentialPersistenceFailure?: () => CredentialPersistenceFailure | null;
}): Promise<WhatsAppLoginWaitResult> {
  const wait = params.waitForConnection ?? waitForWaConnection;
  let currentSock = params.sock;
  const restartedStatuses = new Set<number>();

  const replaceLoginSocket = async (): Promise<WhatsAppLoginWaitResult | null> => {
    try {
      currentSock = await createWaSocket(false, params.verbose, {
        authDir: params.authDir,
        ...params.socketTiming,
        onQr: params.onQr,
        beforeCredentialPersistence: params.beforeCredentialPersistence,
        onCredentialPersistenceError: params.onCredentialPersistenceError,
        onCredentialPersistenceTask: params.onCredentialPersistenceTask,
      });
      params.onSocketReplaced?.(currentSock);
      return null;
    } catch (createErr) {
      return {
        outcome: "failed",
        message: formatError(createErr),
        statusCode: getStatusCode(createErr),
        error: createErr,
      };
    }
  };

  while (true) {
    try {
      await waitForLoginSocket({
        wait: async () => await wait(currentSock, { timeout: "none" }),
        credentialPersistenceFailure: params.credentialPersistenceFailure,
      });
      await params.waitForCredentialPersistence?.();
      throwIfCredentialPersistenceFailed(params.getCredentialPersistenceFailure);
      const persistedAuth = await readWebAuthExistsForDecision(params.authDir);
      throwIfCredentialPersistenceFailed(params.getCredentialPersistenceFailure);
      if (persistedAuth.outcome === "unstable") {
        return {
          outcome: "failed",
          message: WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE,
          error: new WhatsAppAuthUnstableError(WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE),
        };
      }
      if (!persistedAuth.exists) {
        return {
          outcome: "failed",
          message: WHATSAPP_LOGIN_AUTH_NOT_PERSISTED_MESSAGE,
          error: new WhatsAppAuthUnstableError(WHATSAPP_LOGIN_AUTH_NOT_PERSISTED_MESSAGE),
        };
      }
      return {
        outcome: "connected",
        restarted: restartedStatuses.size > 0,
        sock: currentSock,
      };
    } catch (err) {
      const statusCode = getStatusCode(err);
      if (
        (statusCode === POST_PAIRING_RESTART_STATUS || statusCode === TIMED_OUT_STATUS) &&
        !restartedStatuses.has(statusCode)
      ) {
        restartedStatuses.add(statusCode);
        params.runtime.log(
          info(
            statusCode === TIMED_OUT_STATUS
              ? WHATSAPP_LOGIN_TIMEOUT_RESTART_MESSAGE
              : WHATSAPP_LOGIN_RESTART_MESSAGE,
          ),
        );
        closeWaSocket(currentSock);
      } else if (statusCode === LOGGED_OUT_STATUS) {
        if (restartedStatuses.has(LOGGED_OUT_STATUS)) {
          return {
            outcome: "logged-out",
            message: WHATSAPP_LOGGED_OUT_RELINK_MESSAGE,
            statusCode: LOGGED_OUT_STATUS,
            error: err,
          };
        }
        closeWaSocket(currentSock);
        const cleared = await logoutWeb({
          authDir: params.authDir,
          isLegacyAuthDir: params.isLegacyAuthDir,
          runtime: params.runtime,
          beforeCredentialPersistence: params.beforeCredentialPersistence,
        });
        if (cleared) {
          params.onAuthCleared?.();
        } else {
          const existingAuth = await readWebAuthExistsForDecision(params.authDir);
          if (existingAuth.outcome === "unstable") {
            return {
              outcome: "failed",
              message: WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE,
              error: new WhatsAppAuthUnstableError(WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE),
            };
          }
          if (existingAuth.exists) {
            return {
              outcome: "failed",
              message: WHATSAPP_LOGIN_AUTH_NOT_CLEARED_MESSAGE,
              error: err,
            };
          }
        }
        restartedStatuses.add(LOGGED_OUT_STATUS);
      } else {
        return {
          outcome: "failed",
          message: formatError(err),
          statusCode,
          error: err,
        };
      }

      const replacementFailure = await replaceLoginSocket();
      if (replacementFailure) {
        return replacementFailure;
      }
    }
  }
}
