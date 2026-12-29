import { isGatewayConnectionAttemptPending } from "../lib/gateway-status.ts";
import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import type { NewSessionTarget } from "../pages/new-session/location.ts";
import type { ShellNavigationCapability } from "./app-shell-navigation.ts";
import type { ApplicationContext } from "./context.ts";
import type { ControlUiReadinessOutlet } from "./control-ui-readiness.ts";
import { releaseNativeTimeoutForBrowserSignIn } from "./native-admission.ts";
import { createUpdateProgressWatcher, type UpdateProgress } from "./update-confirmation.ts";

export function createShellViewCallbacks(host: {
  readonly context: ApplicationContext | undefined;
  readonly routeOutlet?: ControlUiReadinessOutlet;
  readonly shellNavigation: ShellNavigationCapability;
  toggleNavigationSurface(): void;
}) {
  return {
    retryGateway: () => {
      const gateway = host.context?.gateway;
      if (gateway && !isGatewayConnectionAttemptPending(gateway.snapshot)) {
        releaseNativeTimeoutForBrowserSignIn(gateway);
        gateway.connect();
      }
    },
    toggleSidebar: () => host.toggleNavigationSurface(),
    updateSidebarEntries: (entries: string[]) =>
      host.context?.navigation.update({ sidebarEntries: entries }),
    requestOpenNewSession: (agentId: string, target?: NewSessionTarget) => {
      const context = host.context;
      if (
        context &&
        readSessionMethodAccess(context.gateway.snapshot, {
          method: "sessions.create",
          params: {},
          sessionScope: true,
        }).allowed
      ) {
        host.shellNavigation.openNewSession(agentId, target);
      }
    },
    watchUpdateProgress: (listener: (progress: UpdateProgress) => void) => {
      const context = host.context;
      return context ? createUpdateProgressWatcher(context)(listener) : () => undefined;
    },
  };
}

export type ShellViewCallbacks = ReturnType<typeof createShellViewCallbacks>;
