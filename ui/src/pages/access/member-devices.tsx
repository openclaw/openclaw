import { createMemo, createSignal, For, latest, Show } from "solid-js";
import { registerOpenClawIdDialogsEnglish } from "../../i18n/locales/en-openclaw-id-dialogs.ts";
import { getLocale, registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { roleText } from "./access-text.ts";
import {
  countDevices,
  deviceApprover,
  memberDeviceRemovalKeys,
  memberPresence,
} from "./people-format.ts";
import type { PeopleMotion } from "./people-motion.ts";
import type { MemberDevice, OwnerDevice } from "./types.ts";

registerEnglishCatalog(registerOpenClawIdDialogsEnglish);

type MemberDevicesProps = {
  devices: MemberDevice[];
  label: string;
  toolDeviceKeys?: ReadonlySet<string>;
  ownerDevices: OwnerDevice[];
  motion: PeopleMotion;
  disabled: boolean;
  readOnly?: boolean;
  selectedDevice?: string;
  nowMs: number;
  onRemove: (device: MemberDevice) => void;
};

function DeviceRow(props: MemberDevicesProps & { device: MemberDevice }) {
  const [confirming, setConfirming] = createSignal(false);
  const removed = createMemo(() => memberDeviceRemovalKeys(props.devices, props.device));
  const removalCount = () => removed().size;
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
        <Show when={props.toolDeviceKeys?.has(props.device.peerKey)}>
          <span class="chip">{t("openclawId.runsTools")}</span>
        </Show>
        <p class="ocid-access__hint">
          {props.device.current
            ? roleText("currentDevice")
            : props.device.enrolledAtMs
              ? roleText("enrolled", {
                  date: new Date(props.device.enrolledAtMs).toLocaleString(getLocale()),
                })
              : deviceApprover(props.device, props.devices, props.ownerDevices)}
        </p>
        <Show
          when={
            props.device.enrolledAtMs && (props.device.approval || props.device.approvedByPeerKey)
          }
        >
          <p class="ocid-access__hint">
            {deviceApprover(props.device, props.devices, props.ownerDevices)}
          </p>
        </Show>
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
            <For
              each={props.devices.filter(
                (d) => props.toolDeviceKeys?.has(d.peerKey) && removed().has(d.peerKey),
              )}
            >
              {(device) => <p>{t("openclawId.revokeNode", { device: device.label })}</p>}
            </For>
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
              onClick={() => props.onRemove(props.device)}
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
          !props.devices.some((device) => device.peerKey === props.selectedDevice)
        }
      >
        <p class="ocid-access__device-missing ocid-access__hint" role="status">
          This browser is not on this member’s device list.
        </p>
      </Show>
      <Show when={props.devices.length}>
        <ul class="ocid-access__devices" aria-label={props.label}>
          <For
            each={
              props.selectedDevice
                ? props.devices.toSorted(
                    (a, b) =>
                      Number(b.peerKey === props.selectedDevice) -
                      Number(a.peerKey === props.selectedDevice),
                  )
                : props.devices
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
