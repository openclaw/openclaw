import type { JSX } from "@solidjs/web";
import { createSignal, For, Show, useContext } from "solid-js";
import { QrCode } from "../../components/solid/qr-code.tsx";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { getLocale } from "../../lib/reactive/i18n.ts";
import { AccessFocusContext } from "./access-focus.ts";
import {
  approvedFrom,
  deviceIcon,
  formatDate,
  lastUsedValue,
  roleSummary,
  roleTitle,
  runningText,
  sessionTitleFrom,
} from "./access-format.ts";
import { DeviceRows, ShareAddress } from "./access-list.tsx";
import { memberTarget, type AccessModel } from "./access-model.ts";
import {
  ChoiceText,
  AccessRow,
  ConfirmAction,
  Facts,
  Glyph,
  PageLink,
  PersonGlyph,
  Section,
} from "./access-parts.tsx";
import { roleText } from "./access-text.ts";
import { memberDeviceRemovalKeys, memberName } from "./people-format.ts";
import { administratorWarning, grantableRoles } from "./people-roles.ts";
import { RolePicker } from "./role-picker.tsx";
import type { Member, MemberDevice, MemberRecoveryUse } from "./types.ts";

export function DetailHeader(props: { icon?: JSX.Element; title: string; detail?: string }) {
  const focus = useContext(AccessFocusContext);
  return (
    <header class="access-detail__header">
      {props.icon}
      <div class="access-detail__heading">
        <h2 tabindex="-1" ref={(element) => focus.heading(element)}>
          {props.title}
        </h2>
        <Show when={props.detail}>
          <p>{props.detail}</p>
        </Show>
      </div>
    </header>
  );
}

export function Gone(props: { message: string }) {
  const focus = useContext(AccessFocusContext);
  return (
    <p class="access-empty" role="status" tabindex="-1" ref={(element) => focus.heading(element)}>
      {props.message}
    </p>
  );
}

export function DeviceDetail(props: { page: AccessModel; device: MemberDevice; member?: Member }) {
  const devices = () => props.member?.devices ?? props.page.ownDevices();
  const ownerDevice = () => props.page.owner() && !props.member;
  const tools = () => (ownerDevice() ? props.page.toolsOf(props.device.peerKey) : undefined);
  const removed = () => {
    const keys = memberDeviceRemovalKeys(devices(), props.device);
    return devices().filter((device) => keys.has(device.peerKey));
  };
  const others = () => removed().filter((device) => device.peerKey !== props.device.peerKey);
  const refusal = () =>
    props.device.current
      ? roleText("removeCurrent")
      : props.device.removable !== false
        ? undefined
        : roleText(removed().some((device) => device.current) ? "removeAncestor" : "removeLast");
  const row = (label: string, value: JSX.Element | undefined) =>
    value === undefined ? undefined : ([roleText(label), value] as const);
  return (
    <>
      <DetailHeader
        icon={<Glyph name={deviceIcon(props.device.label)} large />}
        title={props.device.label}
        detail={
          props.device.current
            ? roleText("usingNow")
            : props.member && props.page.owner()
              ? roleText("deviceOf", { name: memberName(props.member) })
              : undefined
        }
      />
      <Facts
        rows={[
          row("lastUsed", lastUsedValue(props.device, props.page.now())),
          row(
            "added",
            props.device.enrolledAtMs
              ? formatDate(props.device.enrolledAtMs, props.page.now())
              : undefined,
          ),
          row("approvedFrom", approvedFrom(props.device, devices(), ownerDevice())),
          row("runningNow", runningText([props.device], sessionTitleFrom(props.page.host))),
          ownerDevice()
            ? ([
                roleText("runsTools"),
                <Show when={tools()} fallback={roleText("no")}>
                  {(node) => (
                    <>
                      {roleText("yes")}
                      {" · "}
                      <PageLink page={props.page} params={{ node: node().peerKey }}>
                        {roleText("manage")}
                      </PageLink>
                    </>
                  )}
                </Show>,
              ] as const)
            : undefined,
        ]}
      />
      <Show when={!refusal()} fallback={<p class="access-note">{refusal()}</p>}>
        <ConfirmAction
          page={props.page}
          id={props.device.peerKey}
          label={roleText("removeDevice")}
          question={roleText("removeConfirm", { name: props.device.label })}
          confirmLabel={roleText("remove")}
          effect={
            <>
              <p>{roleText("removeDeviceEffect")}</p>
              <Show when={others().length}>
                <p>
                  {roleText("removeAlso", {
                    devices: new Intl.ListFormat(getLocale()).format(
                      others().map((device) => device.label),
                    ),
                  })}
                </p>
              </Show>
              <For
                each={
                  ownerDevice()
                    ? removed().filter((device) => props.page.toolsOf(device.peerKey))
                    : []
                }
              >
                {(device) => <p>{roleText("removeAlsoTools", { device: device.label })}</p>}
              </For>
            </>
          }
          onConfirm={() => {
            const name = props.device.label;
            const parent = props.member && props.page.owner() ? props.member.accountId : undefined;
            props.page.apply(
              { action: "removeDevice", peerKey: props.device.peerKey },
              {
                notice: parent
                  ? roleText("removedDevice", { device: name, name: memberName(props.member!) })
                  : roleText("removedOwnDevice", { device: name }),
                checkRunning: true,
                leaveTo: parent ? { member: parent } : {},
              },
            );
          }}
        />
      </Show>
    </>
  );
}

