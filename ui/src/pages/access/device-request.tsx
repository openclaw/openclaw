import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import type { Membership } from "../../lib/openclaw-id/membership.ts";
import { formatDateTimeMs } from "../../lib/reactive/format.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import type { AccessHost } from "./access-host.ts";
import { roleText } from "./access-text.ts";

const MEMBER_CHECK_MS = 5_000;

type PendingRequest = { role: "owner" | "member"; accountId?: string; expiresAtMs: number };

/** A device waiting for this person's approval. The Gateway returns only requests they may decide. */
export function DeviceRequest(props: {
  host: AccessHost;
  inventory: Membership;
  disabled: boolean;
}) {
  const [request, setRequest] = createSignal<PendingRequest | null>(null);
  let latest = 0;
  onCleanup(() => {
    latest = -1;
  });
  const read = async () => {
    const current = ++latest;
    const pending = await props.host
      .bindRequest()<{ pending: PendingRequest | null }>("openclawId.enrollment.pending", {})
      .then(
        (result) => result.pending,
        () => null,
      );
    if (current === latest) {
      setRequest(pending && pending.expiresAtMs > Date.now() ? pending : null);
    }
  };
  // Every change to people reloads the inventory, for owners only.
  createEffect(
    () => props.inventory,
    () => void read(),
  );
  useVisiblePoll(MEMBER_CHECK_MS, () => void read(), {
    enabled: () => props.inventory.role === "member",
  });
  createTimeout(
    () => setRequest(null),
    () => {
      const pending = request();
      return pending ? Math.max(0, pending.expiresAtMs - Date.now()) : undefined;
    },
  );
  const title = (pending: PendingRequest) => {
    if (pending.role === "owner" || props.inventory.role === "member") {
      return roleText("deviceRequestOwn");
    }
    const member = props.inventory.members.find((row) => row.accountId === pending.accountId);
    return roleText("deviceRequestMember", {
      name: member?.displayName || member?.email || pending.accountId || "",
    });
  };
  return (
    <Show when={request()}>
      {(pending) => (
        <section class="ocid-access__section">
          <h3>{roleText("deviceRequests")}</h3>
          <ul class="ocid-access__list">
            <li class="ocid-access__row">
              <div class="ocid-access__person">
                <strong>{title(pending())}</strong>
                <p class="ocid-access__hint">
                  {roleText("deviceRequestCompare", {
                    time: formatDateTimeMs(pending().expiresAtMs, {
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
                  onClick={() => void props.host.reviewDevice().then(read, read)}
                >
                  {roleText("deviceRequestReview")}
                </button>
              </div>
            </li>
          </ul>
        </section>
      )}
    </Show>
  );
}
