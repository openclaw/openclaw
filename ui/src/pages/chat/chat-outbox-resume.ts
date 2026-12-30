import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { visibleDeliverySessionMatches } from "../../lib/sessions/navigation.ts";
import { chatOutboxOwner, chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import { captureOfflineDelivery } from "./chat-outbox-scopes.ts";
import { parkedChatQueueRows } from "./chat-queue-pause.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatSendActiveRun, surfaceChatDeliveryFailure } from "./chat-send-support.ts";

export function isStaleExplicitSteer(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
  durable: ChatQueueItem | undefined,
  options?: { explicitSteer?: ChatQueueItem; routingSessionKey?: string },
): boolean {
  return Boolean(
    options?.explicitSteer &&
    (!durable ||
      chatOutboxPaneBinding(host) === null ||
      durable.queueMode !== "steer" ||
      !sameQueuedDeliveryVersion(durable, options.explicitSteer) ||
      parkedChatQueueRows(host, scope)?.has(item.id) ||
      !visibleDeliverySessionMatches(
        host,
        scope,
        item.routingSessionKey,
        options.routingSessionKey,
      )),
  );
}

export function deferResumedChatQueueItem(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
  options?: { explicitSteer?: ChatQueueItem; submitSteer?: boolean; allowActiveRunSend?: boolean },
): boolean {
  const steered =
    item.queueMode === "steer" &&
    (options?.submitSteer === true ||
      (options?.explicitSteer !== undefined &&
        sameQueuedDeliveryVersion(item, options.explicitSteer)));
  const goal = Boolean(item.intent && options?.allowActiveRunSend);
  const priority = steered || goal;
  const predecessor = chatOutboxOwner(host).admissions.deliveryBarrier(host, scope, item, priority);
  if (!predecessor) {
    return false;
  }
  if (predecessor === "unverified" || chatOutboxPaneBinding(host) === null) {
    return true;
  }
  const goalRunId = goal ? chatSendActiveRun(host).activeRunId : undefined;
  const delivery = captureOfflineDelivery(host, scope, item.routingSessionKey);
  const resolve = () => delivery.resolve() ?? (!steered && delivery.isCurrent() ? host : undefined);
  const wake = async () => {
    try {
      const { scheduleStoredChatOutboxDrain, chatOutboxDrainDependencies, canSteerSessionTurn } =
        await retryControlUiImport(() => import("./chat-send-delivery.runtime.ts"));
      const next = resolve();
      if (next) {
        const resumeGoal = (pane: ChatHost, durable: ChatQueueItem) =>
          pane === delivery.resolve() &&
          goalRunId === chatSendActiveRun(pane).activeRunId &&
          (!item.sessionId || item.sessionId === pane.currentSessionId) &&
          canSteerSessionTurn(pane) &&
          !parkedChatQueueRows(pane, scope)?.has(item.id) &&
          durable.intent !== undefined &&
          sameQueuedDeliveryVersion(durable, { ...item, sendState: "waiting-idle" });
        await scheduleStoredChatOutboxDrain(
          next,
          scope,
          chatOutboxDrainDependencies,
          priority ? item.id : undefined,
          priority
            ? {
                routingSessionKey: next.sessionKey,
                userInitiated: true,
                ...(steered ? { explicitSteer: item } : { allowActiveRunSend: true, resumeGoal }),
              }
            : undefined,
        );
      }
    } catch (error) {
      const next = resolve();
      if (next) {
        surfaceChatDeliveryFailure(next, scope.sessionKey, scope.agentId, formatUiError(error), {
          routingSessionKey: item.routingSessionKey,
        });
      }
    }
  };
  if (priority) {
    void predecessor.settled.promise.then(wake);
  } else {
    if (!predecessor.wake) {
      void predecessor.settled.promise.then(() => predecessor.wake?.());
    }
    predecessor.wake = wake;
  }
  return true;
}