function ChangeRole(props: { page: AccessModel; member: Member }) {
  const [selected, setSelected] = createSignal<string>();
  const next = () =>
    grantableRoles(props.page.roles()).find(
      (role) => role.name === selected() && role.name !== props.member.role,
    );
  const shown = () =>
    props.page.roles().find((role) => role.name === (selected() ?? props.member.role));
  let picker: HTMLButtonElement | undefined;
  const cancel = () => {
    setSelected(undefined);
    queueMicrotask(() => picker && focusProgrammatically(picker));
  };
  return (
    <div class="settings-group access-role">
      <div class="access-role__row">
        <span class="access-role__label">{roleText("role")}</span>
        <RolePicker
          role={selected() ?? props.member.role}
          roles={props.page.roles()}
          disabled={props.page.disabled()}
          onSelect={setSelected}
          triggerRef={(element) => (picker = element)}
        />
      </div>
      <Show when={shown()}>{(role) => <p class="access-note">{roleSummary(role())}</p>}</Show>
      <Show when={next()}>
        {(role) => (
          <div class="access-role__confirm">
            <p class="access-note" role="note">
              {role().admin ? administratorWarning(role().name) : roleText("changeRoleNote")}
            </p>
            <div class="access-action__buttons">
              <button type="button" class="btn" onClick={cancel}>
                {roleText("cancel")}
              </button>
              <button
                type="button"
                class="btn primary"
                disabled={props.page.disabled()}
                onClick={() => {
                  const name = memberName(props.member);
                  const { name: value } = role();
                  props.page.apply(
                    { action: "setRole", role: value, accountId: props.member.accountId },
                    { notice: roleText("roleChanged", { name, role: roleTitle(value) }) },
                  );
                }}
              >
                {roleText("changeRole")}
              </button>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}

function KitUses(props: { page: AccessModel; uses: MemberRecoveryUse[] }) {
  const known = (use: MemberRecoveryUse) =>
    props.page
      .members()
      .some((row) => row.accountId === use.accountId && row.peerKeys.includes(use.peerKey));
  const person = (use: MemberRecoveryUse) =>
    props.page.members().some((row) => row.accountId === use.accountId)
      ? use.memberName
      : roleText("kitHistoryRemoved", { name: use.memberName });
  const detail = (use: MemberRecoveryUse) =>
    [
      roleText("kitHistoryItem", { device: use.deviceLabel }),
      new Date(use.usedAt * 1000).toLocaleString(getLocale(), {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    ].join(" · ");
  return (
    <Show when={props.uses.length}>
      <ul class="settings-group access-list">
        <For each={props.uses.toSorted((a, b) => b.seq - a.seq)} keyed={(use) => use.seq}>
          {(use) => (
            <Show
              when={known(use())}
              fallback={
                <li class="settings-row access-row">
                  <PersonGlyph name={use().memberName} />
                  <span class="settings-row__text">
                    <span class="settings-row__title">{person(use())}</span>
                    <span class="settings-row__desc">{detail(use())}</span>
                  </span>
                </li>
              }
            >
              <AccessRow
                page={props.page}
                params={{ member: use().accountId, device: use().peerKey }}
                icon={<PersonGlyph name={use().memberName} />}
                title={person(use())}
                detail={detail(use())}
              />
            </Show>
          )}
        </For>
      </ul>
    </Show>
  );
}

export function PersonDetail(props: { page: AccessModel; member: Member }) {
  const name = () => memberName(props.member);
  const joined = () =>
    props.member.approvedAt
      ? formatDate(props.member.approvedAt * 1000, props.page.now())
      : undefined;
  const running = () => runningText(props.member.devices ?? [], sessionTitleFrom(props.page.host));
  return (
    <>
      <DetailHeader
        icon={<PersonGlyph name={name()} large />}
        title={name()}
        detail={
          props.member.email && props.member.email !== name() ? props.member.email : undefined
        }
      />
      <Show when={props.member.roleDefined === false}>
        <p class="callout danger" role="status">
          <strong>{roleText("blocked")}. </strong>
          {roleText("blockedHere", { role: props.member.role })}
        </p>
      </Show>
      <Show when={props.page.roles().length}>
        <Show keyed when={props.page.version()}>
          <ChangeRole page={props.page} member={props.member} />
        </Show>
      </Show>
      <Section title={roleText("memberDevicesLabel", { name: name() })}>
        <DeviceRows page={props.page} member={props.member.accountId} />
      </Section>
      <Show when={joined() || running()}>
        <Facts
          rows={[
            joined() ? [roleText("joined"), joined()] : undefined,
            running() ? [roleText("runningNow"), running()] : undefined,
          ]}
        />
      </Show>
      <Section title={roleText("recoveryKit")}>
        <Show
          when={props.member.recoveryKit}
          fallback={<p class="access-note">{roleText("kitRowNone")}</p>}
        >
          <ConfirmAction
            page={props.page}
            id={`kit-${props.member.accountId}`}
            label={roleText("kitClear")}
            question={roleText("kitOffQuestion")}
            confirmLabel={roleText("kitClearConfirm")}
            effect={roleText("kitOffEffect")}
            onConfirm={() =>
              props.page.apply(
                { action: "clearMemberKit", accountId: props.member.accountId },
                { notice: roleText("kitOff") },
              )
            }
          />
        </Show>
        <KitUses
          page={props.page}
          uses={(props.page.inventory().recoveryUses ?? []).filter(
            (use) => use.accountId === props.member.accountId,
          )}
        />
      </Section>
      <ConfirmAction
        page={props.page}
        id={`person-${props.member.accountId}`}
        label={roleText("removePerson", { name: name() })}
        question={roleText("removeConfirm", { name: name() })}
        confirmLabel={roleText("remove")}
        effect={roleText("removePersonEffect")}
        onConfirm={() => {
          const removedName = name();
          props.page.apply(
            { action: "removeMember", accountId: props.member.accountId },
            { notice: roleText("removed", { name: removedName }), leaveTo: {} },
          );
        }}
      />
    </>
  );
}

export function InviteDetail(props: {
  page: AccessModel;
  invite: ReturnType<AccessModel["invites"]>[number];
}) {
  const joinsAs = () => {
    const id = props.invite.profileId;
    return id
      ? props.page.inventory().existingProfiles?.find((profile) => profile.id === id)
          ?.displayName || id
      : undefined;
  };
  const node = () => props.invite.kind === "node";
  return (
    <>
      <DetailHeader
        icon={
          <Show when={!node()} fallback={<Glyph name="server" large />}>
            <PersonGlyph name={props.invite.label} large invited />
          </Show>
        }
        title={props.invite.label}
        detail={roleText(node() ? "waitingToConnect" : "invited")}
      />
      <Facts
        rows={[
          props.invite.role ? [roleText("role"), roleTitle(props.invite.role)] : undefined,
          joinsAs() ? [roleText("joinsAs"), joinsAs()] : undefined,
          [
            roleText("linkExpires"),
            new Date(props.invite.expiresAtMs).toLocaleString(getLocale(), {
              dateStyle: "medium",
              timeStyle: "short",
            }),
          ],
        ]}
      />
      <ConfirmAction
        page={props.page}
        id={props.invite.inviteId}
        label={roleText("cancelInvite")}
        question={roleText("cancelInviteQuestion")}
        confirmLabel={roleText("cancelInvite")}
        cancelLabel={roleText("keepInvite")}
        effect={roleText("cancelInviteEffect")}
        onConfirm={() =>
          props.page.apply(
            { action: "revokeInvite", inviteId: props.invite.inviteId },
            { notice: roleText("inviteCanceled"), leaveTo: {} },
          )
        }
      />
    </>
  );
}

export function JoinDetail(props: {
  page: AccessModel;
  invite: ReturnType<AccessModel["invites"]>[number];
}) {
  const pending = () => props.invite.pending;
  const target = () => {
    const current = pending();
    return current && memberTarget(current);
  };
  const joinsAs = () =>
    props.invite.profileId &&
    (props.page
      .inventory()
      .existingProfiles?.find((profile) => profile.id === props.invite.profileId)?.displayName ||
      props.invite.profileId);
  const role = () => props.page.roles().find((entry) => entry.name === props.invite.role);
  const decide = (approve: boolean) => {
    const code = pending()?.code;
    const { inviteId, label } = props.invite;
    if (approve && !code) {
      return;
    }
    props.page.apply(
      approve ? { action: "approve", inviteId, code: code! } : { action: "deny", inviteId },
      {
        notice: approve ? roleText("approved", { name: label }) : roleText("denied"),
        leaveTo: {},
      },
    );
  };
  return (
    <>
      <DetailHeader
        icon={<PersonGlyph name={props.invite.label} large />}
        title={props.invite.label}
        detail={roleText("wantsToJoin", { device: target()?.label ?? "" })}
      />
      <Facts
        rows={[
          [
            roleText("role"),
            <>
              {roleTitle(props.invite.role ?? "")}
              <Show when={role()}>
                {(entry) => <span class="access-facts__more">{roleSummary(entry())}</span>}
              </Show>
            </>,
          ],
          joinsAs() ? [roleText("joinsAs"), joinsAs()] : undefined,
          target()
            ? [roleText("account"), <span class="mono">{target()?.accountId}</span>]
            : undefined,
        ]}
      />
      <div class="settings-group access-code">
        <span class="access-code__label">{roleText("code")}</span>
        <strong class="mono" dir="ltr">
          {pending()?.code}
        </strong>
        <p class="access-note">{roleText("compareCode")}</p>
      </div>
      <div class="access-action__buttons access-action__buttons--fill">
        <button
          type="button"
          class="btn"
          disabled={props.page.disabled()}
          onClick={() => decide(false)}
        >
          {roleText("deny")}
        </button>
        <button
          type="button"
          class="btn primary"
          disabled={props.page.disabled() || !pending()?.code || !target()}
          onClick={() => decide(true)}
        >
          {roleText("approve")}
        </button>
      </div>
    </>
  );
}

export function ComputerJoinDetail(props: { page: AccessModel; inviteId: string; label: string }) {
  return (
    <>
      <DetailHeader
        icon={<Glyph name="server" large />}
        title={props.label}
        detail={roleText("wantsToRunTools")}
      />
      <button
        type="button"
        class="btn primary access-action__button"
        disabled={props.page.disabled()}
        onClick={() => props.page.reviewComputer(props.inviteId)}
      >
        {roleText("review")}
      </button>
    </>
  );
}

export function ComputerDetail(props: {
  page: AccessModel;
  node: NonNullable<ReturnType<AccessModel["toolsOf"]>>;
}) {
  const device = () =>
    props.page.ownDevices().find((row) => row.peerKey === props.node.parentPeerKey);
  return (
    <>
      <DetailHeader
        icon={<Glyph name="server" large />}
        title={props.node.label}
        detail={roleText("runsTools")}
      />
      <Facts
        rows={[
          [roleText("system"), props.node.description.platform],
          device()
            ? [
                roleText("linkedTo"),
                <PageLink page={props.page} params={{ device: device()?.peerKey }}>
                  {device()?.label}
                </PageLink>,
              ]
            : undefined,
        ]}
      />
      <ConfirmAction
        page={props.page}
        id={props.node.peerKey}
        label={roleText(props.node.parentPeerKey ? "stopTools" : "removeComputer")}
        question={
          props.node.parentPeerKey
            ? `${roleText("stopTools")}?`
            : roleText("removeConfirm", { name: props.node.label })
        }
        confirmLabel={roleText(props.node.parentPeerKey ? "stopTools" : "remove")}
        effect={roleText(props.node.parentPeerKey ? "linkedNodeRemoval" : "removeComputerEffect")}
        onConfirm={() => {
          const { label } = props.node;
          const parent = device()?.peerKey;
          props.page.apply(
            { action: "removeNode", peerKey: props.node.peerKey },
            {
              notice: roleText("removed", { name: label }),
              leaveTo: parent ? { device: parent } : {},
            },
          );
        }}
      />
    </>
  );
}

export function AddDevice(props: { page: AccessModel }) {
  const address = () => props.page.inventory().hostname;
  return (
    <>
      <DetailHeader title={roleText("addDevice")} />
      <Section title={roleText("addPhone")}>
        <div class="settings-group access-add">
          <QrCode
            value={`https://${address()}`}
            size="132px"
            label={roleText("addressQr", { address: address() })}
          />
          <ol class="access-steps">
            <li>
              {roleText("addStepOpen")}
              <strong class="access-steps__address" dir="ltr">
                {address()}
              </strong>
            </li>
            <li>
              <ChoiceText
                text={props.page.owner() ? "addStepSignIn" : "addStepSignInMember"}
                choices={{
                  approve: roleText("choiceApprove"),
                  another: roleText("choiceAnother"),
                }}
              />
            </li>
            <li>{roleText("addStepApprove")}</li>
          </ol>
          <div class="access-action__buttons">
            <ShareAddress hostname={address()} />
            <button
              type="button"
              class="btn"
              disabled={props.page.disabled()}
              aria-disabled={props.page.deviceReview.opening() ? "true" : undefined}
              onClick={() =>
                void props.page.deviceReview.start(props.page.waitingDevice()?.operationId)
              }
            >
              {roleText("checkForDevice")}
            </button>
          </div>
        </div>
      </Section>
      <Show when={props.page.owner()}>
        <Section title={roleText("addComputer")}>
          <div class="settings-group access-add access-add--row">
            <p class="access-note">{roleText("addComputerBody")}</p>
            <button
              type="button"
              class="btn"
              disabled={props.page.disabled()}
              onClick={() => props.page.addComputer()}
            >
              {roleText("addComputerAction")}
            </button>
          </div>
        </Section>
      </Show>
    </>
  );
}

export function MemberKitActions(props: { page: AccessModel }) {
  return (
    <>
      <Show
        when={!props.page.nativeDashboard}
        fallback={
          <p class="access-note">
            <ChoiceText
              text="kitBrowserHandoff"
              params={{ hostname: props.page.inventory().hostname }}
              choices={{ place: `${roleText("title")} → ${roleText("recoveryKit")}` }}
            />
          </p>
        }
      >
        <button
          type="button"
          class="btn primary access-action__button"
          disabled={props.page.disabled()}
          onClick={() => props.page.getKit()}
        >
          {roleText(props.page.self()?.recoveryKit ? "kitReplace" : "kitSave")}
        </button>
      </Show>
      <Show when={props.page.self()?.recoveryKit}>
        <ConfirmAction
          page={props.page}
          id="own-kit"
          label={roleText("kitClear")}
          question={roleText("kitOffQuestion")}
          confirmLabel={roleText("kitClearConfirm")}
          effect={roleText("kitOffOwnEffect")}
          onConfirm={() =>
            props.page.apply(
              { action: "setRecoveryKey", recoveryKey: null },
              { notice: roleText("kitOff") },
            )
          }
        />
      </Show>
    </>
  );
}

export function KitDetail(props: { page: AccessModel }) {
  return (
    <>
      <DetailHeader
        icon={<Glyph name="key" large />}
        title={roleText("recoveryKit")}
        detail={roleText(
          props.page.owner() || props.page.self()?.recoveryKit ? "kitRow" : "kitRowNone",
        )}
      />
      <Show
        when={props.page.owner()}
        fallback={
          <>
            <p class="access-note">{roleText("kitMemberBody")}</p>
            <MemberKitActions page={props.page} />
          </>
        }
      >
        <p class="access-note">
          <ChoiceText text="kitOwnerBody" choices={{ kit: roleText("choiceKit") }} />
        </p>
      </Show>
      <Show when={props.page.owner() || props.page.self()?.recoveryKit}>
        <ul class="settings-group access-list">
          <AccessRow
            page={props.page}
            params={{ view: "kit-used" }}
            icon={<Glyph name="circleQuestionMark" />}
            title={roleText("kitProblem")}
          />
        </ul>
      </Show>
      <Show when={props.page.owner()}>
        <Show when={props.page.inventory().recoveryUses?.length}>
          <Section title={roleText("kitHistory")}>
            <KitUses page={props.page} uses={props.page.inventory().recoveryUses ?? []} />
          </Section>
        </Show>
      </Show>
    </>
  );
}
