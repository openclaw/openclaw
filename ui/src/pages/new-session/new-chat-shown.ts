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
  /** The harness picked with the model: a chat started now runs its turns there. */
  agentRuntime: string | undefined;
};

/**
 * Tells the Gateway that this New chat page is on screen, so it can load the model a new chat
 * would start with: when the page shows or becomes visible again, when its agent, picked model or
 * harness changes, and on each window focus.
 */
export function createNewChatShownSignal(
  read: () => {
    context: ApplicationContext | undefined;
    data: NewSessionRouteData | undefined;
    place: DraftPlaceState;
    /** False while saved choices restore, a chat is being started, or the page is not mounted. */
    ready: boolean;
  },
) {
  let sent: ShownNewChat | null = null;
  let disposed = false;
  const report = () => synchronize(true);
  const stops = [
    listen(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        sent = null;
      } else {
        report();
      }
    }),
    listen(window, "focus", report),
  ];

  function synchronize(force = false) {
    const next = readShown();
    if (
      !next ||
      (!force &&
        sent?.client === next.client &&
        sent.agentId === next.agentId &&
        sent.model === next.model &&
        sent.agentRuntime === next.agentRuntime)
    ) {
      return;
    }
    sent = next;
    // As sessions.create takes them: a harness only together with a picked model.
    const pick = next.model
      ? { model: next.model, ...(next.agentRuntime ? { agentRuntime: next.agentRuntime } : {}) }
      : {};
    void next.client
      .request(
        NEW_CHAT_SHOWN_METHOD,
        { agentId: next.agentId, ...pick },
        { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
      )
      .catch(() => {
        // Only the preload is lost; the chat's first message still loads its model.
      });
  }

  function readShown(): ShownNewChat | null {
    const { context, data, place, ready } = read();
    const snapshot = context?.gateway.snapshot;
    // A chat placed on another computer or in a hosted environment, or a terminal CLI, does not
    // use this Gateway's local models.
    if (
      disposed ||
      !ready ||
      document.visibilityState === "hidden" ||
      isTarget(data) ||
      !place.agentId ||
      place.remotePlacement ||
      place.hostedEnvironment ||
      !canCallGatewayMethod(snapshot, NEW_CHAT_SHOWN_METHOD, "operator.read") ||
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
      disposed = true;
      for (const stop of stops.splice(0)) {
        stop();
      }
    },
  };
}
