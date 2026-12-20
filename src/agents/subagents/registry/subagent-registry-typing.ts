import { getLoadedChannelPluginById } from "../../../channels/plugins/registry-loaded.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntrySourceAssertion } from "../../../config/sessions/session-entry-source-authority.js";
import type { PreparedSessionSourceAuthority } from "../../../config/sessions/session-source-authority.js";
import { sourceDeliveryTargetsMatch } from "../../../infra/outbound/source-delivery-plan.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { stringifyRouteThreadId } from "../../../plugin-sdk/channel-route.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { normalizeAccountId } from "../../../routing/account-id.js";
import { deliveryContextFromSession } from "../../../utils/delivery-context.read.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { listUnsettledRequesterChildrenInRuns } from "./subagent-registry-requester-yield.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const log = createSubsystemLogger("agents/subagent-typing");

type RequesterWaitTyping = { isCurrent: () => boolean };

const requesterWaitTyping = new Map<string, RequesterWaitTyping>();

function sameOrigin(left: DeliveryContext | undefined, right: DeliveryContext) {
  return (
    left !== undefined &&
    left.channel === right.channel &&
    left.to === right.to &&
    normalizeAccountId(left.accountId) === normalizeAccountId(right.accountId) &&
    stringifyRouteThreadId(left.threadId) === stringifyRouteThreadId(right.threadId)
  );
}

function lifecycleRuntimeOf(entry: SubagentRunRecord) {
  return getGatewayContextResolver(entry)?.()?.lifecycleRuntime;
}

function listWaitedChildren(requesterSessionKey: string, requesterAgentId?: string) {
  const children: SubagentRunRecord[] = [];
  for (const child of listUnsettledRequesterChildrenInRuns({
    requesterSessionKey,
    requesterAgentId,
    runs: subagentRuns,
  })) {
    const entry = child.state === "running" ? subagentRuns.get(child.runId) : undefined;
    if (entry && !hasSubagentKill(entry)) {
      children.push(entry);
    }
  }
  return children;
}

export async function startRequesterWaitTyping(params: {
  requesterSessionKey: string;
  requesterAgentId?: string;
}): Promise<void> {
  const requesterSessionKey = params.requesterSessionKey.trim();
  if (!requesterSessionKey) {
    return;
  }
  const key = `requester-wait:${requesterSessionKey}`;
  if (requesterWaitTyping.get(key)?.isCurrent()) {
    return;
  }
  const anchor = listWaitedChildren(requesterSessionKey, params.requesterAgentId).find(
    (entry) =>
      entry.requesterOrigin?.channel &&
      entry.requesterOrigin.to &&
      entry.requesterAgentId &&
      entry.requesterStorePath &&
      lifecycleRuntimeOf(entry)?.startTyping,
  );
  const runtime = anchor && lifecycleRuntimeOf(anchor);
  if (!anchor?.requesterAgentId || !anchor.requesterStorePath || !runtime?.startTyping) {
    return;
  }
  const requesterAgentId = anchor.requesterAgentId;
  let stopped = false;
  let stopTyping: (() => void) | undefined;
  let session: PreparedSessionSourceAuthority | undefined;
  let origin: DeliveryContext | undefined;
  const lease: RequesterWaitTyping = { isCurrent: () => false };
  const stop = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    unsubscribe();
    if (requesterWaitTyping.get(key) === lease) {
      requesterWaitTyping.delete(key);
    }
    stopTyping?.();
    void session?.release?.();
  };
  const assertHostCurrent = () => {
    if (
      stopped ||
      !listWaitedChildren(requesterSessionKey, requesterAgentId).some(
        (entry) =>
          (!origin || sameOrigin(entry.requesterOrigin, origin)) &&
          lifecycleRuntimeOf(entry) === runtime,
      )
    ) {
      throw new Error("Requester is no longer waiting on a child with this route");
    }
  };
  const isCurrent = () => {
    try {
      assertHostCurrent();
      session?.assertCurrent();
      return true;
    } catch {
      stop();
      return false;
    }
  };
  lease.isCurrent = isCurrent;
  requesterWaitTyping.set(key, lease);
  const unsubscribe = subscribeSubagentRunChanges("projection", ({ runIds }) => {
    if (
      !runIds ||
      runIds.some((runId) => {
        const entry = subagentRuns.get(runId);
        return !entry || entry.requesterSessionKey === requesterSessionKey;
      })
    ) {
      isCurrent();
    }
  });
  try {
    const scope = {
      agentId: requesterAgentId,
      sessionKey: requesterSessionKey,
      storePath: anchor.requesterStorePath,
    };
    const requester = await readSessionEntryReadOnlyInWorker(scope, assertHostCurrent);
    const route = deliveryContextFromSession(requester);
    const current = listWaitedChildren(requesterSessionKey, requesterAgentId).find((entry) => {
      const candidate = entry.requesterOrigin;
      return (
        entry.requesterStorePath === anchor.requesterStorePath &&
        lifecycleRuntimeOf(entry) === runtime &&
        candidate?.channel &&
        candidate.to &&
        sourceDeliveryTargetsMatch(
          {
            ...candidate,
            provider: candidate.channel,
            threadId: stringifyRouteThreadId(candidate.threadId),
          },
          route ?? {},
        ) &&
        normalizeAccountId(route?.accountId) === normalizeAccountId(candidate.accountId)
      );
    });
    const currentOrigin = current?.requesterOrigin;
    if (
      !requester ||
      !current ||
      !currentOrigin?.channel ||
      !currentOrigin.to ||
      !getLoadedChannelPluginById(currentOrigin.channel)?.heartbeat?.sendTypingGuarded
    ) {
      stop();
      return;
    }
    origin = currentOrigin;
    const prepared = await captureSessionEntrySourceAssertion({
      scope,
      expected: requester,
      fields: ["sessionId", "lifecycleRevision", "delivery"],
      assertCurrent: assertHostCurrent,
      assertHostCurrent,
      refuse: () => {
        throw new Error("Requester wait typing source changed");
      },
    }).prepareSessionSource();
    if (stopped) {
      await prepared.release?.();
      return;
    }
    session = prepared;
    assertHostCurrent();
    stopTyping = runtime.startTyping({
      ...currentOrigin,
      channel: currentOrigin.channel,
      to: currentOrigin.to,
      agentId: requesterAgentId,
      runId: current.runId,
      key,
      isCurrent,
      onStop: stop,
    });
  } catch {
    stop();
    log.debug("requester wait typing unavailable; final delivery continues");
  }
}

export function startRequesterWaitTypingSafely(params: {
  requesterSessionKey?: string;
  requesterAgentId?: string;
}): void {
  if (!params.requesterSessionKey) {
    return;
  }
  void startRequesterWaitTyping({
    requesterSessionKey: params.requesterSessionKey,
    requesterAgentId: params.requesterAgentId,
  }).catch(() => {
    log.debug("requester wait typing unavailable; final delivery continues");
  });
}
