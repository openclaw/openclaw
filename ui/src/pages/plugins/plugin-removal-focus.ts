import type { RouteLocation } from "@openclaw/uirouter";
import type { ApplicationContext, ApplicationGatewaySnapshot } from "../../app/context.ts";
import type { PluginInstallActionHandle } from "./install-action.tsx";
import type { PluginRowMessage } from "./plugin-row-message.tsx";

type RemovalFeedback = { trigger: Element | null; notice: PluginRowMessage | null };
const removalFeedback = new WeakMap<
  RouteLocation,
  RemovalFeedback & { hello: ApplicationGatewaySnapshot["hello"]; pathname: string }
>();

/** The router admits a replacement synchronously, before its new page renders.
 * Key feedback to that exact navigation, not a later visit to the same URL. */
export function replaceWithRemovedPlugin(
  context: ApplicationContext,
  pathname: string,
  feedback: RemovalFeedback,
) {
  const hello = context.gateway.snapshot.hello;
  context.replace("plugins", { pathname });
  removalFeedback.set(context.router.getState().location, { ...feedback, hello, pathname });
}

export function takeRemovalFeedback(context: ApplicationContext, pathname: string) {
  const location = context.router.getState().location;
  const feedback = removalFeedback.get(location);
  if (feedback?.pathname !== pathname) {
    return undefined;
  }
  removalFeedback.delete(location);
  return feedback.hello === context.gateway.snapshot.hello ? feedback : undefined;
}

function focusHeading(trigger: Element | null, heading: HTMLHeadingElement | undefined) {
  if (heading && trigger && !trigger.isConnected && document.activeElement === document.body) {
    heading.tabIndex = -1;
    heading.focus();
  }
}

export function createPluginPageTargets() {
  let removedTrigger: Element | null = null;
  const headings = new Set<HTMLHeadingElement>();
  const installActions = new Set<PluginInstallActionHandle>();
  return {
    registerRemovalHeading(this: void, heading: HTMLHeadingElement) {
      headings.add(heading);
      focusHeading(removedTrigger, heading);
      removedTrigger = null;
      return () => headings.delete(heading);
    },
    focusNextRemovalHeading(trigger: Element | null) {
      removedTrigger = trigger;
    },
    registerInstallAction(this: void, action: PluginInstallActionHandle) {
      installActions.add(action);
      return () => installActions.delete(action);
    },
    openInstallAction: () => [...installActions].find((action) => action.open),
    /**
     * Confirmed removal retires the focused Uninstall control. Move focus that fell to the
     * document body onto the remaining view's heading; leave focus the user moved elsewhere.
     */
    focusAfterRemoval: (trigger: Element | null) => {
      const heading = [...headings].findLast((candidate) => candidate.isConnected);
      focusHeading(trigger, heading);
    },
  };
}
