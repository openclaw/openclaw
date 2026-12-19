import { once } from "node:events";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../test/helpers/temp-dir.js";
import { createDockerHostLocalityServer } from "./docker-host-locality.js";
import { requestJsonlSocket } from "./infra/jsonl-socket.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.runIf(process.platform !== "win32")("Docker host locality socket", () => {
  it("uses current interfaces for every query and can restart on the same socket", async () => {
    const socketPath = path.join(tempDirs.make("oc-host-locality-"), "check.sock");
    const query = (value: unknown) =>
      requestJsonlSocket({
        socketPath,
        requestLine: JSON.stringify(value),
        timeoutMs: 750,
        maxResponseLineBytes: 8,
        accept: (message) => message,
      });
    const interfaces = vi.spyOn(os, "networkInterfaces");
    const entry = (address: string): os.NetworkInterfaceInfoIPv4 => ({
      address,
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: address + "/24",
    });
    for (const restarted of [false, true]) {
      const server = createDockerHostLocalityServer();
      server.listen(socketPath);
      await once(server, "listening");
      try {
        interfaces.mockReturnValue({ bridge: [entry("172.18.0.1")] });
        expect(await query("::ffff:172.18.0.1")).toBe(true);
        if (restarted) {
          continue;
        }
        expect(await query("172.18.0.3")).toBe(false);
        interfaces.mockReturnValue({});
        expect(await query("172.18.0.1")).toBe(false);
        interfaces.mockReturnValue({ replacement: [entry("172.19.0.1")] });
        expect(await query("172.18.0.1")).toBe(false);
        expect(await query("172.19.0.1")).toBe(true);
        interfaces.mockImplementation(() => {
          throw new Error("Interface snapshot unavailable");
        });
        expect(await query("172.19.0.1")).toBe(false);
        for (const invalid of [{ ip: "172.19.0.1" }, "not-an-ip", "x".repeat(129)]) {
          expect(await query(invalid)).toBe(false);
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        });
      }
      expect(await query("172.19.0.1")).toBeNull();
    }
  });

  it("bounds an incomplete request and releases the connection during shutdown", async () => {
    const socketPath = path.join(tempDirs.make("oc-host-locality-"), "check.sock");
    const server = createDockerHostLocalityServer();
    server.listen(socketPath);
    await once(server, "listening");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const connected = new Promise<net.Socket>((resolve) => {
      server.once("connection", resolve);
    });
    const client = net.connect(socketPath);
    const response = new Promise<Buffer>((resolve) => {
      client.once("data", resolve);
    });
    const closed = once(client, "close");
    const peer = await connected;
    const received = once(peer, "data");
    client.write('"172.18.');
    await received;
    const stopped = new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    try {
      await vi.advanceTimersByTimeAsync(500);
      const line = await response;
      expect(line.toString()).toBe("false\n");
      await closed;
      await stopped;
    } finally {
      client.destroy();
      peer.destroy();
      await stopped;
    }
  });
});
