import { createSignal, latest, onCleanup, Show } from "solid-js";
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

/** Works from its own read of the request. The inventory only adds the name of its member. */
export function DeviceRequest(props: {
  device: PendingDevice;
  /** Whether the person looking is a member, who only ever sees their own devices. */
  member: boolean;
  inventory?: Membership | null;
  review: (operationId: string) => Promise<void>;
  refresh: () => void;
  /** Takes the keyboard focus when the request is gone once its code check closes. */
  home: () => HTMLElement | undefined;
}) {
  // The button stays focusable while the code check is open, so focus can return to it.
  const [opening, setOpening] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let button: HTMLButtonElement | undefined;
  const { home } = props;
  onCleanup(() => {
    if (button && document.activeElement === button) {
      queueMicrotask(() => {
        if (document.activeElement === document.body) {
          home()?.focus();
        }
      });
    }
  });
  const title = () => {
    if (props.device.role === "owner" || props.member) {
      return roleText("deviceRequestOwn");
    }
    const member = props.inventory?.members.find((row) => row.accountId === props.device.accountId);
    return roleText("deviceRequestMember", {
      name: member?.displayName || member?.email || props.device.accountId || "",
    });
  };
  const review = async () => {
    if (latest(opening)) {
      return;
    }
    const { refresh } = props;
    setFailed(false);
    setOpening(true);
    try {
      await props.review(props.device.operationId);
    } catch {
      setFailed(true);
    }
    setOpening(false);
    if (document.activeElement === document.body) {
      home()?.focus();
    }
    refresh();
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
              ref={(element) => (button = element)}
              type="button"
              class="btn btn--sm primary"
              aria-disabled={opening() ? "true" : undefined}
              onClick={() => void review()}
            >
              {roleText("deviceRequestReview")}
            </button>
          </div>
        </li>
      </ul>
      <Show when={failed()}>
        <p role="alert" class="ocid-access__hint">
          {roleText("deviceRequestFailed")}
        </p>
      </Show>
    </section>
  );
}
