import type { ApplicationContext } from "../../app/context-types.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { createScrollPosition } from "../../lib/reactive/scroll-state.ts";
import { GATEWAY_COMMAND_DEFAULTS_ID } from "../config/gateway-command-defaults.ts";

/** A fragment changes presentation only: it must not reload inventory or select a different host. */
export function gatewayCommandDefaultsArrival(router: ApplicationContext["router"]) {
  let host!: HTMLElement;
  const defaultsRequested = projectOwner(
    router,
    (source) => {
      const state = source.getState();
      return (
        state.matches[0]?.routeId === "devices" &&
        state.location.hash === `#${GATEWAY_COMMAND_DEFAULTS_ID}`
      );
    },
    Object.is,
  );
  createScrollPosition(
    () =>
      defaultsRequested.read()
        ? {
            reveal: {
              identity: [GATEWAY_COMMAND_DEFAULTS_ID],
              block: "center",
              focus: true,
              target: () => {
                const row = host.ownerDocument.getElementById(GATEWAY_COMMAND_DEFAULTS_ID);
                return row &&
                  host.contains(row) &&
                  row.checkVisibility({ visibilityProperty: true })
                  ? row
                  : null;
              },
            },
          }
        : {},
    { waitForRevealIn: () => host, revealTiming: "animation-frame" },
  );
  return (element: HTMLElement) => {
    host = element;
  };
}
