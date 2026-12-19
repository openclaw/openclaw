import { setImmediate as nextTurn } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { info, type RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { closeWaSocket } from "./connection-controller.js";
import { prepareWebAuthForLoginOrThrow } from "./login-auth.js";
import type { createPhonePairing } from "./phone-code.js";
import {
  createWaSocket,
  formatError,
  getStatusCode,
  prepareWebAuthForLogin,
  readWebAuthExistsForDecision,
  waitForWaConnection,
  WhatsAppAuthUnstableError,
} from "./session.js";

const LOGGED_OUT_STATUS = 401;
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

type WaSocket = Awaited<ReturnType<typeof createWaSocket>>;
type LoginSocketOptions = Parameters<typeof createWaSocket>[2] & { authDir: string };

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

export function createLoginPersistence() {
  const failed = createDeferred<{ error: unknown }>();
  const tasks = new Set<Promise<unknown>>();
  let failure: { error: unknown } | undefined;
  return {
    onCredentialPersistenceError: (error: unknown) => {
      failure ??= { error };
      failed.resolve(failure);
    },
    onCredentialPersistenceTask: (task: Promise<unknown>) => {
      tasks.add(task);
      const remove = () => tasks.delete(task);
      void task.then(remove, remove);
    },
    async waitForConnection(connection: Promise<void>) {
      const result = await Promise.race([connection, failed.promise]);
      if (result) {
        throw result.error;
      }
      await nextTurn();
      while (tasks.size) {
        await Promise.allSettled(tasks);
      }
    },
    throwIfFailed() {
      if (failure) {
        throw failure.error;
      }
    },
  };
}

export async function waitForWhatsAppLoginResult(params: {
  sock: WaSocket;
  socketOptions: LoginSocketOptions;
  isLegacyAuthDir: boolean;
  verbose: boolean;
  runtime: RuntimeEnv;
  waitForConnection?: typeof waitForWaConnection;
  onSocketReplaced?: (sock: WaSocket) => void;
  phone?: ReturnType<typeof createPhonePairing>;
  persistence?: ReturnType<typeof createLoginPersistence>;
}): Promise<WhatsAppLoginWaitResult> {
  const { socketOptions, phone, persistence, runtime, isLegacyAuthDir } = params;
  const { authDir, beforeCredentialPersistence } = socketOptions;
  const wait = params.waitForConnection ?? waitForWaConnection;
  let currentSock = params.sock;
  const restartedStatuses = new Set<number>();
  let postPairing = false;

  async function connect(sock: WaSocket) {
    if (phone && !postPairing) {
      await phone.requestCode(sock, restartedStatuses.size === 0);
    }
    await wait(sock, { timeout: "none" });
  }

  while (true) {
    try {
      const connection = connect(currentSock);
      await (persistence ? persistence.waitForConnection(connection) : connection);
      persistence?.throwIfFailed();
      const persistedAuth = await readWebAuthExistsForDecision(authDir);
      persistence?.throwIfFailed();
      if (persistedAuth.outcome === "unstable" || !persistedAuth.exists) {
        const message =
          persistedAuth.outcome === "unstable"
            ? WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE
            : WHATSAPP_LOGIN_AUTH_NOT_PERSISTED_MESSAGE;
        return { outcome: "failed", message, error: new WhatsAppAuthUnstableError(message) };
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
        runtime.log(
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
        const preparation = await prepareWebAuthForLogin({
          authDir,
          isLegacyAuthDir,
          mode: "clear-existing",
          runtime,
          beforeCredentialPersistence,
        });
        if (preparation === "unstable") {
          return {
            outcome: "failed",
            message: WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE,
            error: new WhatsAppAuthUnstableError(WHATSAPP_LOGIN_AUTH_UNSTABLE_MESSAGE),
          };
        }
        if (preparation === "not-cleared") {
          return {
            outcome: "failed",
            message: WHATSAPP_LOGIN_AUTH_NOT_CLEARED_MESSAGE,
            error: err,
          };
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

      postPairing = statusCode === POST_PAIRING_RESTART_STATUS;
      try {
        if (phone && !postPairing) {
          phone.reset();
          if (statusCode === TIMED_OUT_STATUS) {
            await prepareWebAuthForLoginOrThrow({
              authDir,
              accountId: phone.accountId,
              isLegacyAuthDir,
              runtime,
            });
          }
        }
        currentSock = await createWaSocket(false, params.verbose, socketOptions);
        params.onSocketReplaced?.(currentSock);
      } catch (error) {
        return {
          outcome: "failed",
          message: formatError(error),
          statusCode: getStatusCode(error),
          error,
        };
      }
    }
  }
}
