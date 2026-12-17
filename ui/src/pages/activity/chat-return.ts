import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { cancelLayout, scheduleLayout } from "../../lib/layout-frame.ts";
import { listen } from "../../lib/reactive/listener.ts";

type ReturnPosition = {
  row: string;
  entry: string;
  top: number;
  scope: number;
  cancel: () => void;
};
const pending = new WeakMap<ApplicationContext, ReturnPosition>();

function reader(element: Element) {
  const feed = element.closest(".activity-feed__main");
  return feed && getComputedStyle(feed).overflowY === "auto"
    ? feed
    : element.closest("main.content");
}

export function openActivityChat(
  context: ApplicationContext,
  row: string,
  origin: Element,
  options: Parameters<ApplicationContext["navigate"]>[1],
) {
  const navigation = globalThis.navigation;
  const activity = navigation?.currentEntry;
  const top = reader(origin)?.scrollTop;
  const scope = gatewayPresentationScope(context.gateway).key;
  context.navigate("chat", options);
  const chat = navigation?.currentEntry;
  if (!activity || !chat || chat.index !== activity.index + 1 || top === undefined) {
    return;
  }
  const stop = listen(navigation, "currententrychange", () => {
    const current = navigation.currentEntry;
    if (current?.key === chat.key) {
      return;
    }
    stop();
    if (current?.key !== activity.key) {
      return;
    }
    const cancel = () => {
      pending.delete(context);
      stopNavigation();
      stopWheel();
      stopPointer();
      stopKey();
    };
    const stopNavigation = listen(navigation, "currententrychange", cancel);
    const stopWheel = listen(window, "wheel", cancel, { capture: true, passive: true });
    const stopPointer = listen(window, "pointerdown", cancel, { capture: true, passive: true });
    const stopKey = listen(window, "keydown", cancel, { capture: true });
    pending.set(context, { row, entry: activity.key, top, scope, cancel });
  });
}

export function presentActivityLink(context: ApplicationContext, row: string, link: HTMLElement) {
  const position = pending.get(context);
  if (!position || position.row !== row || !(link instanceof HTMLAnchorElement)) {
    return undefined;
  }
  scheduleLayout(link, () => {
    const pane = reader(link);
    if (!pane || !link.isConnected || pending.get(context) !== position) {
      return undefined;
    }
    position.cancel();
    if (
      globalThis.navigation?.currentEntry?.key !== position.entry ||
      gatewayPresentationScope(context.gateway).key !== position.scope ||
      document.activeElement !== document.body
    ) {
      return undefined;
    }
    return () => {
      pane.scrollTop = position.top;
      link.focus({ preventScroll: true });
    };
  });
  return () => cancelLayout(link);
}
