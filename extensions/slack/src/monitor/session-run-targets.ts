import type { ResolvedAgentRoute } from "openclaw/plugin-sdk/routing";
import { captureSessionEntryCurrentCheckAsync } from "openclaw/plugin-sdk/session-binding-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import type { SlackMonitorContext } from "./context.js";
import type { SlackEventScope } from "./event-scope.js";

type SlackSessionAddress = {
  channelId: string;
  threadTs?: string;
  eventScope?: SlackEventScope;
};

type SlackSessionRunTarget = {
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

export function registerSlackSessionRun(
  ctx: SlackMonitorContext,
  address: SlackSessionAddress & { requestRootTs?: string },
  route: ResolvedAgentRoute,
): () => void {
  const keys = [
    ...(address.threadTs ? [addressKey(address)] : []),
    ...(address.requestRootTs
      ? [addressKey({ ...address, threadTs: address.requestRootTs }, "request")]
      : []),
  ];
  if (keys.length === 0) {
    return () => {};
  }
  const byAddress = runs.get(ctx.app) ?? new Map<string, Set<SlackSessionRunTarget>>();
  runs.set(ctx.app, byAddress);
  const releases = keys.map((key) => {
    const targets = byAddress.get(key) ?? new Set<SlackSessionRunTarget>();
    byAddress.set(key, targets);
    const target = { route, isActive: () => targets.has(target) };
    targets.add(target);
    return () => {
      targets.delete(target);
      if (targets.size === 0 && byAddress.get(key) === targets) {
        byAddress.delete(key);
      }
    };
  });
  return () => releases.forEach((release) => release());
}

export function getSlackRequestSessionKey(ctx: SlackMonitorContext, address: SlackSessionAddress) {
  return [...(runs.get(ctx.app)?.get(addressKey(address, "request")) ?? [])].at(-1)?.route
    .sessionKey;
}

export function getSlackThreadReplySessionKey(
  ctx: SlackMonitorContext,
  address: SlackSessionAddress,
) {
  return (
    getSlackRequestSessionKey(ctx, address) ??
    getSlackSessionRuns(ctx, address).at(-1)?.route.sessionKey
  );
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
