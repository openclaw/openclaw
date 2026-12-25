import { createMemo, Errored, lazy, Loading, onSettled, Show } from "solid-js";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { bindOwnerApprovalNotifications } from "../../lib/openclaw-id/owner-approval-notifications.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { bindJoinRequestPrompt } from "./join-request-prompt.tsx";
import { bindOwnerAlertLink } from "./owner-alert-link.ts";

const RemoteSetupBanner = lazy(() => import("./remote-setup-banner.tsx"), {
  export: "RemoteSetupBanner",
});

export function OpenClawIdNotifications() {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const connection = createMemo(
    () => {
      const { snapshot, connectionRevision } = gateway.read();
      return snapshot.phase === "connected" &&
        snapshot.client &&
        readGatewayOperatorAccess(snapshot).canAdmin
        ? { client: snapshot.client, revision: connectionRevision }
        : null;
    },
    { equals: (a, b) => a?.client === b?.client && a?.revision === b?.revision },
  );
  onSettled(() => {
    const end = startOpenClawIdFeatureLifetime();
    const unbind = bindOwnerApprovalNotifications(context.gateway);
    const unbindJoinRequests = bindJoinRequestPrompt(context);
    const unbindAlertLink = bindOwnerAlertLink(context);
    return () => {
      unbindAlertLink();
      unbindJoinRequests();
      unbind();
      end();
    };
  });
  return (
    <Show when={connection()} keyed>
      {(owner) => (
        <Errored fallback={null}>
          <Loading>
            <RemoteSetupBanner owner={owner} />
          </Loading>
        </Errored>
      )}
    </Show>
  );
}
