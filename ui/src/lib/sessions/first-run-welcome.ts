import type { GatewayHelloOk } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { sessionNavigationTarget } from "./route-navigation.ts";

type Welcome = { sessionKey: string; agentId: string } | { sessionKey: null };
const pending = new WeakMap<GatewayHelloOk, Promise<Welcome | null>>();

export async function firstRunChatTarget(context: ApplicationContext) {
  const { client, hello, phase } = context.gateway.snapshot;
  if (!client || !hello || phase !== "connected") {
    return undefined;
  }
  let request = pending.get(hello);
  if (!request) {
    request = client
      .request<Welcome>("openclaw.setup.welcome", {})
      .catch(() => null)
      .finally(() => pending.delete(hello));
    pending.set(hello, request);
  }
  const welcome = await request;
  if (welcome?.sessionKey) {
    const { options } = sessionNavigationTarget({
      face: "chat",
      sessionKey: welcome.sessionKey,
      fallbackAgentId: welcome.agentId,
      basePath: context.basePath,
      exactKey: true,
      focusComposer: true,
    });
    return { ...welcome, options };
  }
  return undefined;
}
