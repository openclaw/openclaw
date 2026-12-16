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
  explicitlyAddressed: boolean;
  route: ResolvedAgentRoute;
  isActive: () => boolean;
};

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
const runs = new WeakMap<SlackMonitorContext["app"], Map<string, Set<SlackSessionRunTarget>>>();

function addressKey(
  address: SlackSessionAddress,
  kind: "publisher" | "request" = "publisher",
): string {
  return JSON.stringify([
    address.eventScope?.teamId ?? "",
    address.channelId,
    address.threadTs,
    kind,
  ]);
}

/** The dispatch owner releases both publishers and inbound-only request anchors. */
export function registerSlackSessionRun(
  ctx: SlackMonitorContext,
  address: SlackSessionAddress & { requestRootTs?: string },
  route: ResolvedAgentRoute,
  explicitlyAddressed = false,
): () => void {
  const threadTs = address.threadTs ?? address.requestRootTs;
  if (!threadTs) {
    return () => {};
  }
  const byAddress = runs.get(ctx.app) ?? new Map<string, Set<SlackSessionRunTarget>>();
  runs.set(ctx.app, byAddress);
  const key = addressKey({ ...address, threadTs }, address.threadTs ? "publisher" : "request");
  const targets = byAddress.get(key) ?? new Set<SlackSessionRunTarget>();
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
  const byAddress = runs.get(ctx.app);
  for (const kind of ["publisher", "request"] as const) {
    for (const target of byAddress?.get(addressKey(address, kind)) ?? []) {
      if (target.explicitlyAddressed) {
        return true;
      }
    }
  }
  return false;
}

export function getSlackThreadReplySessionKey(
  ctx: SlackMonitorContext,
  address: SlackSessionAddress,
) {
  const requests = runs.get(ctx.app)?.get(addressKey(address, "request"));
  return requests
    ? [...requests].at(-1)?.route.sessionKey
    : getSlackSessionRuns(ctx, address).at(-1)?.route.sessionKey;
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
