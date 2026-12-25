import { chromium } from "playwright-core";

export class UnresponsiveCdpTargetError extends Error {
  constructor(targetIds: string[]) {
    super(targetIds.join(", "));
  }
}

export function connectOverCdpTransport(
  connectionUrl: string,
  opts: { timeout: number; headers: Record<string, string> },
) {
  return chromium.connectOverCDP(connectionUrl, {
    timeout: opts.timeout,
    headers: opts.headers,
  });
}
