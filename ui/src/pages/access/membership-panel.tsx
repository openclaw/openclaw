import { createMemo, createSignal, For, onSettled, Show, latest } from "solid-js";
import { DEFAULT_NODE_INVITE_LIFETIME_SECONDS } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { openMemberKit } from "../../lib/openclaw-id/member-kit.ts";
import {
  changeMembership,
  type Membership,
  type MembershipDevice,
  type MembershipInvite,
  type MembershipMutation,
} from "../../lib/openclaw-id/membership.ts";
import { isNativeMembershipDashboard } from "../../lib/openclaw-id/signed-membership.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import type { AccessHost, AccessRequest } from "./access-host.ts";
import type { AccessParams } from "./access-location.ts";
import { roleText } from "./access-text.ts";
import { DeviceRequest, type PendingDevice } from "./device-request.tsx";
import { InviteForm } from "./invite-form.tsx";
import { createMembershipInvite } from "./invites.ts";
import { MemberDevices } from "./member-devices.tsx";
import { buildNodeJoinCommands } from "./node-commands.ts";
import { NodeSection } from "./node-section.tsx";
import { peopleError, type PeopleError } from "./people-error.ts";
import { formatDay, memberDeviceRemovalKeys, roleName } from "./people-format.ts";
import type { PeopleMotion } from "./people-motion.ts";
import { OperationError } from "./people-operation-error.tsx";
import { administratorWarning, grantableRoles } from "./people-roles.ts";
import { MemberRow } from "./people-sections.tsx";
import { RecoveryUses } from "./recovery-uses.tsx";
import { RolePicker } from "./role-picker.tsx";
import type { SandboxSetup } from "./sandbox-role-notice.tsx";
import type { Link, Member, MemberDevice, NodeInvite, Role } from "./types.ts";

function memberTarget(pending: NonNullable<MembershipInvite["pending"]>) {
  const target = pending.request.target;
  return target.role === "member" ? target : undefined;
}

function devicesOf(rows: MembershipDevice[], currentPeerKey?: string): MemberDevice[] {
  const devices: MemberDevice[] = rows.map((device) => ({
    ...device,
    current: device.peerKey === currentPeerKey,
    deviceFp: null,
    approvedBy: null,
    lastSeen: null,
    lastSeenAt: device.lastSeenAt ?? null,
    connections: device.connections ?? 0,
    runs: device.runs ?? [],
  }));
  if (currentPeerKey) {
    for (const device of devices) {
      if (memberDeviceRemovalKeys(devices, device).has(currentPeerKey)) {
        device.removable = false;
      }
    }
  }
  return devices;
}

function membersOf(inventory: Membership): Member[] {
  const self = inventory.role === "member";
  return inventory.members
    .filter((row) => !self || row.accountId === inventory.accountId)
    .map((row) => {
      const devices = devicesOf(row.devices, self ? inventory.currentPeerKey : undefined);
      return {
        accountId: row.accountId,
        role: row.role,
        roleDefined: self
          ? undefined
          : inventory.roles?.some((role) => role.name === row.role && role.defined),
        email: row.email,
        displayName: row.displayName,
        recoveryKit: row.hasKit,
        approvedAt: row.approvedAt,
        devices,
        peerKeys: devices.map((device) => device.peerKey),
      };
    });
}

function nodesOf(inventory: Membership): Link {
  const nodeInvites: NodeInvite[] = [];
  for (const invite of inventory.invites) {
    if (invite.kind !== "node") {
      continue;
    }
    const pending = invite.pending;
    if (pending && pending.request.target.role !== "node") {
      continue;
    }
    const expiresAt = invite.expiresAtMs / 1000;
    nodeInvites.push({
      inviteId: invite.inviteId,
      label: invite.label,
      status: pending ? "pending" : "open",
      expiresAt,
      parentPeerKey: invite.parentPeerKey,
      pending:
        pending && pending.request.target.role === "node"
          ? {
              description: pending.request.target.description,
              verificationCode: pending.code,
              peerKey: pending.request.peerKey,
              requestedAt: (pending.requestedAtMs ?? 0) / 1000,
              decideBy: expiresAt,
            }
          : undefined,
    });
  }
  return {
    linked: true,
    nodes: inventory.nodes.map((node) => ({
      ...node,
      label: node.description.display_name || node.nodeId,
    })),
    nodeInvites,
  };
}

