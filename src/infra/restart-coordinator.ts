import { createGatewayActiveWorkSnapshot } from "./gateway-active-work.js";
import type { RestartEmitHooks } from "./restart-request.js";
import { scheduleGatewayRestart, type ScheduledRestart } from "./restart.js";

export type SafeGatewayRestartRequestResult = {
  ok: true;
  status: "scheduled" | "deferred" | "coalesced";
  preflight: ReturnType<typeof createSafeGatewayRestartPreflight>;
  restart: ScheduledRestart;
};

export function createSafeGatewayRestartPreflight() {
  const { idle, counts, blockers, writeCustody } = createGatewayActiveWorkSnapshot();
  const details = blockers.map((blocker) => blocker.message);
  // Backup and migration hold writes without adding a suspension blocker.
  // Session mutations and terminal writes already appear in blockers.
  for (const { phase, count } of writeCustody) {
    if (phase === "backup" || phase === "migration") {
      details.push(`${count} active ${phase} write(s)`);
    }
  }
  return {
    safe: idle,
    counts,
    blockers,
    // A busy preview can still be bypassed or join a pending restart.
    // Only the scheduling result knows whether this request was deferred.
    summary: idle ? "safe to restart now" : details.join("; "),
  };
}

export function scheduleSafeGatewayRestart(
  opts: {
    reason?: string;
    skipDeferral?: boolean;
    sessionKey?: string;
    emitHooks?: RestartEmitHooks;
  } = {},
): SafeGatewayRestartRequestResult {
  const preflight = createSafeGatewayRestartPreflight();
  const skipDeferral = opts.skipDeferral === true;
  const restart = scheduleGatewayRestart({
    delayMs: 0,
    reason: opts.reason ?? "gateway.restart.safe",
    ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}),
    ...(opts.emitHooks ? { emitHooks: opts.emitHooks } : {}),
    ...(skipDeferral ? { preservePendingEmitHooksOnDeferralBypass: true, skipDeferral: true } : {}),
  });
  const status = restart.coalesced
    ? "coalesced"
    : skipDeferral || preflight.safe
      ? "scheduled"
      : "deferred";
  return {
    ok: true,
    status,
    preflight,
    restart,
  };
}
