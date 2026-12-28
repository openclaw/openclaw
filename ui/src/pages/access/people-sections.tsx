import { createMemo, createSignal, For, latest, Show, type Element } from "solid-js";
import type { AccessParams } from "./access-location.ts";
import { roleText } from "./access-text.ts";
import { MemberDevices } from "./member-devices.tsx";
import { Avatar } from "./people-avatar.tsx";
import type { PeopleOperationError } from "./people-error.ts";
import {
  countDevices,
  formatDay,
  roleName,
  memberName,
  memberPresence,
  memberRunning,
} from "./people-format.ts";
import type { PeopleMotion } from "./people-motion.ts";
import { OperationError } from "./people-operation-error.tsx";
import type { Invite, Member, MemberDevice, OwnerDevice } from "./types.ts";

export type RemovedMemberNotice = { index: number; message: string };

export function PendingRequests(props: {
  motion: PeopleMotion;
  invites: Invite[];
  reviewing?: boolean;
  fingerprints: ReadonlyMap<string, string>;
  disabled: boolean;
  error?: PeopleOperationError | null;
  readOnly?: boolean;
  onDecide: (invite: Invite, approve: boolean) => void;
  onRefresh: () => void;
  requestRow: (request: string, row: HTMLElement) => void;
}) {
  const departedRequestError = () =>
    props.error?.target.startsWith("request:") &&
    !props.invites.some((invite) => props.error?.target === `request:${invite.inviteId}`)
      ? props.error
      : null;
  return (
    <section
      class={[
        "ocid-access__section",
        {
          "ocid-access__enter": props.invites.length > 0,
          "ocid-access__sr-only":
            props.invites.length === 0 && !props.error?.target.startsWith("request:"),
        },
      ]}
      ref={props.motion.group()}
      aria-labelledby="ocid-access-pending"
    >
      <h3 id="ocid-access-pending">
        {props.readOnly ? "Waiting for approval" : "Waiting for you"}
      </h3>
      <Show when={departedRequestError()}>
        {(failure) => (
          <div class="ocid-access__section">
            <OperationError error={failure()} />
            <Show when={!props.readOnly && failure().approvalUncertain}>
              <div class="ocid-access__actions">
                <button
                  type="button"
                  class="btn btn--sm"
                  disabled={props.disabled}
                  onClick={() => props.onRefresh()}
                >
                  Refresh
                </button>
              </div>
            </Show>
          </div>
        )}
      </Show>
      <Show
        when={props.invites.length > 0}
        fallback={<p class="ocid-access__empty">No one is waiting for approval.</p>}
      >
        <ul class="ocid-access__list" ref={props.motion.group()}>
          <For each={props.invites} keyed={(invite) => invite.inviteId}>
            {(invite) => {
              const pending = () => invite().pending!;
              const who = () => pending().reported.email || "OpenClaw ID account";
              return (
                <li
                  class="ocid-access__row ocid-access__row--request"
                  ref={[
                    props.motion.group({ requestKey: () => invite().inviteId }),
                    props.motion.enter(),
                    (row) => props.requestRow(`member:${invite().inviteId}`, row),
                  ]}
                >
                  <Avatar name={pending().reported.email || undefined} />
                  <div class="ocid-access__person">
                    <div class="ocid-access__title">
                      {props.reviewing
                        ? pending().reported.displayName ||
                          pending().reported.email ||
                          invite().label
                        : who()}
                    </div>
                    <Show
                      when={
                        props.reviewing &&
                        pending().reported.displayName &&
                        pending().reported.email
                      }
                    >
                      <div class="ocid-access__hint">{pending().reported.email}</div>
                    </Show>
                    <div class="ocid-access__hint">
                      {roleName(invite().role)} invite ·{" "}
                      {pending().reported.locationHint ?? "location unknown"} · decide by{" "}
                      {formatDay(pending().decideBy)}
                    </div>
                    <Show when={invite().existingProfile}>
                      {(profile) => (
                        <p class="ocid-access__hint">
                          Will join as {profile().displayName || profile().id}
                        </p>
                      )}
                    </Show>
                  </div>
                  <Show when={!props.readOnly}>
                    <div class="ocid-access__actions">
                      <Show
                        when={
                          props.error?.target === `request:${invite().inviteId}` &&
                          props.error.approvalUncertain
                        }
                        fallback={
                          <>
                            <button
                              type="button"
                              class="btn primary btn--sm"
                              disabled={props.disabled}
                              onClick={() => props.onDecide(invite(), true)}
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              class="btn btn--sm"
                              disabled={props.disabled}
                              onClick={() => props.onDecide(invite(), false)}
                            >
                              Deny
                            </button>
                          </>
                        }
                      >
                        <button
                          type="button"
                          class="btn btn--sm"
                          disabled={props.disabled}
                          onClick={() => props.onRefresh()}
                        >
                          Refresh
                        </button>
                      </Show>
                    </div>
                  </Show>
                  <details
                    class="ocid-access__details ocid-access__request-details"
                    open={props.reviewing}
                  >
                    <summary onClick={() => queueMicrotask(props.motion.prepare())}>
                      Request details
                    </summary>
                    <p class="ocid-access__hint">
                      Device ID:{" "}
                      <code>{props.fingerprints.get(pending().devicePub) ?? "unavailable"}</code>
                    </p>
                    <p class="ocid-access__hint">
                      OpenClaw ID provided this email and approximate location. Device details are
                      unavailable.
                    </p>
                  </details>
                  <div class="ocid-access__row-error">
                    <OperationError
                      error={
                        props.error?.target === `request:${invite().inviteId}` ? props.error : null
                      }
                    />
                  </div>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
    </section>
  );
}

export function MemberRow(props: {
  controls?: Element;
  self?: boolean;
  motion: PeopleMotion;
  member: Member;
  ownerDevices: OwnerDevice[];
  onRemoveDevice: (member: Member, device: MemberDevice) => void;
  disabled: boolean;
  nowMs: number;
  sessionTitle: (sessionKey: string) => string | undefined;
  onRemove: (member: Member) => void;
  error?: PeopleOperationError | null;
  readOnly?: boolean;
  selectedDevice?: string;
}) {
  const [confirming, setConfirming] = createSignal(false);
  const devices = () => props.member.devices ?? [];
  const details = createMemo(() =>
    [
      props.member.email && props.member.email !== memberName(props.member)
        ? props.member.email
        : undefined,
      countDevices(props.member.peerKeys.length),
      devices().length &&
      devices().every((device) => device.enrolledAtMs && !device.connections && !device.lastSeenAt)
        ? undefined
        : memberPresence(devices(), props.nowMs),
      memberRunning(devices(), props.sessionTitle),
    ]
      .filter(Boolean)
      .join(" · "),
  );
  return (
    <li
      ref={[props.motion.group(), props.motion.enter()]}
      class={[
        "ocid-access__row ocid-access__row--member",
        { "ocid-access__row--confirming": latest(confirming) },
      ]}
    >
      <Avatar name={memberName(props.member)} />
      <div class="ocid-access__person">
        <div class="ocid-access__title">{memberName(props.member)}</div>
        <div class="ocid-access__hint" title={details()}>
          {details()}
        </div>
      </div>
      <div class="ocid-access__actions ocid-access__member-actions">
        <Show when={!props.readOnly && !props.self && !latest(confirming)}>
          <button
            type="button"
            class="btn btn--sm ocid-access__remove"
            disabled={props.disabled}
            onClick={() => props.motion.update(() => setConfirming(true))}
          >
            Remove
          </button>
        </Show>
        <Show when={props.member.recoveryKit}>
          <span class="chip ocid-access__kit-badge">Recovery kit saved</span>
        </Show>
        <span class="chip">{roleName(props.member.role)}</span>
      </div>
      {props.controls}
      <Show when={props.member.roleDefined === false}>
        <p class="ocid-access__role-notice" role="status">
          <strong>{roleText("blocked")}: </strong>
          {roleText("undefinedRole", { role: props.member.role })}
        </p>
      </Show>
      <Show when={latest(confirming) && !props.readOnly && !props.self}>
        <div class="ocid-access__confirmation">
          <div role="note">
            <p>Their devices disconnect now, and their running tasks stop.</p>
            <p class="ocid-access__hint">
              Completed work and conversations stay here. They need a new invite to return.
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
              onClick={() => props.onRemove(props.member)}
            >
              Remove {memberName(props.member)}
            </button>
          </div>
        </div>
      </Show>
      <MemberDevices
        devices={props.member.devices ?? []}
        label={roleText("memberDevicesLabel", { name: memberName(props.member) })}
        ownerDevices={props.ownerDevices}
        motion={props.motion}
        disabled={props.disabled}
        readOnly={props.readOnly}
        nowMs={props.nowMs}
        onRemove={(device) => props.onRemoveDevice(props.member, device)}
        selectedDevice={props.selectedDevice}
      />
      <div class="ocid-access__row-error">
        <OperationError
          error={props.error?.target === `member:${props.member.accountId}` ? props.error : null}
        />
      </div>
    </li>
  );
}

export function Members(props: {
  selectedMember?: string;
  selectedDevice?: string;
  pageHref: (params?: AccessParams) => string;
  motion: PeopleMotion;
  members: Member[];
  invites: Invite[];
  ownerDevices: OwnerDevice[];
  onRemoveDevice: (member: Member, device: MemberDevice) => void;
  notice?: RemovedMemberNotice | null;
  disabled: boolean;
  nowMs: number;
  sessionTitle: (sessionKey: string) => string | undefined;
  onRemove: (member: Member) => void;
  error?: PeopleOperationError | null;
  readOnly?: boolean;
}) {
  const open = () =>
    props.selectedMember ? [] : props.invites.filter((invite) => invite.status === "open");
  const members = () =>
    props.members.filter(
      (member) => !props.selectedMember || member.accountId === props.selectedMember,
    );
  return (
    <section class="ocid-access__section" aria-labelledby="ocid-access-members">
      <h3 id="ocid-access-members">Members</h3>
      <Show when={props.selectedMember}>
        <a href={props.pageHref()}>All members</a>
        <Show when={members().length === 0}>
          <p class="ocid-access__empty" role="status">
            This member has been removed. Their devices no longer have access.
          </p>
        </Show>
      </Show>
      <Show when={!props.selectedMember}>
        <p class="ocid-access__hint">
          Who can open this claw. Members can approve their own additional devices. Only you can
          invite or remove people.
        </p>
      </Show>
      <OperationError
        error={
          props.error?.target.startsWith("member:") &&
          !props.members.some((member) => props.error?.target === `member:${member.accountId}`)
            ? props.error
            : null
        }
      />
      <For
        each={
          props.selectedMember
            ? []
            : props.invites.filter(
                (invite) => invite.status === "approved" && invite.existingProfile?.fallbackReason,
              )
        }
        keyed={(invite) => invite.inviteId}
      >
        {(invite) => (
          <p class="ocid-access__notice" role="status">
            {invite().label}: {invite().existingProfile?.fallbackReason}
          </p>
        )}
      </For>
      <Show when={!props.selectedMember || members().length || props.notice}>
        <ul class="ocid-access__list" ref={props.motion.group()}>
          <Show when={!props.selectedMember}>
            <li class="ocid-access__row ocid-access__row--owner">
              <Avatar name="You" />
              <div class="ocid-access__person">
                <div class="ocid-access__title">You</div>
                <div class="ocid-access__hint">{countDevices(props.ownerDevices.length)}</div>
              </div>
              <span class="chip">Owner</span>
            </li>
          </Show>
          <For each={open()} keyed={(invite) => invite.inviteId}>
            {(invite) => (
              <li class="ocid-access__row ocid-access__row--invited" ref={props.motion.enter()}>
                <Avatar name={invite().label} />
                <div class="ocid-access__person">
                  <div class="ocid-access__title">{invite().label}</div>
                  <div class="ocid-access__hint">
                    Not accepted yet · expires {formatDay(invite().expiresAt)}
                  </div>
                </div>
                <span class="chip">{roleName(invite().role)}</span>
              </li>
            )}
          </For>
          <For each={members()} keyed={(member) => member.accountId}>
            {(member) => (
              <>
                <Show
                  when={
                    props.notice &&
                    props.notice.index ===
                      props.members.findIndex((row) => row.accountId === member().accountId)
                  }
                >
                  <li class="ocid-access__notice" role="status">
                    {props.notice?.message}
                  </li>
                </Show>
                <MemberRow
                  motion={props.motion}
                  member={member()}
                  selectedDevice={props.selectedMember ? props.selectedDevice : undefined}
                  ownerDevices={props.ownerDevices}
                  onRemoveDevice={props.onRemoveDevice}
                  error={props.error}
                  readOnly={props.readOnly}
                  disabled={props.disabled}
                  nowMs={props.nowMs}
                  sessionTitle={props.sessionTitle}
                  onRemove={props.onRemove}
                />
              </>
            )}
          </For>
          <Show when={props.notice && props.notice.index >= props.members.length}>
            <li class="ocid-access__notice" role="status">
              {props.notice?.message}
            </li>
          </Show>
        </ul>
      </Show>
    </section>
  );
}
