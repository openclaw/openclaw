import { EventEmitter } from "node:events";
import { createNonExitingRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { resetLogger, setLoggerOverride } from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, vi } from "vitest";

type SocketArgs = Parameters<typeof import("./session.js").createWaSocket>;
const createSocket = vi.hoisted(() =>
  vi.fn<(...args: SocketArgs) => Promise<ReturnType<typeof queueSocket>>>(),
);

vi.mock("./session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session.js")>()),
  createWaSocket: createSocket,
  waitForWaConnection: vi.fn(),
  readWebAuthExistsForDecision: vi.fn(),
}));

vi.mock("./auth-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-store.js")>()),
  prepareWebAuthForLogin: vi.fn(),
  restoreCredsFromBackupIfNeeded: vi.fn(),
}));

const { loginWeb, loginWebWithPhoneCode } = await import("./login.js");
const { prepareWebAuthForLogin, restoreCredsFromBackupIfNeeded } = await import("./auth-store.js");
const { waitForWaConnection, readWebAuthExistsForDecision } = await import("./session.js");
export { createSocket, loginWeb };
export const runtime = createNonExitingRuntimeEnv();
export const wait = vi.mocked(waitForWaConnection);
export const prepare = vi.mocked(prepareWebAuthForLogin);
export const restore = vi.mocked(restoreCredsFromBackupIfNeeded);
export const readAuth = vi.mocked(readWebAuthExistsForDecision);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.clearAllMocks();
  createSocket.mockReset();
  wait.mockReset().mockResolvedValue(undefined);
  prepare.mockReset().mockResolvedValue("not-needed");
  restore.mockReset().mockResolvedValue(false);
  readAuth.mockReset().mockResolvedValue({ outcome: "stable", exists: true });
});

afterEach(() => {
  vi.useRealTimers();
  resetLogger();
  setLoggerOverride(null);
});

export function queueSocket({
  code,
  persistenceError,
  creds = { registered: false },
}: {
  code?: string;
  persistenceError?: Error;
  creds?: Record<string, unknown>;
} = {}) {
  const sock = {
    ev: new EventEmitter(),
    ws: { close: vi.fn() },
    authState: { creds },
    requestPairingCode: vi.fn().mockResolvedValue(code ?? "12345678"),
  };
  createSocket.mockImplementationOnce(async (_printQr, _verbose, opts) => {
    if (persistenceError) {
      opts?.onCredentialPersistenceError?.(persistenceError);
    }
    if (code) {
      opts?.onQr?.("ready");
    }
    return sock;
  });
  return sock;
}

export function loginByPhone(number = "+15551234567") {
  return loginWebWithPhoneCode(false, number, undefined, runtime, "work");
}
