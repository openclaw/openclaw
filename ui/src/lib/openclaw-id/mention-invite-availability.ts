import type { ApplicationContext } from "../../app/context.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { isGatewayMethodAdvertised } from "../gateway-methods.ts";

/**
 * Whether the @ picker offers "Invite someone new": OpenClaw ID is on, this operator can
 * administer the claw, and mentions can carry session access. The invite dialog then checks
 * that this browser holds an owner key before it signs anything.
 */
export function canInviteNewFromMentions(context: ApplicationContext): boolean {
  const snapshot = context.gateway.snapshot;
  return (
    context.config.current.openclawIdEnabled === true &&
    readGatewayOperatorAccess(snapshot).canAdmin &&
    isGatewayMethodAdvertised(snapshot, "openclawId.authority") === true &&
    isGatewayMethodAdvertised(snapshot, "session.members.setAccess") === true
  );
}

/** Opens the owner-signed invite dialog; it loads only when an owner starts an invitation. */
export async function openMentionInviteDialog(
  params: Parameters<
    typeof import("../../components/openclaw-id/mention-invite-dialog.tsx").showMentionInviteDialog
  >[0],
) {
  const { showMentionInviteDialog } = await retryControlUiImport(
    () => import("../../components/openclaw-id/mention-invite-dialog.tsx"),
  );
  return showMentionInviteDialog(params);
}
