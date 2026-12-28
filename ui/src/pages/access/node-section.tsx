import { createMemo, createSignal, For, Show } from "solid-js";
import { getLocale } from "../../lib/reactive/i18n.ts";
import { roleText } from "./access-text.ts";
import { NodeDialog } from "./node-dialog.tsx";
import type { CreatedNodeInvite } from "./nodes.ts";
import type { Link, NodeInvite, NodeRecord } from "./types.ts";

function NodeRow(props: {
  node: NodeRecord;
  reviewKey?: string;
  link: Link;
  disabled: boolean;
  onRemove: (node: NodeRecord) => void;
}) {
  const [confirming, setConfirming] = createSignal("");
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
          <Show when={props.node.parentPeerKey}>{roleText("linkedNode")} · </Show>
          <Show when={props.node.label !== props.node.description.display_name}>
            {props.node.description.display_name} ·{" "}
          </Show>
          {props.node.description.platform}
          <Show when={props.node.lastSeen}>
            {(lastSeen) => (
              <> · Last seen {new Date(lastSeen() * 1000).toLocaleString(getLocale())}</>
            )}
          </Show>
          {ownerDevice() || !props.node.addedBy ? "" : ` · Added by ${addedBy()}`}
        </p>
        <Show when={confirming() === (props.reviewKey ?? "remove")}>
          <Show
            when={ownerDevice()}
            fallback={
              <p role="note">
                <Show
                  when={props.node.parentPeerKey}
                  fallback={
                    <>
                      Removing this node disconnects it and deletes its node pairing. It needs a new
                      invitation to return.
                    </>
                  }
                >
                  {roleText("linkedNodeRemoval")}
                </Show>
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
          when={confirming() === (props.reviewKey ?? "remove")}
          fallback={
            <button
              type="button"
              class={ownerDevice() ? "btn btn--sm" : "btn btn--sm ocid-access__node-remove"}
              disabled={props.disabled}
              onClick={() => setConfirming(props.reviewKey ?? "remove")}
            >
              {ownerDevice() ? "Stop using for tools" : "Remove node"}
            </button>
          }
        >
          <button type="button" class="btn btn--sm" onClick={() => setConfirming("")}>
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

export function NodeJoinDialog(props: {
  link: Link;
  selected: string | undefined;
  onSelect: (inviteId: string | undefined) => void;
  disabled: boolean;
  canCreate: boolean;
  error?: string;
  onCreate: (label: string) => Promise<CreatedNodeInvite | undefined>;
  onDecide: (invite: NodeInvite, approve: boolean) => Promise<boolean | undefined>;
}) {
  const [createdId, setCreatedId] = createSignal<string>();
  const selectedInvite = () =>
    props.link.nodeInvites?.find((invite) => invite.inviteId === props.selected);
  const created = createMemo<{ inviteId: string; listed: boolean } | undefined>((previous) => {
    const inviteId = createdId();
    if (!inviteId) {
      return undefined;
    }
    const listed = Boolean(props.link.nodeInvites?.some((invite) => invite.inviteId === inviteId));
    return { inviteId, listed: listed || (previous?.inviteId === inviteId && previous.listed) };
  });
  const open = () => {
    const made = created();
    return (
      props.selected === "new" ||
      selectedInvite() !== undefined ||
      (made !== undefined && made.inviteId === props.selected && !made.listed)
    );
  };
  return (
    <Show when={open()}>
      <NodeDialog
        error={props.error}
        invite={selectedInvite()}
        disabled={props.disabled}
        canCreate={props.canCreate}
        onCreate={props.onCreate}
        onCreated={(made) => {
          setCreatedId(made.inviteId);
          props.onSelect(made.inviteId);
        }}
        onDecide={props.onDecide}
        onClose={() => props.onSelect(undefined)}
      />
    </Show>
  );
}

export function NodeSection(props: {
  link: Link;
  disabled: boolean;
  onlyInvite?: NodeInvite;
  canCreate: boolean;
  error?: string;
  onCreate: (label: string) => Promise<CreatedNodeInvite | undefined>;
  onDecide: (invite: NodeInvite, approve: boolean) => Promise<boolean | undefined>;
  reviewKey?: string;
  onRevoke?: (invite: NodeInvite) => void;
  requestRow: (request: string, row: HTMLElement) => void;
  onRemove: (node: NodeRecord) => void;
}) {
  const [selected, setSelected] = createSignal<string>();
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
                reviewKey={props.reviewKey}
                link={props.link}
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
            <li
              class="ocid-access__row"
              ref={(row) => props.requestRow(`node:${invite().inviteId}`, row)}
            >
              <div class="ocid-access__node-invite-info">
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
              <Show when={props.onRevoke && invite().status === "open"}>
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={props.disabled}
                  onClick={() => props.onRevoke?.(invite())}
                >
                  {roleText("revokeInvite")}
                </button>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <NodeJoinDialog
        link={props.link}
        selected={selected()}
        onSelect={setSelected}
        error={props.error}
        disabled={props.disabled}
        canCreate={props.canCreate}
        onCreate={props.onCreate}
        onDecide={props.onDecide}
      />
    </section>
  );
}
