import type { RouteLocation } from "@openclaw/uirouter";
import { definePage } from "@openclaw/uirouter";
import { onSettled } from "solid-js";
import { routePageSpec } from "../../app-route-paths.ts";
import type { SolidRouteProps } from "../../app-route-types.tsx";
import type { ApplicationContext } from "../../app/context.ts";
import { resolveOnboardingMode } from "../../app/onboarding-mode.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { firstRunChatTarget } from "../../lib/sessions/first-run-welcome.ts";
import { readSessionDefaults } from "../../lib/sessions/session-key.ts";

type AskOpenClawRouteData = { onboarding: boolean };

/**
 * `/custodian` stays as a link target for native apps and `openclaw onboard` browser handoffs.
 * Ask OpenClaw is an ordinary chat now, so this only forwards: to model setup while no model
 * works yet, to the first-run welcome chat for `?onboarding=1`, otherwise to chat.
 */
function AskOpenClawRedirect(props: { data: AskOpenClawRouteData | undefined }) {
  const context = useApplication();
  onSettled(() => {
    let done = false;
    const forward = () => {
      const snapshot = context.gateway.snapshot;
      if (done || snapshot.phase !== "connected" || !snapshot.hello) {
        return;
      }
      done = true;
      if (readSessionDefaults(snapshot)?.modelConfigured === false) {
        context.replace("model-providers", { search: "?firstRun=1" });
        return;
      }
      void (props.data?.onboarding ? firstRunChatTarget(context) : Promise.resolve(undefined)).then(
        (welcome) => context.replace("chat", welcome?.options),
      );
    };
    const unsubscribe = context.gateway.subscribe(forward);
    forward();
    return unsubscribe;
  });
  return null;
}

export const page = definePage({
  ...routePageSpec("custodian"),
  loaderDeps: (_context: ApplicationContext, location: RouteLocation) => location.search,
  loader: (_context: ApplicationContext, { location }): AskOpenClawRouteData => ({
    onboarding: resolveOnboardingMode(location.search),
  }),
  component: () =>
    Promise.resolve({
      renderSolid: (props: SolidRouteProps<AskOpenClawRouteData>) => (
        <AskOpenClawRedirect data={props.data} />
      ),
    }),
});
