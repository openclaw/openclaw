import { EventEmitter } from "node:events";
import { setImmediate as nextTask } from "node:timers/promises";
import { expect, type Mock, vi } from "vitest";
import { createAsyncGate } from "../../test-support/async-gate.test-support.js";
import * as credsFiles from "./creds-files.js";
import { waitForWebLogin } from "./login-qr.js";
import { readWebAuthExistsForDecision, waitForCredsSaveQueue } from "./session.js";

export async function expectLinkState(authDir: string, exists: boolean) {
  expect(await readWebAuthExistsForDecision(authDir)).toEqual({ outcome: "stable", exists });
}

export async function saveCredentials(socket: LoginSocket, authDir: string) {
  socket.ev.emit("creds.update", {});
  await waitForCredsSaveQueue(authDir);
  await expectLinkState(authDir, true);
}

export async function expectRetired(socket: LoginSocket, authDir: string) {
  expect(socket.ws.close).toHaveBeenCalledOnce();
  await expectLinkState(authDir, false);
  socket.ev.emit("creds.update", {});
  await waitForCredsSaveQueue(authDir);
  await expectLinkState(authDir, false);
}

export async function expectExpiredQr(accountId: string, currentQrDataUrl: string | undefined) {
  expect(currentQrDataUrl).toBeTruthy();
  const result = await waitForWebLogin({ accountId, currentQrDataUrl, timeoutMs: 1000 });
  expect(result.code).toBe("qr-expired");
}

export function holdNextCredentialRead() {
  const read = createAsyncGate();
  const readFile = credsFiles.readWebCredsJsonRaw;
  vi.spyOn(credsFiles, "readWebCredsJsonRaw").mockImplementationOnce(async (path) => {
    const contents = await readFile(path);
    await read.wait();
    return contents;
  });
  return read;
}

function createLoginSocket() {
  const ws = {
    isClosed: false,
    close: vi.fn(() => {
      ws.isClosed = true;
    }),
  };
  return { ev: new EventEmitter(), ws };
}

export type LoginSocket = ReturnType<typeof createLoginSocket>;

export function disconnect(socket: LoginSocket, statusCode: 401 | 408 | 500 | 515) {
  const error = Object.assign(new Error("Disconnected"), { output: { statusCode } });
  socket.ev.emit("connection.update", { connection: "close", lastDisconnect: { error } });
}

export async function connectWithSavedLink(socket: LoginSocket, beforeConfirmation?: () => void) {
  const read = holdNextCredentialRead();
  socket.ev.emit("connection.update", { connection: "open" });
  await read.entered;
  beforeConfirmation?.();
  read.release();
  await nextTask();
}

export function createSocketQueue(makeSocket: Mock) {
  function nextSocket(beforeOpen?: () => void) {
    const socket = createLoginSocket();
    const opened = Promise.withResolvers<LoginSocket>();
    makeSocket.mockImplementationOnce(() => {
      beforeOpen?.();
      setImmediate(() => opened.resolve(socket));
      return socket;
    });
    return opened.promise;
  }

  function restartSocket(socket: LoginSocket, statusCode: 401 | 515) {
    const opening = nextSocket();
    disconnect(socket, statusCode);
    return opening;
  }

  return { nextSocket, restartSocket };
}
