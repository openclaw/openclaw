/** @jsxImportSource @solidjs/web */
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { createSignal, For, Show } from "solid-js";
import { NodeDialog } from "./node-dialog.js";
import type { CreatedNodeInvite } from "./nodes.js";
import type { Link, NodeInvite, NodeRecord } from "./types.js";

function NodeRow(props: {
  node: NodeRecord;
  link: Link;
  locale: string;
  disabled: boolean;
  onRemove: (node: NodeRecord) => void;
}) {
  const [confirming, setConfirming] = createSignal(false);
  // A node carried by an owner device's approval belongs to that device.
  const ownerDevice = () =>
    props.node.ownerDevice
      ? props.link.ownerDevices?.find((device) => device.deviceFp === props.node.ownerDevice)
      : undefined;
  const addedBy = () =>
    props.node.addedBy === "root"
      ? "recovery kit"
      : (props.link.ownerDevices?.find((device) => device.deviceFp === props.node.addedBy)?.label ??
        "removed owner device");
  return (
    <li class="ocid-access__row">
      <div class="ocid-access__node-info">
        <div class="ocid-access__title">
          {ownerDevice() ? `${ownerDevice()!.label} · Your device` : props.node.label}
        </div>
        <p class="ocid-access__hint ocid-access__node-details">
          {props.node.description.display_name} · {props.node.description.platform} · Last seen{" "}
          {new Date(props.node.lastSeen * 1000).toLocaleString(props.locale)}
          {ownerDevice() ? "" : ` · Added by ${addedBy()}`}
        </p>
        <Show when={confirming()}>
          <Show
            when={ownerDevice()}
            fallback={
              <p role="note">
                Removing this node disconnects it and deletes its node pairing. It needs a new
                invitation to return.
              </p>
            }
          >
            {(device) => (
              <p role="note">
                {device().label} stops running tools for this claw. You stay signed in on it, and it
                can still open this claw. To remove the Mac completely, use Signed-in devices in the
                account menu.
              </p>
            )}
          </Show>
        </Show>
      </div>
      <div class="ocid-access__actions">
        <Show
          when={confirming()}
          fallback={
            <button
              type="button"
              class={ownerDevice() ? "btn btn--sm" : "btn btn--sm ocid-access__node-remove"}
              disabled={props.disabled}
              onClick={() => setConfirming(true)}
            >
              {ownerDevice() ? "Stop using for tools" : "Remove node"}
            </button>
          }
        >
          <button type="button" class="btn btn--sm" onClick={() => setConfirming(false)}>
            Cancel
          </button>
          <button
            type="button"
            class="btn btn--sm danger"
            disabled={props.disabled}
            onClick={() => props.onRemove(props.node)}
          >
            {ownerDevice()
              ? `Stop using ${ownerDevice()!.label} for tools`
              : `Remove ${props.node.label}`}
          </button>
        </Show>
      </div>
    </li>
  );
}

export function NodeSection(props: {
  host: ControlUiHost;
  link: Link;
  disabled: boolean;
  onlyInvite?: NodeInvite;
  canCreate: boolean;
  error?: string;
  onCreate: (label: string) => Promise<CreatedNodeInvite | undefined>;
  onDecide: (invite: NodeInvite, approve: boolean) => Promise<boolean | undefined>;
  onRemove: (node: NodeRecord) => void;
}) {
  const [selected, setSelected] = createSignal<string>();
  const selectedInvite = () =>
    props.link.nodeInvites?.find((invite) => invite.inviteId === selected());
  return (
    <section class="ocid-access__section" aria-labelledby="ocid-nodes">
      <div class="ocid-access__header">
        <h2 id="ocid-nodes">{props.onlyInvite ? "Node join request" : "Nodes"}</h2>
        <Show when={!props.onlyInvite}>
          <button
            type="button"
            class="btn btn--sm"
            disabled={props.disabled}
            onClick={() => setSelected("new")}
          >
            Add node
          </button>
        </Show>
      </div>
      <Show when={!props.onlyInvite}>
        <p class="ocid-access__hint">
          Computers connected through OpenClaw ID. Removing only their pairing in Devices makes the
          next pairing manual; it does not remove OpenClaw ID access.
        </p>
      </Show>
      <ul class="ocid-access__list">
        <Show when={!props.onlyInvite}>
          <For
            each={props.link.nodes ?? []}
            keyed={(node) => node.peerKey}
            fallback={<li class="ocid-access__row ocid-access__empty">No nodes added yet.</li>}
          >
            {(node) => (
              <NodeRow
                node={node()}
                link={props.link}
                locale={props.host.locale}
                disabled={props.disabled}
                onRemove={props.onRemove}
              />
            )}
          </For>
        </Show>
        <For
          each={
            props.onlyInvite
              ? [props.onlyInvite]
              : (props.link.nodeInvites ?? []).filter(
                  (invite) => invite.status === "pending" || invite.status === "open",
                )
          }
          keyed={(invite) => invite.inviteId}
        >
          {(invite) => (
            <li class="ocid-access__row">
              <div>
                <strong>{invite().label}</strong>
                <p class="ocid-access__hint">
                  {invite().status === "pending"
                    ? "Waiting for your approval"
                    : "Invitation waiting for a node"}
                </p>
              </div>
              <button
                type="button"
                class="btn btn--sm"
                disabled={props.disabled}
                onClick={() => setSelected(invite().inviteId)}
              >
                Review node
              </button>
            </li>
          )}
        </For>
      </ul>
      <Show when={selected()}>
        <NodeDialog
          error={props.error}
          host={props.host}
          invite={selectedInvite()}
          disabled={props.disabled}
          canCreate={props.canCreate}
          onCreate={props.onCreate}
          onCreated={(made) => setSelected(made.inviteId)}
          onDecide={props.onDecide}
          onClose={() => setSelected(undefined)}
        />
      </Show>
    </section>
  );
}
