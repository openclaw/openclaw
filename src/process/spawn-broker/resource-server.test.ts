import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createBrokerNativeResourceServer } from "./resource-server.js";
import type { createBrokerResourceSocket } from "./resource-socket.js";

const boundary = vi.hoisted(() => ({ server: vi.fn(), socket: vi.fn() }));
vi.mock("node:net", () => ({ createServer: boundary.server }));
vi.mock("./resource-socket.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./resource-socket.js")>()),
  createBrokerResourceSocket: boundary.socket,
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const unreachableDirectory = () =>
  path.join(tmpdir(), "oc-br-absent-fallback-parent", "oc-br-0123456789abcdef0123456789abcdef");

it("names the configured temp directory when the /tmp fallback directory cannot be created", async () => {
  const nativeServer = Object.assign(new EventEmitter(), {
    listen: vi.fn(),
    close: vi.fn(() => nativeServer.emit("close")),
  });
  boundary.server.mockImplementation(() => nativeServer);
  const configuredTempDirectory =
    "/private/var/folders/long-lived-temporary-root/a-private-long-temporary-directory-for-the-openclaw-socket-fallback";
  const failure = await createBrokerNativeResourceServer({
    endpoint: path.join(unreachableDirectory(), "resource.sock"),
    directory: unreachableDirectory(),
    directoryFallback: { configuredTempDirectory },
    secret: "synthetic-resource-secret",
    generation: 1,
    canAdmit: () => true,
    reportParent: async () => {},
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  const message = String((failure as Error).message);
  expect(message).toContain(configuredTempDirectory);
  expect(message).toContain(`${Buffer.byteLength(configuredTempDirectory)} bytes`);
  expect(message).toContain("103");
  expect(message).toContain("/tmp");
  expect(message).toContain("Set TMPDIR to a shorter directory");
  expect((failure as NodeJS.ErrnoException).code).toBe("ENOENT");
  expect(nativeServer.close).not.toHaveBeenCalled();
});

it("keeps raw directory failures when the directory is not a /tmp fallback", async () => {
  const nativeServer = Object.assign(new EventEmitter(), {
    listen: vi.fn(),
    close: vi.fn(() => nativeServer.emit("close")),
  });
  boundary.server.mockImplementation(() => nativeServer);
  const failure = await createBrokerNativeResourceServer({
    endpoint: path.join(unreachableDirectory(), "resource.sock"),
    directory: unreachableDirectory(),
    secret: "synthetic-resource-secret",
    generation: 1,
    canAdmit: () => true,
    reportParent: async () => {},
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(Error);
  expect((failure as NodeJS.ErrnoException).code).toBe("ENOENT");
  expect((failure as Error).message).not.toContain("Set TMPDIR");
});

it("joins the same native close after transport loss instead of abandoning or duplicating it", async () => {
  const created = createDeferred();
  const entered = createDeferred();
  const released = createDeferred();
  const close = vi.fn(async () => {
    entered.resolve();
    await released.promise;
  });
  const receive = vi.fn(() => {
    throw new Error("owner callback refused");
  });
  vi.stubGlobal("__openclawResourceRetirementFixture", { close, receive });
  const responses: string[] = [];
  const connected = Object.getOwnPropertyDescriptor(process, "connected");
  Object.defineProperty(process, "connected", { configurable: true, value: true });
  // Registered before startup so a rejected server cannot leak the override.
  onTestFinished(() => {
    if (connected) {
      Object.defineProperty(process, "connected", connected);
    } else {
      Reflect.deleteProperty(process, "connected");
    }
  });
  let accept: ((socket: { setTimeout: () => void }) => void) | undefined;
  let peer: Parameters<typeof createBrokerResourceSocket>[1] | undefined;
  const nativeServer = Object.assign(new EventEmitter(), {
    listen: (_endpoint: string, ready: () => void) => ready(),
    close: vi.fn(() => nativeServer.emit("close")),
  });
  boundary.server.mockImplementation((callback: typeof accept) => {
    accept = callback;
    return nativeServer;
  });
  boundary.socket.mockImplementation(
    (_socket, handlers: Parameters<typeof createBrokerResourceSocket>[1]) => {
      peer = handlers;
      return { send: async () => {}, close: () => handlers.close() };
    },
  );
  const endpoint = "synthetic-resource-endpoint";
  const resource = await createBrokerNativeResourceServer({
    endpoint,
    directory: undefined,
    secret: "synthetic-resource-secret",
    generation: 1,
    canAdmit: () => true,
    reportParent: async ({ type }) => {
      responses.push(type);
      if (type === "resource-created") {
        created.resolve();
      }
    },
  });
  try {
    accept!({ setTimeout() {} });
    peer!.message({
      type: "resource-attach",
      attachment: {
        id: 1,
        endpoint,
        secret: "synthetic-resource-secret",
        generation: 1,
        ownerPort: true,
        moduleUrl:
          "data:text/javascript," +
          encodeURIComponent(
            "export function createNativeWorkerResource(_target,_input,owner){const fixture=globalThis.__openclawResourceRetirementFixture;owner.on('message',fixture.receive);return fixture;}",
          ),
      },
    });
    await created.promise;
    const ownerRequest = { type: "resource-owner", id: 1, sequence: 1, value: "request" } as const;
    resource.receive(ownerRequest);
    peer!.message(ownerRequest);
    expect(receive).toHaveBeenCalledOnce();
    expect(responses).toContain("resource-owner-rejected");
    expect(responses).not.toContain("resource-owner-received");
    resource.receive({ type: "resource-close", id: 1, requestId: 1 });
    await entered.promise;
    resource.disconnect();
    const settled = vi.fn();
    const closing = resource.close().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    released.resolve();
    await closing;
    expect(resource.size).toBe(0);
    expect(close).toHaveBeenCalledOnce();
    expect(nativeServer.close).toHaveBeenCalledOnce();
  } finally {
    released.resolve();
    await resource.close();
  }
});
