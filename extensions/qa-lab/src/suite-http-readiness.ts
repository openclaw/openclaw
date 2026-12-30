import { setTimeout as sleep } from "node:timers/promises";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { discardIgnoredResponseBody } from "./ignored-response-body.js";

export async function waitForQaHttpReady(
  url: string,
  timeoutMs: number,
  pollIntervalMs: number,
  auditContext: string,
): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  let remainingMs: number;
  while ((remainingMs = deadline - performance.now()) > 0) {
    try {
      const { response, release } = await fetchWithSsrFGuard({
        url,
        policy: { allowPrivateNetwork: true },
        timeoutMs: Math.ceil(remainingMs),
        auditContext,
      });
      try {
        await discardIgnoredResponseBody(response);
      } finally {
        await release();
      }
      if (response.ok) {
        return performance.now() < deadline;
      }
    } catch {}
    remainingMs = deadline - performance.now();
    if (remainingMs > 0) {
      await sleep(Math.min(pollIntervalMs, remainingMs));
    }
  }
  return false;
}
