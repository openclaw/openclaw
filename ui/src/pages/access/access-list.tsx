import { createSignal, For, Show, useContext } from "solid-js";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatTimeMs } from "../../lib/reactive/format.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { AccessFocusContext, type AccessFocus } from "./access-focus.ts";
import { deviceCount, deviceIcon, expiryText, roleTitle, usedText } from "./access-format.ts";
import type { AccessParams } from "./access-location.ts";
import { memberTarget, type AccessModel } from "./access-model.ts";
import { AccessRow, Glyph, PageLink, PersonGlyph, Section } from "./access-parts.tsx";
import { roleText } from "./access-text.ts";
import type { DeviceReview, PendingDevice } from "./device-request.ts";
import { memberName } from "./people-format.ts";

export function ShareAddress(props: { hostname: string }) {
  const address = () => `https://${props.hostname}`;
  const canShare = typeof navigator.share === "function";
  const [outcome, setOutcome] = createSignal<"copied" | "copyFailed">();
  const reset = createTimeout(() => setOutcome(undefined));
  const share = async () => {
    if (canShare) {
      try {
        await navigator.share({ url: address() });
        return;
      } catch (failure) {
        if (failure instanceof DOMException && failure.name === "AbortError") {
          return;
        }
      }
    }
    setOutcome((await copyToClipboard(address())) ? "copied" : "copyFailed");
    reset.schedule(2500);
  };
  return (
    <button
      type="button"
      class="btn access-share"
      aria-label={roleText(outcome() ?? (canShare ? "share" : "copyAddress"))}
      onClick={() => void share()}
    >
      <span role="status">{roleText(outcome() ?? (canShare ? "share" : "copyAddress"))}</span>
    </button>
  );
}

export function AddressStatus(props: { hostname?: string; reachable: boolean; role?: string }) {
  return (
    <div class="access-status">
      <div class="access-status__text">
        <span class={["access-status__state", { "access-status__state--off": !props.reachable }]}>
          {roleText(props.reachable ? "on" : "notReachable")}
        </span>
        <span class="access-status__address" dir="ltr">
          {props.hostname}
        </span>
        <Show when={props.role}>
          {(role) => (
            <span class="access-status__address">
              {roleText("yourRole", { role: roleTitle(role()) })}
            </span>
          )}
        </Show>
      </div>
      <Show when={props.hostname}>{(hostname) => <ShareAddress hostname={hostname()} />}</Show>
    </div>
  );
}

type Waiting = {
  id: string;
  person?: string;
  title: string;
  detail: string;
  disabled?: boolean;
  opening?: boolean;
  review: () => void;
  mounted?: (row: HTMLElement) => void;
  button?: (element: HTMLElement) => void;
};

export function waitingDeviceRow(
  device: PendingDevice,
  options: {
    own: boolean;
    name?: string;
    review: DeviceReview;
    mounted: (row: HTMLElement) => void;
  },
): Waiting {
  const name = options.name ?? device.accountId ?? "";
  return {
    id: "device",
    person: options.own ? undefined : name,
    title: options.own ? roleText("newDeviceOwn") : roleText("newDeviceMember", { name }),
    detail: roleText("codeExpires", {
      time: formatTimeMs(device.expiresAtMs, { hour: "numeric", minute: "2-digit" }),
    }),
    opening: options.review.opening(),
    review: () => void options.review.start(device.operationId),
    mounted: options.mounted,
  };
}

function waitingFor(page: AccessModel, focus: AccessFocus): Waiting[] {
  const rows: Waiting[] = [];
  const device = page.waitingDevice();
  if (device) {
    const member = page.members().find((row) => row.accountId === device.accountId);
    rows.push(
      waitingDeviceRow(device, {
        own: device.role === "owner" || !page.owner(),
        name: member && memberName(member),
        review: page.deviceReview,
        mounted: page.waitingRow,
      }),
    );
  }
  for (const invite of page.invites()) {
    if (!invite.pending) {
      continue;
    }
    if (invite.kind === "node") {
      rows.push({
        id: invite.inviteId,
        title: invite.label,
        detail: roleText("wantsToRunTools"),
        disabled: page.disabled(),
        review: () => page.reviewComputer(invite.inviteId),
      });
      continue;
    }
    const params = { request: `member:${invite.inviteId}` };
    rows.push({
      id: invite.inviteId,
      person: invite.label,
      title: invite.label,
      detail: roleText("wantsToJoin", { device: memberTarget(invite.pending)?.label ?? "" }),
      disabled: page.disabled(),
      review: () => page.go(params),
      button: (element) => focus.row(JSON.stringify(params), element),
    });
  }
  return rows;
}

