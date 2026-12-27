import type { Membership } from "../../lib/openclaw-id/membership.ts";
import { formatDateTimeMs } from "../../lib/reactive/format.ts";
import type { AccessRequest } from "./access-host.ts";
import { roleText } from "./access-text.ts";

export type PendingDevice = {
  operationId: string;
  role: "owner" | "member";
  accountId?: string;
  expiresAtMs: number;
};

/** The Gateway returns only a request that this person may decide, and none once it has expired. */
export async function readPendingDevice(request: AccessRequest): Promise<PendingDevice | null> {
  const { pending } = await request<{ pending: PendingDevice | null }>(
    "openclawId.enrollment.pending",
    {},
  );
  return pending;
}

export function DeviceRequest(props: {
  device: PendingDevice;
  inventory: Membership;
  disabled: boolean;
  /** The code check is opening or open. The button stays focusable, so focus can return to it. */
  opening: boolean;
  onReview: () => void;
}) {
  const title = () => {
    if (props.device.role === "owner" || props.inventory.role === "member") {
      return roleText("deviceRequestOwn");
    }
    const member = props.inventory.members.find((row) => row.accountId === props.device.accountId);
    return roleText("deviceRequestMember", {
      name: member?.displayName || member?.email || props.device.accountId || "",
    });
  };
  return (
    <section class="ocid-access__section" aria-label={roleText("deviceRequests")}>
      <h3>{roleText("deviceRequests")}</h3>
      <ul class="ocid-access__list">
        <li class="ocid-access__row">
          <div class="ocid-access__person">
            <strong>{title()}</strong>
            <p class="ocid-access__hint">
              {roleText("deviceRequestCompare", {
                time: formatDateTimeMs(props.device.expiresAtMs, {
                  hour: "numeric",
                  minute: "2-digit",
                }),
              })}
            </p>
          </div>
          <div class="ocid-access__actions">
            <button
              type="button"
              class="btn btn--sm primary"
              disabled={props.disabled}
              aria-disabled={props.opening ? "true" : undefined}
              onClick={() => props.onReview()}
            >
              {roleText("deviceRequestReview")}
            </button>
          </div>
        </li>
      </ul>
    </section>
  );
}
