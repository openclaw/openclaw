import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocket, type RawData } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createExtensionRelayAuthClient } from "../../../chrome-extension/modules/relay-auth-v3.js";
import { parseStrictJsonObject } from "../../../chrome-extension/modules/strict-json.js";
import {
  createRelayProof,
  randomRelayNonce,
  relayKeyIdFromHex,
  type BrowserRelayAuthChallenge,
} from "./auth-v3-crypto.js";
import {
  BROWSER_RELAY_AUTH_CHALLENGE_PATH as CHALLENGE_PATH,
  BROWSER_RELAY_AUTH_COMPLETE_PATH as COMPLETE_PATH,
  BROWSER_RELAY_CHALLENGE_TTL_MS as CHALLENGE_TTL_MS,
  BROWSER_RELAY_EXTENSION_SUBPROTOCOL as EXTENSION_PROTOCOL,
  BrowserRelayAuthV3Authority,
  getBrowserRelayAuthV3Authority,
  invalidateBrowserRelayAuthV3Authority,
  parseRelayAuthHello,
} from "./auth-v3.js";
import {
  authenticateExtension,
  authenticateRelayHttp,
  maskedFrame,
  RawHttpConnection,
} from "./relay-http.test-support.js";
import {
  authenticateExtensionWebSocket,
  startExtensionRelayServer,
  type ExtensionRelayHandle,
} from "./relay-server.js";

vi.mock("./auth-release.js", () => ({ browserRelayAcceptsV2: false }));

const KEY = "0123456789abcdef".repeat(4);
const SOURCE = "127.0.0.1";
const hello = (tabs: unknown[] = [], userAgent = "test", browserVersion = "Chrome/test") => ({
  type: "hello",
  userAgent,
  browserVersion,
  extensionVersion: "2",
  tabs,
});
const tab = (title: string, tabId = 1, url = "https://example.test", active = true) => ({
  tabId,
  url,
  title,
  active,
});
const authHello = (clientNonce = randomRelayNonce()) => ({
  type: "auth.hello",
  v: 3,
  keyId: relayKeyIdFromHex(KEY),
  clientNonce,
});
const completion = (challenge: BrowserRelayAuthChallenge) => ({
  v: 3,
  sessionId: challenge.sessionId,
  clientProof: createRelayProof(KEY, "client", challenge),
});
const authResponse = (challenge: BrowserRelayAuthChallenge) => ({
  type: "auth.response",
  ...completion(challenge),
});
const httpHello = (port: number, clientNonce = randomRelayNonce()) => ({
  v: 3,
  keyId: relayKeyIdFromHex(KEY),
  clientNonce,
  audience: `relay:${port}`,
  role: "cdp",
  transport: "connection",
  method: "GET",
  resource: "/json/list",
  flow: "json-list",
});
function sendJson(socket: Pick<WebSocket, "send">, value: unknown) {
  socket.send(JSON.stringify(value));
}

function attachTestExtension(handle: ExtensionRelayHandle): void {
  const handlers = handle.bridge.attachExtensionSocket({
    bufferedAmount: 0,
    send: () => {},
    close: () => {},
  });
  handlers.onMessage(JSON.stringify(hello()));
}

async function messageAfter(socket: WebSocket, action: () => unknown) {
  const pending = once(socket, "message");
  await action();
  const [raw] = (await pending) as [RawData];
  return JSON.parse(rawDataToString(raw)) as Record<string, unknown>;
}

