import type { ApplicationContext } from "../../app/context.ts";
import { readGatewayOperatorAccess } from "../../app/operator-access.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { isGatewayMethodAdvertised } from "../gateway-methods.ts";

export function canInviteNewFromMentions(context: ApplicationContext): boolean {
  const snapshot = context.gateway.snapshot;
  return (
    context.config.current.openclawIdEnabled === true &&
    readGatewayOperatorAccess(snapshot).canAdmin &&
    isGatewayMethodAdvertised(snapshot, "openclawId.authority") === true &&
    isGatewayMethodAdvertised(snapshot, "session.members.setAccess") === true
  );
}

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