function ChangeRole(props: {
  member: Member;
  roles: Role[];
  disabled: boolean;
  onSave: (accountId: string, role: string) => void;
}) {
  const [selected, setSelected] = createSignal<string>();
  const next = () =>
    grantableRoles(props.roles).find(
      (role) => role.name === selected() && role.name !== props.member.role,
    );
  return (
    <div class="ocid-access__confirmation">
      <RolePicker
        role={selected() ?? props.member.role}
        roles={props.roles}
        disabled={props.disabled}
        onSelect={setSelected}
      />
      <Show when={next()}>
        {(role) => (
          <>
            <Show when={role().admin}>
              <p role="note">{administratorWarning(role().name)}</p>
            </Show>
            <button
              type="button"
              class="btn btn--sm"
              disabled={props.disabled}
              onClick={() => props.onSave(props.member.accountId, role().name)}
            >
              {roleText("changeRole")}
            </button>
          </>
        )}
      </Show>
    </div>
  );
}

function KitMisuse(props: { advice: string }) {
  return (
    <div class="ocid-access__hint">
      {roleText("kitMisuse")}
      <details class="ocid-access__details">
        <summary>{roleText("kitMisuseWhat")}</summary>
        <p>{props.advice}</p>
      </details>
    </div>
  );
}

export function MembershipPanel(props: {
  inventory: Membership;
  pendingDevice?: PendingDevice | null;
  host: AccessHost;
  params?: AccessParams;
  motion: PeopleMotion;
  sandboxSetup: SandboxSetup;
  refresh: () => Promise<void> | undefined;
}) {
  const [busy, setBusy] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  createTimeout(
    () => {
      setNow(Date.now());
      void props.refresh();
    },
    () => {
      const next = props.inventory.invites
        .map((invite) => invite.expiresAtMs)
        .filter((expires) => expires > now())
        .toSorted((a, b) => a - b)[0];
      return next === undefined ? undefined : Math.max(0, next - Date.now());
    },
  );
  const [error, setError] = createSignal<PeopleError>();
  const [notice, setNotice] = createSignal("");
  const [clearing, setClearing] = createSignal("");
  const [reviewing, setReviewing] = createSignal(false);
  let active = false;
  let disposed = false;
  let stopKit: (() => void) | undefined;
  onSettled(() => () => {
    disposed = true;
    stopKit?.();
  });
  const nativeDashboard = isNativeMembershipDashboard();
  const owner = () => props.inventory.role === "owner";
  const members = createMemo(() => membersOf(props.inventory));
  const ownerDevices = createMemo(() =>
    devicesOf(props.inventory.ownerDevices ?? [], props.inventory.currentPeerKey),
  );
  const toolDeviceKeys = createMemo(
    () => new Set(props.inventory.nodes.flatMap((n) => (n.parentPeerKey ? [n.parentPeerKey] : []))),
  );
  const nodes = createMemo(() =>
    nodesOf({
      ...props.inventory,
      invites: props.inventory.invites.filter((invite) => invite.expiresAtMs > now()),
    }),
  );
  const request = () => (props.params?.member ? undefined : props.params?.request);
  const invites = () =>
    props.inventory.invites.filter(
      (invite) =>
        invite.kind === "member" &&
        invite.expiresAtMs > now() &&
        (!request() || (invite.pending && request() === `member:${invite.inviteId}`)),
    );
  const onlyNode = () =>
    nodes().nodeInvites?.find(
      (invite) => invite.pending && request() === `node:${invite.inviteId}`,
    );
  const roles = () => props.inventory.roles ?? [];
  const version = () => `${props.inventory.revision}:${props.inventory.digest}`;
  const disabled = () =>
    busy() || !props.host.connection.connected || (owner() && !props.host.connection.canAdmin);
  const sessionTitle = (key: string) => {
    const row = props.host.sessions.rows.find(
      (item) => item.key === props.host.sessions.normalizeKey(key),
    );
    return row?.derivedTitle || row?.displayName || row?.label;
  };
  const run = async <T,>(
    action: (gateway: AccessRequest, inventory: Membership) => Promise<T>,
    approval = false,
  ): Promise<T | undefined> => {
    if (active || disposed || disabled() || props.host.signal.aborted) {
      return undefined;
    }
    active = true;
    setBusy(true);
    setNotice("");
    setError(undefined);
    const current = props.host.connection;
    const valid = () =>
      !disposed &&
      !props.host.signal.aborted &&
      props.host.connection.connected &&
      props.host.connection.client === current.client &&
      props.host.connection.revision === current.revision;
    let result: T | undefined;
    try {
      result = await action(props.host.bindRequest(), props.inventory);
    } catch (failure) {
      if (valid()) {
        setError(peopleError(failure, approval ? "approve" : "update", props.host.redact));
      }
    } finally {
      if (valid()) {
        await props.refresh();
      }
      active = false;
      if (valid()) {
        setBusy(false);
      }
    }
    return valid() ? result : undefined;
  };
  const apply = (change: MembershipMutation) =>
    run(
      (gateway, inventory) => changeMembership(gateway, inventory, change),
      change.action === "approve",
    );
  const kit = () => {
    stopKit?.();
    const snapshot = props.inventory;
    const gateway = props.host.bindRequest();
    setError(undefined);
    setNotice("");
    const onRegistration = (recoveryKey: string | null) => {
      if (disposed) {
        return;
      }
      if (
        !recoveryKey ||
        snapshot.digest !== props.inventory.digest ||
        snapshot.revision !== props.inventory.revision ||
        active
      ) {
        setError({ message: roleText("kitFailed"), diagnostic: "" });
        return;
      }
      void run(() =>
        changeMembership(gateway, snapshot, { action: "setRecoveryKey", recoveryKey }),
      ).then((ok) => {
        if (!disposed && ok) {
          setNotice(roleText("kitRegistered"));
        }
      });
    };
    stopKit = openMemberKit(snapshot, onRegistration);
    if (!stopKit) {
      setError({ message: roleText("kitPopup"), diagnostic: "" });
    }
  };
  return (
    <section class="ocid-access__group" aria-label={roleText("people")}>
      <OperationError error={error()} page />
      <Show when={notice()}>
        <p role="status" class="ocid-access__notice">
          {notice()}
        </p>
      </Show>
      <Show when={!props.params?.member && !request() && props.pendingDevice}>
        {(device) => (
          <DeviceRequest
            device={device()}
            inventory={props.inventory}
            disabled={disabled()}
            opening={reviewing()}
            onReview={() => {
              if (latest(reviewing)) {
                return;
              }
              setError(undefined);
              setReviewing(true);
              void props.host
                .reviewDevice(device().operationId)
                .catch(() => setError({ message: roleText("deviceRequestFailed"), diagnostic: "" }))
                .then(() => {
                  setReviewing(false);
                  return props.refresh();
                });
            }}
          />
        )}
      </Show>
      <Show when={owner() && !props.params?.member && !request() && ownerDevices().length}>
        <section class="ocid-access__section">
          <h3>{roleText("yourDevices")}</h3>
          <KitMisuse advice={roleText("kitMisuseOwner")} />
          <Show keyed when={version()}>
            <MemberDevices
              devices={ownerDevices()}
              label={roleText("yourDevices")}
              toolDeviceKeys={toolDeviceKeys()}
              ownerDevices={[]}
              motion={props.motion}
              disabled={disabled()}
              nowMs={now()}
              onRemove={(device) => void apply({ action: "removeDevice", peerKey: device.peerKey })}
            />
          </Show>
        </section>
      </Show>
      <Show when={owner() && !props.params?.member}>
        <Show
          when={request()}
          fallback={
            <InviteForm
              motion={props.motion}
              roles={roles()}
              existingProfiles={props.inventory.existingProfiles}
              busy={busy()}
              disabled={disabled()}
              sandboxSetup={props.sandboxSetup}
              onCreate={(email, role, confirmedAdmin, profileId) =>
                run((gateway, inventory) =>
                  createMembershipInvite(
                    gateway,
                    inventory,
                    email,
                    role,
                    confirmedAdmin,
                    profileId ? { profileId } : undefined,
                  ),
                )
              }
            />
          }
        >
          <a href={props.host.pageHref()}>{roleText("allAccess")}</a>
          <Show when={!invites().length && !onlyNode()}>
            <p role="status">{roleText("requestGone")}</p>
          </Show>
        </Show>
        <Show when={invites().length}>
          <section class="ocid-access__section">
            <h3>{roleText("invitations")}</h3>
            <ul class="ocid-access__list">
              <For each={invites()} keyed={(invite) => invite.inviteId}>
                {(invite) => (
                  <li class="ocid-access__row">
                    <div class="ocid-access__person">
                      <strong>{invite().label}</strong>
                      <Show when={invite().profileId}>
                        {(profileId) => (
                          <p class="ocid-access__hint">
                            {roleText("joinAs", {
                              name:
                                props.inventory.existingProfiles?.find(
                                  (profile) => profile.id === profileId(),
                                )?.displayName || profileId(),
                            })}
                          </p>
                        )}
                      </Show>
                      <p class="ocid-access__hint">
                        {roleText("inviteExpiry", {
                          role: roleName(invite().role ?? ""),
                          date: formatDay(invite().expiresAtMs / 1000),
                        })}
                      </p>
                    </div>
                    <Show
                      when={invite().pending}
                      fallback={
                        <button
                          type="button"
                          class="btn btn--sm"
                          disabled={disabled()}
                          onClick={() =>
                            void apply({
                              action: "revokeInvite",
                              inviteId: invite().inviteId,
                            })
                          }
                        >
                          {roleText("revokeInvite")}
                        </button>
                      }
                    >
                      {(pending) => (
                        <>
                          <Show when={memberTarget(pending())}>
                            {(target) => (
                              <div class="ocid-access__person">
                                <p>
                                  {roleText("requestIdentity", {
                                    account: target().accountId,
                                    device: target().label,
                                  })}
                                </p>
                                <p class="ocid-access__hint">{roleText("compareMember")}</p>
                                <strong class="mono" dir="ltr">
                                  {pending().code}
                                </strong>
                              </div>
                            )}
                          </Show>
                          <div class="ocid-access__actions">
                            <button
                              type="button"
                              class="btn btn--sm"
                              disabled={disabled()}
                              onClick={() =>
                                void apply({
                                  action: "deny",
                                  inviteId: invite().inviteId,
                                })
                              }
                            >
                              {roleText("deny")}
                            </button>
                            <button
                              type="button"
                              class="btn btn--sm primary"
                              disabled={
                                disabled() ||
                                !pending().code ||
                                pending().request.target.role !== "member"
                              }
                              onClick={() =>
                                void apply({
                                  action: "approve",
                                  inviteId: invite().inviteId,
                                  code: pending().code,
                                })
                              }
                            >
                              {roleText("approveMatching")}
                            </button>
                          </div>
                        </>
                      )}
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </section>
        </Show>
      </Show>
      <Show when={!owner() || !request()}>
        <section class="ocid-access__section">
          <h3>{roleText(owner() ? "members" : "yourDevices")}</h3>
          <Show when={!owner() && members()[0]?.recoveryKit}>
            <KitMisuse advice={roleText("kitMisuseMember")} />
          </Show>
          <Show when={owner() && props.params?.member}>
            <a href={props.host.pageHref()}>{roleText("allAccess")}</a>
          </Show>
          <ul class="ocid-access__list">
            <For
              each={members().filter(
                (member) =>
                  !owner() || !props.params?.member || props.params.member === member.accountId,
              )}
              keyed={(member) => member.accountId}
              fallback={<li class="ocid-access__empty">{roleText("noMembers")}</li>}
            >
              {(member) => (
                <Show keyed when={version()}>
                  <MemberRow
                    member={member()}
                    motion={props.motion}
                    ownerDevices={[]}
                    disabled={disabled()}
                    self={!owner()}
                    nowMs={Date.now()}
                    sessionTitle={sessionTitle}
                    selectedDevice={props.params?.device}
                    controls={
                      <>
                        <Show when={owner() && roles().length}>
                          <ChangeRole
                            member={member()}
                            roles={roles()}
                            disabled={disabled()}
                            onSave={(accountId, role) =>
                              void apply({
                                action: "setRole",
                                role,
                                accountId,
                              })
                            }
                          />
                        </Show>
                        <Show when={owner() && member().recoveryKit}>
                          <div class="ocid-access__confirmation">
                            <div class="ocid-access__actions">
                              <Show
                                when={clearing() === `${version()}:${member().accountId}`}
                                fallback={
                                  <button
                                    type="button"
                                    class="btn btn--sm"
                                    disabled={disabled()}
                                    onClick={() =>
                                      setClearing(`${version()}:${member().accountId}`)
                                    }
                                  >
                                    {roleText("kitClear")}
                                  </button>
                                }
                              >
                                <button
                                  type="button"
                                  class="btn btn--sm"
                                  onClick={() => setClearing("")}
                                >
                                  {roleText("cancel")}
                                </button>
                                <button
                                  type="button"
                                  class="btn btn--sm danger"
                                  disabled={disabled()}
                                  onClick={() =>
                                    void apply({
                                      action: "clearMemberKit",
                                      accountId: member().accountId,
                                    })
                                  }
                                >
                                  {roleText("kitClearConfirm")}
                                </button>
                              </Show>
                            </div>
                            <p class="ocid-access__hint">{roleText("kitClearMemberEffect")}</p>
                          </div>
                        </Show>
                      </>
                    }
                    onRemove={(row) =>
                      void apply({
                        action: "removeMember",
                        accountId: row.accountId,
                      })
                    }
                    onRemoveDevice={(_, device) =>
                      void apply({
                        action: "removeDevice",
                        peerKey: device.peerKey,
                      })
                    }
                  />
                </Show>
              )}
            </For>
          </ul>
          <Show when={!owner() && members()[0]}>
            {(self) => (
              <>
                <p class="ocid-access__hint">
                  {roleText("yourRole", { role: roleName(self().role) })}
                </p>
                <p class="ocid-access__hint">
                  {nativeDashboard
                    ? roleText("kitBrowserHandoff", { hostname: props.inventory.hostname })
                    : roleText("kitHelp")}
                </p>
                <div class="ocid-access__actions">
                  <Show when={!nativeDashboard}>
                    <div class="ocid-access__kit-action">
                      <button type="button" class="btn btn--sm" disabled={disabled()} onClick={kit}>
                        {roleText(self().recoveryKit ? "kitReplace" : "kitSave")}
                      </button>
                      <Show when={self().recoveryKit}>
                        <p class="ocid-access__hint">{roleText("kitReplaceEffect")}</p>
                      </Show>
                    </div>
                  </Show>
                  <Show when={self().recoveryKit}>
                    <div class="ocid-access__kit-action">
                      <div class="ocid-access__actions">
                        <Show
                          when={clearing() === version()}
                          fallback={
                            <button
                              type="button"
                              class="btn btn--sm"
                              disabled={disabled()}
                              onClick={() => setClearing(version())}
                            >
                              {roleText("kitClear")}
                            </button>
                          }
                        >
                          <button type="button" class="btn btn--sm" onClick={() => setClearing("")}>
                            {roleText("cancel")}
                          </button>
                          <button
                            type="button"
                            class="btn btn--sm danger"
                            disabled={disabled()}
                            onClick={() =>
                              void apply({
                                action: "setRecoveryKey",
                                recoveryKey: null,
                              })
                            }
                          >
                            {roleText("kitClearConfirm")}
                          </button>
                        </Show>
                      </div>
                      <p class="ocid-access__hint">{roleText("kitClearEffect")}</p>
                    </div>
                  </Show>
                </div>
              </>
            )}
          </Show>
        </section>
        <Show when={owner()}>
          <RecoveryUses
            members={members()}
            uses={(props.inventory.recoveryUses ?? []).filter(
              (use) => !props.params?.member || props.params.member === use.accountId,
            )}
            pageHref={props.host.pageHref}
          />
        </Show>
      </Show>
      <Show when={owner() && !props.params?.member && (!request() || onlyNode())}>
        <NodeSection
          link={nodes()}
          reviewKey={version()}
          onlyInvite={onlyNode()}
          canCreate
          disabled={disabled()}
          error={error()?.message}
          onCreate={(label) =>
            run(async (gateway, inventory) => {
              const expiresAtMs = Date.now() + DEFAULT_NODE_INVITE_LIFETIME_SECONDS * 1000;
              const made = await changeMembership(gateway, inventory, {
                action: "inviteNode",
                label,
                expiresAtMs,
              });
              return {
                inviteId: made.inviteId,
                joinLink: made.url,
                expiresAt: expiresAtMs / 1000,
                commands: made.version
                  ? buildNodeJoinCommands({
                      joinLink: made.url,
                      discoveryUrl: made.discoveryUrl ?? null,
                      version: made.version,
                    })
                  : undefined,
              };
            })
          }
          onRevoke={(invite) =>
            void apply({
              action: "revokeInvite",
              inviteId: invite.inviteId,
            })
          }
          onDecide={(invite, approve) =>
            apply(
              approve
                ? {
                    action: "approve",
                    inviteId: invite.inviteId,
                    code: invite.pending!.verificationCode,
                  }
                : { action: "deny", inviteId: invite.inviteId },
            )
          }
          onRemove={(node) => void apply({ action: "removeNode", peerKey: node.peerKey })}
        />
      </Show>
    </section>
  );
}
