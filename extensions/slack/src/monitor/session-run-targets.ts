import type { ResolvedAgentRoute } from "openclaw/plugin-sdk/routing";
import { captureSessionEntryCurrentCheckAsync } from "openclaw/plugin-sdk/session-binding-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import type { SlackMonitorContext } from "./context.js";
import type { SlackEventScope } from "./event-scope.js";

type SlackSessionAddress = {
  channelId: string;
  threadTs?: string;
  eventScope?: Pick<SlackEventScope, "teamId">;
};

type SlackSessionRunTarget = {
  route: ResolvedAgentRoute;
  isActive: () => boolean;
};
type RegisteredSlackSessionRun = SlackSessionRunTarget & { explicitlyAddressed: boolean };

export async function captureSlackSessionTargetGuard(
  ctx: SlackMonitorContext,
  target: ReturnType<typeof getSlackSessionRuns>[number],
) {
  const { route } = target;
  let stopped = false;
  const guard = await captureSessionEntryCurrentCheckAsync({
    agentId: route.agentId,
    sessionKey: route.sessionKey,
    storePath: resolveStorePath(ctx.cfg.session?.store, { agentId: route.agentId }),
    isActive: () => target.isActive() || (stopped && target.isUnreplaced()),
  });
  return {
    ...guard,
    isCurrent: Object.assign(guard.isCurrent, {
      onTargetStopped: () => {
        stopped = true;
      },
    }),
  };
}

// Reloaded turn contexts inherit the same Bolt app; each new monitor owns a new app.
const runs = new WeakMap<SlackMonitorContext["app"], Map<string, Set<RegisteredSlackSessionRun>>>();

function addressKey(address: SlackSessionAddress): string {
  return JSON.stringify([address.eventScope?.teamId ?? "", address.channelId, address.threadTs]);
}

/** Registers the exact publisher before status/output; the dispatch owner must release it. */
export function registerSlackSessionRun(
  ctx: SlackMonitorContext,
  address: SlackSessionAddress,
  route: ResolvedAgentRoute,
  explicitlyAddressed = false,
): () => void {
  if (!address.threadTs) {
    return () => {};
  }
  const byAddress = runs.get(ctx.app) ?? new Map<string, Set<RegisteredSlackSessionRun>>();
  runs.set(ctx.app, byAddress);
  const key = addressKey(address);
  const targets = byAddress.get(key) ?? new Set<RegisteredSlackSessionRun>();
  byAddress.set(key, targets);
  const target = { route, explicitlyAddressed, isActive: () => targets.has(target) };
  targets.add(target);
  return () => {
    targets.delete(target);
    // A completed dispatch must not erase another publisher or a replacement registration.
    if (targets.size === 0 && byAddress.get(key) === targets) {
      byAddress.delete(key);
    }
  };
}

export function hasAddressedSlackSessionRun(
  ctx: Pick<SlackMonitorContext, "app">,
  address: SlackSessionAddress,
): boolean {
  for (const target of runs.get(ctx.app)?.get(addressKey(address)) ?? []) {
    if (target.explicitlyAddressed) {
      return true;
    }
  }
  return false;
}

export function getSlackSessionRuns(ctx: SlackMonitorContext, address: SlackSessionAddress) {
  const key = addressKey(address);
  const current = () => runs.get(ctx.app)?.get(key);
  const targets = [...(current() ?? [])];
  return [...new Map(targets.map((target) => [target.route.sessionKey, target])).values()].map(
    (target) => ({
      route: target.route,
      isUnreplaced: () => [...(current() ?? [])].every((candidate) => targets.includes(candidate)),
      isActive: () =>
        targets.some(
          (candidate) =>
            candidate.route.sessionKey === target.route.sessionKey && candidate.isActive(),
        ),
    }),
  );
}
