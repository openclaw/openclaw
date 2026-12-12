import { onSettled } from "solid-js";
import { startOpenClawIdFeatureLifetime } from "../../lib/openclaw-id/feature-lifetime.ts";
import { bindOwnerApprovalNotifications } from "../../lib/openclaw-id/owner-approval-notifications.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { bindJoinRequestPrompt } from "./join-request-prompt.tsx";
import { bindOwnerAlertLink } from "./owner-alert-link.ts";

/**
 * Owns the enabled feature's mounted lifetime: approval notifications, join request prompts,
 * owner alert links and open dialogs end with it.
 */
export function OpenClawIdNotifications() {
  const context = useApplication();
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
  return null;
}