export function WaitingRows(props: { rows: Waiting[] }) {
  return (
    <div class="access-waiting" aria-live="polite">
      <Show when={props.rows.length}>
        <Section title={roleText("waiting")}>
          <ul class="settings-group access-list access-list--waiting">
            <For each={props.rows} keyed={(row) => row.id}>
              {(row) => (
                <li class="settings-row access-row" ref={(element) => row().mounted?.(element)}>
                  <Show when={row().person} fallback={<Glyph name="monitorSmartphone" />}>
                    {(person) => <PersonGlyph name={person()} />}
                  </Show>
                  <span class="settings-row__text">
                    <span class="settings-row__title">{row().title}</span>
                    <span class="settings-row__desc">{row().detail}</span>
                  </span>
                  <button
                    type="button"
                    class="btn primary"
                    ref={(element) => row().button?.(element)}
                    aria-label={roleText("reviewLabel", { title: row().title })}
                    disabled={row().disabled}
                    aria-disabled={row().opening ? "true" : undefined}
                    onClick={() => row().review()}
                  >
                    {roleText("review")}
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Section>
      </Show>
    </div>
  );
}

export function DeviceRows(props: {
  page: AccessModel;
  member?: string;
  selected?: AccessParams;
  preview?: boolean;
  exceptCurrent?: boolean;
}) {
  const devices = () =>
    (props.member
      ? (props.page.members().find((row) => row.accountId === props.member)?.devices ?? [])
      : props.page.ownDevices()
    ).filter((device) => !props.exceptCurrent || !device.current);
  return (
    <ul class="settings-group access-list">
      <For
        each={devices()}
        keyed={(device) => device.peerKey}
        fallback={
          <li class="access-list__empty">
            {roleText(props.exceptCurrent ? "noOtherDevices" : "noDevices")}
          </li>
        }
      >
        {(device) => (
          <AccessRow
            page={props.page}
            params={{ member: props.member, device: device().peerKey }}
            selected={
              props.selected?.device === device().peerKey && props.selected.member === props.member
            }
            preview={props.preview}
            icon={<Glyph name={deviceIcon(device().label)} />}
            title={device().label}
            detail={usedText(device(), props.page.now())}
            badge={device().current ? roleText("currentDevice") : undefined}
          />
        )}
      </For>
    </ul>
  );
}

export function AccessList(props: {
  page: AccessModel;
  selected?: AccessParams;
  preview?: boolean;
}) {
  const focus = useContext(AccessFocusContext);
  const selected = () => props.selected ?? {};
  const openInvites = () => props.page.invites().filter((invite) => !invite.pending);
  const people = () => openInvites().filter((invite) => invite.kind === "member");
  const computerInvites = () => openInvites().filter((invite) => invite.kind === "node");
  const help = () => ["help", "lost", "kit-used", "unknown"].includes(selected().view ?? "");
  const hasKit = () => props.page.owner() || props.page.self()?.recoveryKit === true;
  return (
    <>
      <WaitingRows rows={waitingFor(props.page, focus)} />
      <Section
        title={roleText("yourDevices")}
        action={
          <PageLink
            page={props.page}
            params={{ view: "add" }}
            class="access-section__action"
            label={roleText("addDevice")}
          >
            {roleText("add")}
          </PageLink>
        }
      >
        <DeviceRows page={props.page} selected={selected()} preview={props.preview} />
      </Section>
      <Show when={props.page.owner()}>
        <Section
          title={roleText("people")}
          action={
            <PageLink
              page={props.page}
              params={{ view: "invite" }}
              class="access-section__action"
              label={roleText("inviteSomeone")}
            >
              {roleText("invite")}
            </PageLink>
          }
        >
          <ul class="settings-group access-list">
            <For each={props.page.members()} keyed={(member) => member.accountId}>
              {(member) => (
                <AccessRow
                  page={props.page}
                  params={{ member: member().accountId }}
                  selected={selected().member === member().accountId}
                  icon={<PersonGlyph name={memberName(member())} />}
                  title={memberName(member())}
                  problem={member().roleDefined === false}
                  detail={[
                    member().roleDefined === false ? roleText("blocked") : roleTitle(member().role),
                    deviceCount(member().peerKeys.length),
                  ].join(" · ")}
                />
              )}
            </For>
            <For each={people()} keyed={(invite) => invite.inviteId}>
              {(invite) => (
                <AccessRow
                  page={props.page}
                  params={{ invite: invite().inviteId }}
                  selected={selected().invite === invite().inviteId}
                  icon={<PersonGlyph name={invite().label} invited />}
                  title={invite().label}
                  detail={`${roleText("invited")} · ${expiryText(invite().expiresAtMs, props.page.now())}`}
                />
              )}
            </For>
            <Show when={!props.page.members().length && !people().length}>
              <li class="access-list__empty">{roleText("nobodyElse")}</li>
            </Show>
          </ul>
        </Section>
        <Show when={props.page.computers().length || computerInvites().length}>
          <Section title={roleText("computers")}>
            <ul class="settings-group access-list">
              <For each={props.page.computers()} keyed={(node) => node.peerKey}>
                {(node) => (
                  <AccessRow
                    page={props.page}
                    params={{ node: node().peerKey }}
                    selected={selected().node === node().peerKey}
                    icon={<Glyph name="server" />}
                    title={node().label}
                    detail={node().description.platform}
                  />
                )}
              </For>
              <For each={computerInvites()} keyed={(invite) => invite.inviteId}>
                {(invite) => (
                  <AccessRow
                    page={props.page}
                    params={{ invite: invite().inviteId }}
                    selected={selected().invite === invite().inviteId}
                    icon={<Glyph name="server" />}
                    title={invite().label}
                    detail={roleText("waitingToConnect")}
                  />
                )}
              </For>
            </ul>
          </Section>
        </Show>
      </Show>
      <Section>
        <ul class="settings-group access-list">
          <AccessRow
            page={props.page}
            params={{ view: "kit" }}
            selected={selected().view === "kit"}
            icon={<Glyph name="key" />}
            title={roleText("recoveryKit")}
            detail={roleText(hasKit() ? "kitRow" : "kitRowNone")}
          />
          <AccessRow
            page={props.page}
            params={{ view: "help" }}
            selected={help()}
            icon={<Glyph name="circleQuestionMark" />}
            title={roleText("help")}
            detail={roleText(hasKit() ? "helpRow" : "helpRowNoKit")}
          />
        </ul>
      </Section>
    </>
  );
}
