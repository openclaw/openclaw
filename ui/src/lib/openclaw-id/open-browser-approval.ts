import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context-types.ts";
import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import type { SidebarAttentionItem } from "../../components/sidebar-attention-entries.ts";

export async function openOwnerInboxAction(
  context: ApplicationContext,
  action: Extract<
    SidebarAttentionItem["action"],
    { kind: "openClawIdBrowserApproval" | "openClawIdRecovery" }
  >,
  current: () => boolean,
): Promise<void> {
  if (!current()) {
    return;
  }
  if (action.kind === "openClawIdBrowserApproval") {
    if (action.enrollment) {
      const gateway = context.gateway;
      const client = gateway.snapshot.client;
      const revision = gateway.connectionRevision;
      const { showEnrollmentDialog } = await retryControlUiImport(
        () => import("../../components/openclaw-id/enrollment-dialog.tsx"),
      );
      if (client && current() && revision === gateway.connectionRevision) {
        await showEnrollmentDialog({
          client,
          gateway,
          revision,
          operationId: action.operationId,
        });
        if (current()) {
          context.sidebarAttention.refreshOpenClawId();
        }
      }
    } else {
      await openBrowserRequestApproval(context.gateway.snapshot.client, action.remote, current);
    }
    return;
  }
  const { openSidebarKeyRecovery } = await retryControlUiImport(
    () => import("../../components/openclaw-id/key-attention.ts"),
  );
  if (current()) {
    await openSidebarKeyRecovery(context);
  }
}

async function openBrowserRequestApproval(
  client: GatewayBrowserClient | null | undefined,
  remote: boolean,
  current: () => boolean,
): Promise<void> {
  if (!current()) {
    return;
  }
  if (remote) {
    window.location.assign("/_loader/?stay=1&view=approve");
    return;
  }
  const [{ showOwnerApprovalDialog }, { showOwnerDevicesDialog }] = await Promise.all([
    retryControlUiImport(() => import("../../components/openclaw-id/owner-approval-dialog.tsx")),
    retryControlUiImport(() => import("../../components/openclaw-id/owner-devices-dialog.tsx")),
  ]);
  if (client && current()) {
    await showOwnerApprovalDialog({
      client,
      onDevices: () => void showOwnerDevicesDialog({ client }),
    });
  }
}
