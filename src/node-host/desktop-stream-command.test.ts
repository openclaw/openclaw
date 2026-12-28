import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as rfbProbe from "../gateway/desktop/rfb-probe.js";
import { rawDataToString } from "../infra/ws.js";
import {
  invokeNodeDesktopStream,
  invokeNodeWorkerDesktopStream,
} from "./desktop-stream-command.js";
import {
  listen,
  portOf,
  streamParams,
  TICKET,
  useStreamFixture,
} from "./stream-command.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { cleanups, closeServer } = useStreamFixture();
afterEach(() => vi.restoreAllMocks());

async function listenRfbSecurity(securityTypes: number[]) {
  const peers = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    socket.on("error", handleExpectedPeerTeardownError);
    socket.write(Buffer.from("RFB 003.008\n", "ascii"));
    socket.once("data", () => socket.write(Buffer.from([securityTypes.length, ...securityTypes])));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = portOf(server);
  closeServer(server, peers);
  return { port, peers };
}

function handleExpectedPeerTeardownError(error: NodeJS.ErrnoException): void {
  if (error.code !== "ECONNRESET" && error.code !== "EPIPE") {
    throw error;
  }
}

describe("node desktop stream command", () => {
  it("retains the default loopback VNC route without a native provider", async () => {
    const probe = vi.spyOn(rfbProbe, "connectRfbServer").mockResolvedValue({ kind: "unreachable" });
    try {
      await expect(
        invokeNodeDesktopStream({
          paramsJSON: streamParams("desktop"),
          gatewayUrl: "ws://127.0.0.1:1",
          config: { enabled: true },
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow("loopback RFB server is unavailable on port 5900");
      expect(probe).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalledWith(
        expect.objectContaining({ host: "127.0.0.1", port: 5900 }),
      );
    } finally {
      probe.mockRestore();
    }
  });

  it("refuses streaming when the node-local setting is disabled", async () => {
    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: false },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("desktop host streaming is disabled on this node");
  });

  it("keeps an offline VNC desktop unavailable without native consent", async () => {
    vi.spyOn(rfbProbe, "connectRfbServer").mockResolvedValue({
      kind: "unreachable",
      connectionRefused: true,
    });
    const openComputer = vi.fn(async () => {
      throw new Error("unexpected native capture");
    });
    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: true },
        signal: new AbortController().signal,
        openComputer,
      }),
    ).rejects.toThrow("loopback RFB server is unavailable");
    expect(openComputer).not.toHaveBeenCalled();
  });

  it("identifies missing native setup only after the implicit VNC port refuses", async () => {
    const probe = vi.spyOn(rfbProbe, "connectRfbServer");
    const open = () =>
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: true, native: true },
        signal: new AbortController().signal,
      });
    probe.mockResolvedValueOnce({ kind: "unreachable" });
    await expect(open()).rejects.toThrow("loopback RFB server is unavailable");
    probe.mockResolvedValueOnce({ kind: "unreachable", connectionRefused: true });
    await expect(open()).rejects.toThrow("Enable a supported computer provider on the paired node");
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it.each(["native", "vnc"] as const)(
    "preserves the implicit %s route with a native provider",
    async (route) => {
      const connect = rfbProbe.connectRfbServer;
      const rfb = route === "vnc" ? await listenRfbSecurity([2]) : undefined;
      const probe = vi.spyOn(rfbProbe, "connectRfbServer");
      if (rfb) {
        probe.mockImplementation((request) => connect({ ...request, port: rfb.port }));
      } else {
        probe.mockResolvedValue({ kind: "unreachable", connectionRefused: true });
      }
      const server = http.createServer();
      const wss = new WebSocketServer({ server, path: "/node-desktop/attach" });
      cleanups.push(async () => {
        for (const client of wss.clients) {
          client.terminate();
        }
        await new Promise<void>((resolve) => {
          wss.close(() => server.close(() => resolve()));
        });
      });
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const received = new Promise<{ metadata: unknown; banner: string }>((resolve) => {
        wss.once("connection", (ws) => {
          ws.once("message", (data) => {
            const metadata: unknown = JSON.parse(rawDataToString(data));
            ws.once("message", (frame) => resolve({ metadata, banner: rawDataToString(frame) }));
          });
        });
      });
      const controller = new AbortController();
      const close = vi.fn(async () => undefined);
      const snapshot = vi.fn();
      const openComputer = vi.fn(async () => ({ snapshot, act: vi.fn(), close }));
      const running = invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: `ws://127.0.0.1:${portOf(server)}`,
        config: { enabled: true, native: true },
        signal: controller.signal,
        openComputer,
      });
      void running.catch(() => undefined);
      cleanups.push(async () => {
        controller.abort();
        await running.catch(() => undefined);
      });
      expect(await received).toEqual({
        metadata: { auth: route === "native" ? "paired-native" : "vnc-password" },
        banner: route === "vnc" ? "RFB 003.008\n\x01\x02" : "RFB 003.008\n",
      });
      expect(snapshot).not.toHaveBeenCalled();
      controller.abort();
      await running;
      expect(close).toHaveBeenCalledTimes(route === "native" ? 1 : 0);
      expect(openComputer).toHaveBeenCalledTimes(route === "native" ? 1 : 0);
      expect(probe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ host: "127.0.0.1", port: 5900 }),
      );
    },
  );

  it("reports native cleanup failure through the invocation when cancelled during attach", async () => {
    vi.spyOn(rfbProbe, "connectRfbServer").mockResolvedValue({
      kind: "unreachable",
      connectionRefused: true,
    });
    const controller = new AbortController();
    const server = http.createServer();
    server.once("upgrade", (_req, socket) => {
      controller.abort();
      socket.destroy();
    });
    await listen(server);
    closeServer(server);
    const failure = new Error("native desktop route is closed");
    const close = vi.fn(async () => {
      throw failure;
    });
    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: `ws://127.0.0.1:${portOf(server)}`,
        config: { enabled: true, native: true },
        signal: controller.signal,
        openComputer: async () => ({ snapshot: vi.fn(), act: vi.fn(), close }),
      }),
    ).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  });

  it("does not fall back to an external desktop when the native provider refuses", async () => {
    const probe = vi
      .spyOn(rfbProbe, "connectRfbServer")
      .mockResolvedValue({ kind: "unreachable", connectionRefused: true });
    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: true, native: true },
        signal: new AbortController().signal,
        openComputer: async () => {
          throw new Error("Computer Use permission denied");
        },
      }),
    ).rejects.toThrow("Computer Use permission denied");
    expect(probe).toHaveBeenCalledOnce();
  });

  it.each([
    { kind: "unreachable" as const },
    { kind: "timeout" as const },
    { kind: "not-rfb" as const, banner: "HTTP/1.1 200" },
    { kind: "rfb" as const, securityTypes: [1] },
    { kind: "rfb" as const, securityTypes: [19] },
  ])("never bypasses an ambiguous or refused implicit VNC server ($kind)", async (result) => {
    const stream = new PassThrough();
    const probe = vi
      .spyOn(rfbProbe, "connectRfbServer")
      .mockResolvedValue(result.kind === "rfb" ? { ...result, stream } : result);
    const openComputer = vi.fn(async () => {
      throw new Error("native must not bypass VNC refusal");
    });
    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: true },
        signal: new AbortController().signal,
        openComputer,
      }),
    ).rejects.toThrow(/RFB server|security is unsupported/);
    expect(openComputer).not.toHaveBeenCalled();
    expect(probe).toHaveBeenCalledOnce();
    stream.destroy();
  });

  it("explains how to enable the local desktop server when no RFB listener exists", async () => {
    const openComputer = vi.fn(async () => {
      throw new Error("native provider must not handle an explicit VNC route");
    });
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = portOf(server);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });

    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop"),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: true, port },
        signal: new AbortController().signal,
        openComputer,
      }),
    ).rejects.toThrow(/Screen Sharing.*authenticated loopback VNC server/);
    expect(openComputer).not.toHaveBeenCalled();
  });

  it.each([
    ["caller-selected host", { host: "192.0.2.10" }],
    ["relative password path", { passwordFilePath: "vnc.password" }],
    ["invalid RFB port", { port: 65_536 }],
    ["account without password file", { username: "worker" }],
    ["oversized account", { username: "x".repeat(64), passwordFilePath: path.resolve("password") }],
  ])("rejects worker stream payload with %s", async (_name, override) => {
    await expect(
      invokeNodeWorkerDesktopStream({
        paramsJSON: streamParams("desktop", {
          port: 5900,
          ...override,
        }),
        gatewayUrl: "ws://127.0.0.1:1",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("INVALID_REQUEST");
  });

  it.each([
    {
      name: "unauthenticated server",
      securityType: 1,
      username: undefined,
      message: "refusing unauthenticated loopback RFB server",
    },
    {
      name: "unsupported scheme",
      securityType: 19,
      username: undefined,
      message: "loopback RFB server security is unsupported",
    },
    {
      name: "managed account without ARD",
      securityType: 2,
      username: "worker",
      message: "loopback RFB server security is unsupported",
    },
  ])(
    "refuses $name and closes its connection before Gateway attach",
    async ({ securityType, username, message }) => {
      const rfb = await listenRfbSecurity([securityType]);

      await expect(
        invokeNodeWorkerDesktopStream({
          paramsJSON: streamParams("desktop", {
            port: rfb.port,
            ...(username ? { username, passwordFilePath: path.resolve("unused-password") } : {}),
          }),
          gatewayUrl: "ws://127.0.0.1:1",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(message);
      await vi.waitFor(() => expect(rfb.peers.size).toBe(0));
    },
  );

  it("bounds the provider-owned VNC password file", async () => {
    const rfb = await listenRfbSecurity([2]);
    const root = tempDirs.make("desktop-password-");
    const oversized = path.join(root, "oversized");
    await fs.writeFile(oversized, "x".repeat(4 * 1024 + 1));

    for (const [passwordFilePath, message] of [
      [root, "must be a regular file"],
      [oversized, "is too large"],
    ] as const) {
      await expect(
        invokeNodeWorkerDesktopStream({
          paramsJSON: streamParams("desktop", {
            port: rfb.port,
            passwordFilePath,
          }),
          gatewayUrl: "ws://127.0.0.1:1",
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow(message);
      await vi.waitFor(() => expect(rfb.peers.size).toBe(0));
    }
  });

  it("honors cancellation before reading a VNC password file", async () => {
    const rfb = await listenRfbSecurity([2]);
    const root = tempDirs.make("desktop-password-");
    const passwordFilePath = path.join(root, "password");
    await fs.writeFile(passwordFilePath, "secret");
    const controller = new AbortController();
    controller.abort(new Error("desktop owner closed"));

    await expect(
      invokeNodeWorkerDesktopStream({
        paramsJSON: streamParams("desktop", {
          port: rfb.port,
          passwordFilePath,
        }),
        gatewayUrl: "ws://127.0.0.1:1",
        signal: controller.signal,
      }),
    ).rejects.toThrow("desktop owner closed");
  });

  it("refuses a caller-selected RFB target before dialing", async () => {
    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop", {
          target: { host: "192.0.2.10", port: 5900 },
        }),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: true },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("unsupported fields");
  });

  it("refuses an attach path that changes the connected gateway origin", async () => {
    await expect(
      invokeNodeDesktopStream({
        paramsJSON: streamParams("desktop", {
          attachPath: `//attacker.example/node-desktop/attach?ticket=${TICKET}`,
        }),
        gatewayUrl: "ws://127.0.0.1:1",
        config: { enabled: true },
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("ticket and attachPath required");
  });

  it.each([
    ...["", "/openclaw-gw", "/openclaw-gw/"].flatMap((contextPath) =>
      [
        { securityTypes: [2], auth: "vnc-password", username: undefined },
        { securityTypes: [30], auth: "ard-account", username: "worker" },
      ].map(({ securityTypes, auth, username }) => ({
        securityTypes,
        auth,
        username,
        contextPath,
        workerAuth: auth,
      })),
    ),
    {
      contextPath: "",
      securityTypes: [2, 30],
      username: "worker",
      auth: "vnc-password",
      workerAuth: "ard-account",
    },
  ])(
    "authenticates public and worker attaches through $contextPath with security $securityTypes and tears down on cancellation",
    async ({ contextPath, securityTypes, username, auth, workerAuth }) => {
      const passwordFilePath = path.join(tempDirs.make("desktop-account-"), "password");
      await fs.writeFile(passwordFilePath, "lease-password\n");
      const { port: rfbPort, peers: rfbPeers } = await listenRfbSecurity(securityTypes);

      const httpServer = http.createServer();
      const wss = new WebSocketServer({
        server: httpServer,
        path: `${contextPath.replace(/\/$/u, "")}/node-desktop/attach`,
      });
      const streams: Array<{
        accessHeaders: [string | undefined, string | undefined];
        closed: boolean;
        metadata?: unknown;
      }> = [];
      wss.on("connection", (ws, request) => {
        const stream: (typeof streams)[number] = {
          accessHeaders: [
            request.headers["cf-access-client-id"],
            request.headers["cf-access-client-secret"],
          ] as [string | undefined, string | undefined],
          closed: false,
        };
        streams.push(stream);
        ws.once("message", (data) => {
          stream.metadata = JSON.parse(rawDataToString(data));
        });
        ws.once("close", () => {
          stream.closed = true;
        });
      });
      await new Promise<void>((resolve) => {
        httpServer.listen(0, "127.0.0.1", resolve);
      });
      const gatewayPort = portOf(httpServer);
      cleanups.push(
        async () =>
          await new Promise<void>((resolve) => {
            wss.close(() => httpServer.close(() => resolve()));
          }),
      );

      for (const kind of ["public", "worker"] as const) {
        const controller = new AbortController();
        const emitStatus = vi.fn(async () => undefined);
        const connection = {
          paramsJSON: streamParams(
            "desktop",
            kind === "worker"
              ? { port: rfbPort, passwordFilePath, ...(username ? { username } : {}) }
              : {},
          ),
          gatewayUrl: `ws://127.0.0.1:${gatewayPort}${contextPath}`,
          gatewayCloudflareAccess: {
            clientId: "desktop-client-id",
            clientSecret: "desktop-client-secret",
          },
          signal: controller.signal,
        };
        const running =
          kind === "worker"
            ? invokeNodeWorkerDesktopStream(connection)
            : invokeNodeDesktopStream({
                ...connection,
                config: { enabled: true, port: rfbPort },
                emitStatus,
              });
        void running.catch(() => undefined);
        cleanups.push(async () => {
          controller.abort();
          await running.catch(() => undefined);
        });
        await vi.waitFor(() => expect(streams).toHaveLength(kind === "public" ? 1 : 2));
        const stream = streams.at(-1);
        if (!stream) {
          throw new Error("expected desktop stream attachment");
        }
        expect(stream.accessHeaders).toEqual(["desktop-client-id", "desktop-client-secret"]);
        await vi.waitFor(() =>
          expect(stream.metadata).toEqual({
            auth: kind === "worker" ? workerAuth : auth,
            ...(kind === "worker" ? { vncPassword: "lease-password" } : {}),
          }),
        );
        if (kind === "public") {
          await vi.waitFor(() =>
            expect(emitStatus).toHaveBeenCalledWith("desktop stream attached\n"),
          );
        }

        controller.abort();

        await expect(running).resolves.toBeUndefined();
        await vi.waitFor(() => expect(stream.closed).toBe(true));
        await vi.waitFor(() => expect(rfbPeers.size).toBe(0));
      }
    },
  );
});
