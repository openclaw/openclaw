// Owner alerts (Web Push, chat apps) open Control UI with `?openclawId=<action>`. Once the matching
// owner Inbox row is listed for this connection, its action opens here, as it would from the Inbox;
// a connection that is not an owner never lists the row, so nothing opens.
import type { ApplicationContext } from "../../app/context-types.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { openOwnerInboxAction } from "../../lib/openclaw-id/open-browser-approval.ts";
import { showToast } from "../../lib/toast.ts";
import type { SidebarAttentionItem } from "../sidebar-attention-entries.ts";

const OWNER_ALERT_LINK_PARAM = "openclawId";

type LinkedRow = SidebarAttentionItem & {
  action: { kind: "openClawIdBrowserApproval" | "openClawIdRecovery" };
};

/** Reads and drops the alert link from the address, then opens its row's action once listed. */
export function bindOwnerAlertLink(context: ApplicationContext): () => void {
  const url = new URL(window.location.href);
  const link = url.searchParams.get(OWNER_ALERT_LINK_PARAM);
  if (link === null) {
    return () => {};
  }
  url.searchParams.delete(OWNER_ALERT_LINK_PARAM);
  window.history.replaceState(window.history.state, "", url);
  const kind =
    link === "approve-browser"
      ? "openClawIdBrowserRequest"
      : link === "move-keys"
        ? "openClawIdKeys"
        : undefined;
  if (!kind) {
    return () => {};
  }
  let disposed = false;
  let stop = () => {};
  const sync = () => {
    const row = context.sidebarAttention.entries.find(
      (entry): entry is LinkedRow =>
        entry.type === "attention" &&
        entry.kind === kind &&
        (entry.action.kind === "openClawIdBrowserApproval" ||
          entry.action.kind === "openClawIdRecovery"),
    );
    if (!row || disposed) {
      return;
    }
    stop();
    disposed = true;
    const client = context.gateway.snapshot.client;
    void openOwnerInboxAction(context, row.action, () => client === context.gateway.snapshot.client)
      .catch((error: unknown) => showToast({ message: formatUiError(error), severity: "error" }))
      .finally(() => {
        if (row.action.kind === "openClawIdRecovery") {
          context.sidebarAttention.refreshOpenClawId();
        }
      });
  };
  stop = context.sidebarAttention.subscribe(sync);
  sync();
  return () => {
    disposed = true;
    stop();
  };
}
