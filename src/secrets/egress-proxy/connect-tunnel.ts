import net from "node:net";
import type { Duplex } from "node:stream";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";

export function connectTargetOrigin(
  scheme: "http" | "https",
  target: { hostname: string; port: number },
): string {
  const host = net.isIPv6(target.hostname) ? `[${target.hostname}]` : target.hostname;
  return `${scheme}://${host}:${target.port}`;
}

export function isLiteralLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || (net.isIPv4(host) && host.startsWith("127."));
}

export function startsWithTlsHandshake(socket: Duplex): Promise<boolean | null> {
  return new Promise((resolve) => {
    const settle = () => {
      clearTimeout(deadline);
      socket.off("readable", settle);
      socket.off("close", settle);
      const chunk: Buffer | null = socket.read();
      if (chunk) {
        socket.unshift(chunk);
      }
      resolve(chunk ? chunk[0] === 0x16 : null);
    };
    const deadline = setTimeout(
      () => {
        socket.destroy();
        settle();
      },
      resolveTimeoutMs("secrets.connect-tunnel", 30_000),
    );
    deadline.unref();
    socket.once("readable", settle);
    socket.once("close", settle);
    if (socket.destroyed || socket.readableLength > 0) {
      settle();
    }
  });
}
