import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { newSessionSearch } from "../pages/new-session/location.ts";
import type { ShellNavigationCapability } from "./app-shell-navigation.ts";
import type { ApplicationContext } from "./context.ts";
import type { ControlUiReadinessOutlet } from "./control-ui-readiness.ts";

export interface ShellNewSessionHost extends Pick<HTMLElement, "isConnected"> {
  routeOutlet?: ControlUiReadinessOutlet;
  readonly context: ApplicationContext | undefined;
  readonly onboardingMode: boolean;
  navDrawerElement?: HTMLElement;
  pendingNativeNewSession: boolean;
  readonly shellNavigation: Pick<ShellNavigationCapability, "openNewSession">;
}

export function openShellNewSession(
  host: ShellNewSessionHost,
  source: "native" | "shortcut",
): boolean {
  const context = host.context;
  if (
    host.onboardingMode ||
    (source === "shortcut" &&
      (document.openClawModalLayers?.size ||
        host.navDrawerElement?.getAttribute("aria-modal") === "true"))
  ) {
    return false;
  }
  if (!context) {
    if (source === "native") {
      host.pendingNativeNewSession = true;
      return true;
    }
    return false;
  }
  if (
    !readSessionMethodAccess(context.gateway.snapshot, {
      method: "sessions.create",
      params: {},
      sessionScope: true,
    }).allowed
  ) {
    return false;
  }
  const agent = context.agentSelection.state.selectedId ?? "";
  context.newSessionFocus =
    source === "shortcut" && host.routeOutlet
      ? { composerSearch: newSessionSearch(agent) }
      : undefined;
  host.shellNavigation.openNewSession(agent);
  if (source === "shortcut") {
    host.routeOutlet?.renderedElement?.("openclaw-new-session-page")?.focusComposer();
  }
  return true;
}
