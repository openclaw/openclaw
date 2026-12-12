import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { isTarget } from "./catalog-target.ts";
import type { DraftPlaceState } from "./draft-place-state.ts";
import type { NewSessionRouteData } from "./location.ts";

const NEW_CHAT_SHOWN_METHOD = "sessions.newChat.shown";

type ShownNewChat = {
  client: Pick<GatewayBrowserClient, "request">;
  agentId: string;
  model: string;
  agentRuntime: string | undefined;
};

export function createNewChatShownSignal(
  read: () => {
    context: ApplicationContext | undefined;
    data: NewSessionRouteData | undefined;
    place: DraftPlaceState;
    ready: boolean;
  },
) {
  let sent: ShownNewChat | null = null;
  let disposed = false;
  const report = () => synchronize(true);
  const stops = [
    listen(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        withdraw();
      } else {
        report();
      }
    }),
    listen(window, "focus", report),
  ];

  function synchronize(force = false) {
    const next = readShown();
    if (!next) {
      withdraw();
      return;
    }
    if (
      !force &&
      sent?.client === next.client &&
      sent.agentId === next.agentId &&
      sent.model === next.model &&
      sent.agentRuntime === next.agentRuntime
    ) {
      return;
    }
    sent = next;
    const pick = next.model
      ? { model: next.model, ...(next.agentRuntime ? { agentRuntime: next.agentRuntime } : {}) }
      : {};
    send(next.client, { agentId: next.agentId, ...pick });
  }

  function withdraw() {
    const reported = sent;
    if (!reported) {
      return;
    }
    sent = null;
    const snapshot = read().context?.gateway.snapshot;
    if (
      reported.client === snapshot?.client &&
      canCallGatewayMethod(snapshot, NEW_CHAT_SHOWN_METHOD, "operator.read", {
        requireAdvertisement: false,
      })
    ) {
      send(reported.client, { agentId: reported.agentId, shown: false });
    }
  }

  function send(client: ShownNewChat["client"], params: Record<string, unknown>) {
    const gateway = read().context?.gateway;
    const hello = gateway?.snapshot.hello;
    void client
      .request(NEW_CHAT_SHOWN_METHOD, params, { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS })
      .catch((error: unknown) => {
        const current = gateway?.snapshot;
        if (
          current?.client === client &&
          current.hello === hello &&
          current.phase === "connected"
        ) {
          console.error(`[sessions] ${NEW_CHAT_SHOWN_METHOD} failed:`, error);
        }
      });
  }

  function readShown(): ShownNewChat | null {
    const { context, data, place, ready } = read();
    const snapshot = context?.gateway.snapshot;
    if (
      disposed ||
      !ready ||
      document.visibilityState === "hidden" ||
      isTarget(data) ||
      !place.agentId ||
      place.remotePlacement ||
      place.hostedEnvironment ||
      !canCallGatewayMethod(snapshot, NEW_CHAT_SHOWN_METHOD, "operator.read", {
        requireAdvertisement: false,
      }) ||
      !snapshot?.client
    ) {
      return null;
    }
    return {
      client: snapshot.client,
      agentId: place.agentId,
      model: place.modelControl.modelForSubmission(),
      agentRuntime: normalizeOptionalString(place.modelControl.agentRuntime),
    };
  }

  return {
    synchronize: () => synchronize(),
    dispose() {
      withdraw();
      disposed = true;
      for (const stop of stops.splice(0)) {
        stop();
      }
    },
  };
}