async function openExtensionSocket(
  handle: ExtensionRelayHandle,
  protocols: string | string[],
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/extension`, protocols, {
    origin: "chrome-extension://relay-auth-v3-test",
  });
  ws.on("error", () => {});
  await once(ws, "open");
  return ws;
}

async function authenticateV3Extension(handle: ExtensionRelayHandle): Promise<WebSocket> {
  const ws = await openExtensionSocket(handle, EXTENSION_PROTOCOL);
  await authenticateExtension(ws, KEY);
  return ws;
}

function createWebSocketAuthHarness(
  options: {
    prepareAuthenticated?: () => Promise<() => void>;
    removePreAuthGuard?: () => void;
  } = {},
) {
  const close = vi.fn();
  const send = vi.fn();
  const socket = Object.assign(new EventEmitter(), {
    close,
    readyState: 1,
    send,
    terminate: vi.fn(),
  }) as unknown as WebSocket;
  const authority = new BrowserRelayAuthV3Authority(KEY);
  const issueChallenge = vi.spyOn(authority, "issueChallenge");
  const prepareAuthenticated = vi.fn(options.prepareAuthenticated ?? (async () => vi.fn()));
  authenticateExtensionWebSocket({
    ws: socket,
    authority,
    source: SOURCE,
    audience: "relay:18797",
    resource: "/extension",
    prepareAuthenticated,
    removePreAuthGuard: options.removePreAuthGuard,
  });
  return { authority, close, issueChallenge, prepareAuthenticated, send, socket };
}

async function sendRawV3Frames(params: {
  port: number;
  subsequentFrames?: Buffer[];
}): Promise<string> {
  const socket = net.createConnection({ host: "127.0.0.1", port: params.port });
  socket.on("error", () => {});
  await once(socket, "connect");
  const received: Buffer[] = [];
  socket.on("data", (chunk) => received.push(Buffer.from(chunk)));
  const closed = once(socket, "close");
  const request = Buffer.from(
    [
      "GET /extension HTTP/1.1",
      "Host: 127.0.0.1",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      `Sec-WebSocket-Protocol: ${EXTENSION_PROTOCOL}`,
      "Origin: chrome-extension://relay-auth-v3-test",
      "",
      "",
    ].join("\r\n"),
  );
  socket.write(request);
  if (params.subsequentFrames?.length) {
    await vi.waitFor(() => {
      expect(Buffer.concat(received).toString("utf8")).toContain("101 Switching Protocols");
    });
    socket.write(Buffer.concat(params.subsequentFrames));
  }
  await closed;
  return Buffer.concat(received).toString("utf8");
}

describe("extension relay WebSocket auth v3 frame boundary", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it.each([
    [
      "oversized Buffer[]",
      [Buffer.alloc(8 * 1024), Buffer.alloc(8 * 1024 + 1)],
      false,
      "browser relay auth frame is too large",
    ],
    ["binary", Buffer.from("{}"), true, "binary browser relay auth frames are not allowed"],
  ] satisfies Array<[string, RawData, boolean, string]>)(
    "rejects a %s auth frame before challenge or promotion",
    (_kind, data, binary, reason) => {
      const f = createWebSocketAuthHarness();
      f.socket.emit("message", data, binary);
      expect(f.close).toHaveBeenCalledWith(4003, reason);
      expect(f.issueChallenge).not.toHaveBeenCalled();
      expect(f.send).not.toHaveBeenCalled();
      expect(f.prepareAuthenticated).not.toHaveBeenCalled();
      f.socket.emit("close");
    },
  );

  it("releases a timed-out pending socket without disturbing active capacity", async () => {
    const removePreAuthGuard = vi.fn();
    const f = createWebSocketAuthHarness({ removePreAuthGuard });
    const activeInvalidated = vi.fn();
    expect(f.authority.registerAuthenticatedConnection({}, activeInvalidated)).toBe(true);
    for (let index = 0; index < 127; index += 1) {
      expect(f.authority.registerPendingConnection({}, vi.fn(), `192.0.2.${index}`)).toBe(true);
    }
    expect(f.authority.registerPendingConnection({}, vi.fn(), SOURCE)).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.close).toHaveBeenCalledWith(4008, "browser relay auth timeout");
    expect(removePreAuthGuard).not.toHaveBeenCalled();
    f.socket.emit("close");
    expect(removePreAuthGuard).toHaveBeenCalledOnce();
    expect(f.authority.registerPendingConnection({}, vi.fn(), SOURCE)).toBe(true);
    expect(activeInvalidated).not.toHaveBeenCalled();
  });

  it("ends the proof deadline at promotion while authenticated preparation remains pending", async () => {
    const attach = vi.fn();
    const preparation = createDeferred<() => void>();
    const removePreAuthGuard = vi.fn();
    const f = createWebSocketAuthHarness({
      prepareAuthenticated: async () => await preparation.promise,
      removePreAuthGuard,
    });
    f.socket.emit("message", Buffer.from(JSON.stringify(authHello())), false);
    const challenge = JSON.parse(f.send.mock.calls[0]?.[0]) as BrowserRelayAuthChallenge;
    f.socket.emit("message", Buffer.from(JSON.stringify(authResponse(challenge))), false);
    expect(removePreAuthGuard).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(CHALLENGE_TTL_MS + 1);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.socket.readyState).toBe(WebSocket.OPEN);

    preparation.resolve(attach);
    await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
    expect(f.send.mock.calls.some(([raw]) => JSON.parse(raw).type === "auth.ok")).toBe(true);
    expect(f.close).not.toHaveBeenCalled();
    f.socket.emit("close");
  });
});

describe("extension relay HTTP auth v3", { concurrent: false }, () => {
  let stateDir: string;
  let previousStateDir: string | undefined;
  let handle: ExtensionRelayHandle | null = null;

  async function connect() {
    const connection = await RawHttpConnection.connect(handle!.port);
    onTestFinished(() => connection.close());
    return connection;
  }
  const internalHeaders = () => ({
    Authorization: `Basic ${Buffer.from(`openclaw-internal:${handle!.internalToken}`).toString("base64")}`,
  });
  async function versionStatus(connection: RawHttpConnection) {
    return (await connection.request("GET", "/json/version", "", internalHeaders())).status;
  }

  beforeEach(async () => {
    previousStateDir = process.env.OPENCLAW_STATE_DIR;
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-relay-auth-v3-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    await fs.mkdir(path.join(stateDir, "credentials"), { recursive: true });
    await fs.writeFile(
      path.join(stateDir, "credentials", "browser-extension-relay.secret"),
      `${KEY}\n`,
      { mode: 0o600 },
    );
    invalidateBrowserRelayAuthV3Authority();
  });

  afterEach(async () => {
    await handle?.close();
    handle = null;
    invalidateBrowserRelayAuthV3Authority();
    if (previousStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previousStateDir;
    }
    await fs.rm(stateDir, { recursive: true, force: true });
  });

  it("rejects cross-listener forwarding and retired v2 while allowing a paired different-port tunnel", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: false });
    const upstreamPort = handle.port;
    const sockets = new Set<net.Socket>();
    const forwarder = net.createServer((downstream) => {
      const upstream = net.connect(upstreamPort, "127.0.0.1");
      for (const socket of [downstream, upstream]) {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.once("close", () => sockets.delete(socket));
      }
      downstream.pipe(upstream).pipe(downstream);
    });
    onTestFinished(async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        forwarder.close(() => resolve());
      });
    });
    forwarder.listen(0, "127.0.0.1");
    await once(forwarder, "listening");
    const address = forwarder.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected forwarding listener");
    }
    const relayUrl = `ws://127.0.0.1:${address.port}/extension`;
    const open = async () => {
      const ws = new WebSocket(relayUrl, EXTENSION_PROTOCOL, {
        origin: "chrome-extension://relay-auth-v3-test",
      });
      ws.on("error", () => {});
      onTestFinished(() => ws.terminate());
      await once(ws, "open");
      return ws;
    };
    const forwarded = await open();
    const client = await createExtensionRelayAuthClient({ token: KEY, relayUrl });
    const challenge = await messageAfter(forwarded, () => sendJson(forwarded, client.start()));
    await expect(client.acceptChallenge(challenge)).rejects.toThrow("binding mismatch");
    forwarded.terminate();

    const paired = await open();
    const tunnel = await createExtensionRelayAuthClient({
      token: KEY,
      relayUrl,
      listener: `relay:${upstreamPort}`,
    });
    const tunnelChallenge = await messageAfter(paired, () => sendJson(paired, tunnel.start()));
    const response = await tunnel.acceptChallenge(tunnelChallenge);
    const accepted = await messageAfter(paired, () => sendJson(paired, response));
    await expect(tunnel.acceptOk(accepted)).resolves.toBe(`relay:${upstreamPort}`);
    paired.terminate();

    const wrong = await RawHttpConnection.connect(address.port);
    onTestFinished(() => wrong.close());
    expect(
      (await wrong.request("POST", CHALLENGE_PATH, JSON.stringify(httpHello(address.port)))).status,
    ).toBe(400);
    const correct = await RawHttpConnection.connect(address.port);
    onTestFinished(() => correct.close());
    const httpChallenge = await correct.request(
      "POST",
      CHALLENGE_PATH,
      JSON.stringify(httpHello(upstreamPort)),
    );
    expect(httpChallenge.status).toBe(200);
    expect(
      (
        await correct.request(
          "POST",
          COMPLETE_PATH,
          JSON.stringify(completion(JSON.parse(httpChallenge.body))),
        )
      ).status,
    ).toBe(200);
    const retired = await connect();
    expect((await retired.request("POST", "/_openclaw/relay/auth/v2/challenge", "{}")).status).toBe(
      426,
    );
    await expect(openExtensionSocket(handle, "openclaw-extension-relay.v2")).rejects.toThrow("426");
  });

  it("does not keep a one-shot process alive while it listens", async () => {
    const script = `
      const { startExtensionRelayServer } = await import(${JSON.stringify(new URL("./relay-server.ts", import.meta.url).href)});
      const handle = await startExtensionRelayServer({ port: 0, token: ${JSON.stringify(KEY)}, allowLegacyAuth: false });
      process.stdout.write(String(handle.port));
    `;
    const child = spawn(
      process.execPath,
      ["--import", path.resolve("scripts/tsx.mjs"), "--input-type=module", "-e", script],
      {
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    onTestFinished(() => {
      child.kill("SIGKILL");
    });
    let port = "";
    child.stdout.on("data", (chunk: Buffer) => (port += chunk.toString()));
    const exited = once(child, "exit").then(([code]) => code);
    const timedOut = new Promise((resolve) => {
      setTimeout(() => resolve("still running"), 20_000).unref();
    });
    expect(await Promise.race([exited, timedOut])).toBe(0);
    expect(Number(port)).toBeGreaterThan(0);
  }, 30_000);

  it("keeps the same-socket CDP upgrade active and rotation-bound", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: false });
    attachTestExtension(handle);
    const connection = await connect();
    await authenticateRelayHttp(connection, KEY, "cdp");
    const version = await connection.request("GET", "/json/version");
    expect(version.status).toBe(200);
    expect(JSON.parse(version.body).webSocketDebuggerUrl).toBe(`ws://127.0.0.1:${handle.port}/cdp`);
    const upgraded = await connection.upgrade("/cdp");
    expect(upgraded.status).toBe(101);
    expect(handle.bridge.cdpClientCount).toBe(1);
    const closed = once(connection.socket, "close");
    getBrowserRelayAuthV3Authority("f".repeat(64));
    await closed;
    await vi.waitFor(() => expect(handle?.bridge.cdpClientCount).toBe(0));
  });

  it.each(["legacy", "v2"] as const)(
    "retires an established %s CDP connection when the key on disk changes",
    async (auth) => {
      handle = await startExtensionRelayServer({ port: 0, token: KEY });
      attachTestExtension(handle);
      const connection = await connect();
      if (auth === "v2") {
        await authenticateRelayHttp(connection, KEY, "cdp");
        expect((await connection.request("GET", "/json/version")).status).toBe(200);
      }
      expect(
        (
          await connection.upgrade(
            "/cdp",
            auth === "legacy" ? { Authorization: `Bearer ${KEY}` } : {},
          )
        ).status,
      ).toBe(101);
      // This raw peer deliberately never acknowledges the server's close frame.
      const socket = connection.takeSocket();
      socket.on("error", () => {});
      const received: Buffer[] = [];
      socket.on("data", (chunk) => received.push(Buffer.from(chunk)));
      const text = () => Buffer.concat(received).toString("utf8");
      const command = (id: number) =>
        maskedFrame(Buffer.from(JSON.stringify({ id, method: "Browser.getVersion" })));
      socket.write(command(1));
      await vi.waitFor(() => expect(text()).toContain('"id":1'));

      const nextKey = "f".repeat(64);
      await fs.writeFile(
        path.join(stateDir, "credentials", "browser-extension-relay.secret"),
        `${nextKey}\n`,
        { mode: 0o600 },
      );
      socket.write(command(2));
      await vi.waitFor(() => {
        expect(text()).not.toContain('"id":2');
        expect(socket.destroyed).toBe(true);
      });
      await vi.waitFor(() => expect(handle?.bridge.cdpClientCount).toBe(0));

      const denied = await connect();
      expect((await denied.upgrade("/cdp", { Authorization: `Bearer ${KEY}` })).status).toBe(401);
      const allowed = await connect();
      await authenticateRelayHttp(allowed, nextKey, "cdp");
      expect((await allowed.request("GET", "/json/version")).status).toBe(200);
      expect((await allowed.upgrade("/cdp")).status).toBe(101);
    },
  );

  it("closes malformed WebSocket framing before authentication without an unowned error", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: false });
    const issueChallenge = vi.spyOn(getBrowserRelayAuthV3Authority(KEY), "issueChallenge");
    // Client frames must be masked. This fails inside ws, before the auth parser.
    const response = await sendRawV3Frames({
      port: handle.port,
      subsequentFrames: [Buffer.from([0x81, 0x00])],
    });
    expect(response).toContain("101 Switching Protocols");
    expect(response).not.toContain("auth.challenge");
    expect(issueChallenge).not.toHaveBeenCalled();
    expect(handle.bridge.extensionConnected).toBe(false);
  });

  it("rejects fragmented masked pre-auth wire overhead before challenge or promotion", async () => {
    const payloadBytes = 16 * 1024;
    const fragmentBytes = 91;
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: false });
    const authority = getBrowserRelayAuthV3Authority(KEY);
    const issueChallenge = vi.spyOn(authority, "issueChallenge");
    const payload = Buffer.from(JSON.stringify(authHello()).padEnd(payloadBytes, " "));
    // Valid JSON padding leaves the wire limit as the fragmented case's rejection owner.
    expect(payload.byteLength).toBe(payloadBytes);
    expect(parseRelayAuthHello(parseStrictJsonObject(payload.toString("utf8"))) !== null).toBe(
      true,
    );
    const fragments: Buffer[] = [];
    for (let offset = 0; offset < payload.length; offset += fragmentBytes) {
      const end = Math.min(offset + fragmentBytes, payload.length);
      fragments.push(
        maskedFrame(payload.subarray(offset, end), {
          fin: end === payload.length,
          opcode: offset === 0 ? 0x1 : 0x0,
        }),
      );
    }
    expect(Buffer.concat(fragments).byteLength).toBe(17_470);
    const response = await sendRawV3Frames({ port: handle.port, subsequentFrames: fragments });

    expect(response).not.toContain("auth.challenge");
    expect(response).not.toContain("auth.ok");
    expect(issueChallenge).not.toHaveBeenCalled();
    expect(handle.bridge.extensionConnected).toBe(false);
  });

  it("keeps the 64 MiB application receiver after v3 authentication", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: false });
    const socket = await authenticateV3Extension(handle);
    sendJson(
      socket,
      hello([
        tab("one", 1, `https://example.test/${"a".repeat(16_000)}`),
        tab("two", 2, `https://example.test/${"b".repeat(16_000)}`, false),
      ]),
    );

    await vi.waitFor(() => expect(handle?.bridge.extensionConnected).toBe(true));
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.close();
  });

  it.each(["silent", "responsive"])("tracks authenticated heartbeat: %s", async (mode) => {
    handle = await startExtensionRelayServer({
      port: 0,
      token: KEY,
      allowLegacyAuth: false,
    });
    const extension = await authenticateV3Extension(handle);
    let client: WebSocket | undefined;
    let versionConnection: RawHttpConnection | undefined;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      sendJson(extension, hello([tab(mode === "silent" ? "one" : "initial")]));
      await vi.waitFor(() => expect(handle?.bridge.extensionConnected).toBe(true));
      if (mode === "responsive") {
        for (let index = 0; index < 4; index += 1) {
          expect(await messageAfter(extension, () => vi.advanceTimersByTimeAsync(20_000))).toEqual({
            type: "ping",
          });
          sendJson(extension, { type: "pong" });
          sendJson(extension, { type: "tabs", tabs: [tab(`beat-${index}`)] });
          await vi.waitFor(() =>
            expect(handle?.bridge.accessibleTabs()[0]?.title).toBe(`beat-${index}`),
          );
        }
        expect(extension.readyState).toBe(WebSocket.OPEN);
        expect(handle.bridge.extensionConnected).toBe(true);
        return;
      }
      client = new WebSocket(`ws://127.0.0.1:${handle.port}/cdp`, { headers: internalHeaders() });
      client.on("error", () => {});
      await once(client, "open");
      const clientFrames: Array<Record<string, unknown>> = [];
      client.on("message", (raw: RawData) => {
        clientFrames.push(JSON.parse(rawDataToString(raw)) as Record<string, unknown>);
      });

      const attachCommand = await messageAfter(extension, () =>
        sendJson(client!, {
          id: 1,
          method: "Target.setAutoAttach",
          params: { autoAttach: true },
        }),
      );
      expect(attachCommand.type).toBe("attach");
      const focusCommand = await messageAfter(extension, () =>
        sendJson(extension, {
          type: "result",
          seq: attachCommand.seq,
          result: { targetId: "target-1" },
        }),
      );
      expect(focusCommand.method).toBe("Emulation.setFocusEmulationEnabled");
      sendJson(extension, { type: "result", seq: focusCommand.seq, result: {} });
      await vi.waitFor(() =>
        expect(clientFrames.some((frame) => frame.method === "Target.attachedToTarget")).toBe(true),
      );
      const attached = clientFrames.find((frame) => frame.method === "Target.attachedToTarget");
      const sessionId = (attached?.params as { sessionId?: string } | undefined)?.sessionId;
      expect(typeof sessionId).toBe("string");

      for (let index = 0; index < 2; index += 1) {
        expect(await messageAfter(extension, () => vi.advanceTimersByTimeAsync(20_000))).toEqual({
          type: "ping",
        });
      }
      expect(extension.readyState).toBe(WebSocket.OPEN);

      expect(
        await messageAfter(extension, () =>
          sendJson(client!, { id: 2, sessionId, method: "Page.getFrameTree" }),
        ),
      ).toMatchObject({ type: "cdp", method: "Page.getFrameTree" });

      versionConnection = await connect();
      expect(await versionStatus(versionConnection)).toBe(200);

      const closed = once(extension, "close");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(handle.bridge.extensionConnected).toBe(false);
      await vi.waitFor(() =>
        expect(clientFrames.find((frame) => frame.id === 2)).toMatchObject({
          error: { message: "extension disconnected" },
        }),
      );
      const [code, reason] = (await closed) as [number, Buffer];
      expect([code, reason.toString()]).toEqual([4000, "extension heartbeat timeout"]);

      expect(await versionStatus(versionConnection)).toBe(503);
    } finally {
      versionConnection?.close();
      client?.terminate();
      extension.terminate();
      await handle?.close();
      handle = null;
      vi.useRealTimers();
    }
  });

  it("keeps an active extension at the pending source limit and recovers after release", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: true });
    const active = await openExtensionSocket(handle, [
      "openclaw-extension-relay",
      `openclaw-extension-token.${KEY}`,
    ]);
    sendJson(active, hello([]));
    await vi.waitFor(() => expect(handle?.bridge.extensionConnected).toBe(true));

    // Alias equivalence is covered at the authority boundary in auth-v3.test.ts.
    // Real sockets use the configured loopback address on every platform.
    const attacker = await Promise.all(
      Array.from({ length: 32 }, () => openExtensionSocket(handle!, EXTENSION_PROTOCOL)),
    );
    expect(active.readyState).toBe(WebSocket.OPEN);
    expect(handle.bridge.extensionConnected).toBe(true);

    const overflow = new WebSocket(`ws://127.0.0.1:${handle.port}/extension`, EXTENSION_PROTOCOL, {
      origin: "chrome-extension://relay-auth-v3-test",
    });
    overflow.on("error", () => {});
    const overflowClosed = once(overflow, "close");
    await once(overflow, "open");
    const [overflowCode] = (await overflowClosed) as [number, Buffer];
    expect(overflowCode).toBe(4013);
    expect(active.readyState).toBe(WebSocket.OPEN);
    expect(handle.bridge.extensionConnected).toBe(true);

    const released = once(attacker[0]!, "close");
    attacker[0]!.close();
    await released;
    const promoted = await authenticateV3Extension(handle);
    sendJson(promoted, hello([], "test-v2", "Chrome/test-v2"));
    await vi.waitFor(() => expect(handle?.bridge.extensionConnected).toBe(true));

    promoted.close();
    active.close();
    for (const socket of attacker.slice(1)) {
      socket.close();
    }
  }, 30_000);

  it.each(["completion on another socket", "replayed client nonce"])(
    "rejects %s without accepting replay",
    async (replay) => {
      handle = await startExtensionRelayServer({ port: 0, token: KEY });
      const first = await connect();
      const second = await connect();
      const body = JSON.stringify(httpHello(handle.port));
      const response = await first.request("POST", CHALLENGE_PATH, body);
      expect(response.status).toBe(200);
      if (replay === "replayed client nonce") {
        expect((await second.request("POST", CHALLENGE_PATH, body)).status).toBe(401);
      } else {
        const challenge = JSON.parse(response.body) as BrowserRelayAuthChallenge;
        const proof = JSON.stringify(completion(challenge));
        expect((await second.request("POST", COMPLETE_PATH, proof)).status).toBe(409);
        expect((await first.request("POST", COMPLETE_PATH, proof)).status).toBe(200);
      }
    },
  );

  it("uses a separate one-GET json-list flow and closes it", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: false });
    attachTestExtension(handle);
    const connection = await connect();
    await authenticateRelayHttp(connection, KEY, "json-list");
    const list = await connection.request("GET", "/json/list");
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body)).toEqual([]);
    expect(list.headers.connection).toBe("close");
  });

  it("gates K-bearing legacy auth but preserves process-ephemeral internal Basic auth", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY, allowLegacyAuth: false });
    attachTestExtension(handle);
    const bearer = await connect();
    expect(
      (await bearer.request("GET", "/json/version", "", { Authorization: `Bearer ${KEY}` })).status,
    ).toBe(401);

    const query = await connect();
    expect((await query.request("GET", `/json/version?token=${KEY}`)).status).toBe(401);

    const internal = await connect();
    expect(await versionStatus(internal)).toBe(200);
  });

  it("rejects query substitutions and duplicate security fields", async () => {
    handle = await startExtensionRelayServer({ port: 0, token: KEY });
    const query = await connect();
    expect((await query.request("POST", `${CHALLENGE_PATH}?x=1`, JSON.stringify({}))).status).toBe(
      400,
    );

    const duplicate = await connect();
    const nonce = randomRelayNonce();
    const body = `{"v":2,"v":1,"keyId":"${relayKeyIdFromHex(KEY)}","clientNonce":"${nonce}","role":"cdp","transport":"connection","method":"GET","resource":"/json/list","flow":"json-list"}`;
    expect((await duplicate.request("POST", CHALLENGE_PATH, body)).status).toBe(400);
    duplicate.close();
  });
});
