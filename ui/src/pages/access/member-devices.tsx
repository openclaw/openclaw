import { createMemo, createSignal, For, latest, Show } from "solid-js";
import { roleText } from "./access-text.ts";
import {
  countDevices,
  deviceApprover,
  memberDeviceRemovalCount,
  memberName,
  memberPresence,
} from "./people-format.ts";
import type { PeopleMotion } from "./people-motion.ts";
import type { Member, MemberDevice, OwnerDevice } from "./types.ts";

type MemberDevicesProps = {
  member: Member;
  ownerDevices: OwnerDevice[];
  motion: PeopleMotion;
  disabled: boolean;
  readOnly?: boolean;
  selectedDevice?: string;
  nowMs: number;
  onRemove: (member: Member, device: MemberDevice) => void;
};

function DeviceRow(props: MemberDevicesProps & { device: MemberDevice }) {
  const [confirming, setConfirming] = createSignal(false);
  const removalCount = createMemo(() =>
    memberDeviceRemovalCount(props.member.devices ?? [], props.device),
  );
  const removable = () =>
    !props.readOnly && !props.device.current && props.device.removable !== false;
  return (
    <li
      class={[
        "ocid-access__device",
        { "ocid-access__device--highlighted": props.device.peerKey === props.selectedDevice },
      ]}
    >
      <div class="ocid-access__device-info">
        <div class="ocid-access__title">{props.device.label}</div>
        <p class="ocid-access__hint">
          {props.device.current
            ? roleText("currentDevice")
            : props.device.enrolledAtMs
              ? roleText("enrolled", { date: new Date(props.device.enrolledAtMs).toLocaleString() })
              : deviceApprover(props.device, props.member.devices ?? [], props.ownerDevices)}
        </p>
        <Show
          when={!props.device.enrolledAtMs || props.device.lastSeenAt || props.device.connections}
        >
          <p class="ocid-access__hint">{memberPresence([props.device], props.nowMs)}</p>
        </Show>
      </div>
      <Show when={removable() && !latest(confirming)}>
        <button
          type="button"
          class="btn btn--sm"
          disabled={props.disabled}
          onClick={() => props.motion.update(() => setConfirming(true))}
        >
          Remove device
        </button>
      </Show>
      <Show when={latest(confirming) && removable()}>
        <div class="ocid-access__confirmation">
          <div role="note">
            <p>
              {removalCount() === 1
                ? "1 device will be removed."
                : `${countDevices(removalCount())} will be removed: this device and ${countDevices(removalCount() - 1)} it approved, directly or indirectly.`}
            </p>
            <p class="ocid-access__hint">
              Removed devices disconnect now, and their running tasks stop. Completed work and
              conversations stay here.
            </p>
          </div>
          <div class="ocid-access__actions">
            <button
              type="button"
              class="btn btn--sm"
              disabled={props.disabled}
              onClick={() => props.motion.update(() => setConfirming(false))}
            >
              Cancel
            </button>
            <button
              type="button"
              class="btn btn--sm danger"
              disabled={props.disabled}
              onClick={() => props.onRemove(props.member, props.device)}
            >
              Remove {props.device.label}
            </button>
          </div>
        </div>
      </Show>
    </li>
  );
}

export function MemberDevices(props: MemberDevicesProps) {
  return (
    <>
      <Show
        when={
          props.selectedDevice &&
          !props.member.devices?.some((device) => device.peerKey === props.selectedDevice)
        }
      >
        <p class="ocid-access__device-missing ocid-access__hint" role="status">
          This browser is not on this member’s device list.
        </p>
      </Show>
      <Show when={props.member.devices?.length}>
        <ul class="ocid-access__devices" aria-label={`${memberName(props.member)}'s devices`}>
          <For
            each={
              props.selectedDevice
                ? props.member.devices?.toSorted(
                    (a, b) =>
                      Number(b.peerKey === props.selectedDevice) -
                      Number(a.peerKey === props.selectedDevice),
                  )
                : props.member.devices
            }
            keyed={(device) => device.peerKey}
          >
            {(device) => <DeviceRow {...props} device={device()} />}
          </For>
        </ul>
      </Show>
    </>
  );
}
