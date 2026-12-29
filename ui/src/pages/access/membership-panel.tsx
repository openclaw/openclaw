import { createMemo, createSignal, Match, onSettled, Show, Switch } from "solid-js";
import { DEFAULT_NODE_INVITE_LIFETIME_SECONDS } from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { openMemberKit } from "../../lib/openclaw-id/member-kit.ts";
import { changeMembership, type Membership } from "../../lib/openclaw-id/membership.ts";
import { isNativeMembershipDashboard } from "../../lib/openclaw-id/signed-membership.ts";
import { focusProgrammatically } from "../../lib/programmatic-focus.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import {
  AddDevice,
  ComputerDetail,
  ComputerJoinDetail,
  DeviceDetail,
  Gone,
  InviteDetail,
  JoinDetail,
  KitDetail,
  PersonDetail,
} from "./access-details.tsx";
import { AccessFocusContext, trackFocus } from "./access-focus.ts";
import { HelpMenu, LostDevice, StolenKit, UnknownDevice } from "./access-help.tsx";
import type { AccessHost } from "./access-host.ts";
import { InviteScreen } from "./access-invite.tsx";
import { AccessList, AddressStatus } from "./access-list.tsx";
import type { AccessParams } from "./access-location.ts";
import { devicesOf, membersOf, nodesOf, type AccessModel } from "./access-model.ts";
import { accessParent } from "./access-params.ts";
import { CheckRunningLink, PageLink } from "./access-parts.tsx";
import { roleText } from "./access-text.ts";
import type { DeviceReview, PendingDevice } from "./device-request.ts";
import type { CreatedInvite } from "./invites.ts";
import { buildNodeJoinCommands } from "./node-commands.ts";
import { NodeJoinDialog } from "./node-section.tsx";
import { peopleError, type PeopleError } from "./people-error.ts";
import { memberName } from "./people-format.ts";
import type { PeopleMotion } from "./people-motion.ts";
import { OperationError } from "./people-operation-error.tsx";
import type { SandboxSetup } from "./sandbox-role-notice.tsx";

function Detail(props: { page: AccessModel; params: AccessParams }) {
  const member = () =>
    props.page.owner()
      ? props.page.members().find((row) => row.accountId === props.params.member)
      : undefined;
  const device = () =>
    (props.page.owner() && props.params.member
      ? (member()?.devices ?? [])
      : props.page.ownDevices()
    ).find((row) => row.peerKey === props.params.device);
  const invite = () =>
    props.page.invites().find((row) => row.inviteId === props.params.invite && !row.pending);
  const joining = () =>
    props.page
      .invites()
      .find((row) => row.pending && props.params.request === `${row.kind}:${row.inviteId}`);
  const computer = () =>
    props.page.inventory().nodes.some((row) => row.peerKey === props.params.node)
      ? nodesOf(props.page.inventory()).nodes?.find((row) => row.peerKey === props.params.node)
      : undefined;
  return (
    <Switch fallback={<Gone message={roleText("ownerOnly")} />}>
      <Match when={props.params.device}>
        <Show when={device()} fallback={<Gone message={roleText("deviceGone")} />}>
          {(row) => <DeviceDetail page={props.page} device={row()} member={member()} />}
        </Show>
      </Match>
      <Match when={props.params.member && props.page.owner()}>
        <Show when={member()} fallback={<Gone message={roleText("personGone")} />}>
          {(row) => <PersonDetail page={props.page} member={row()} />}
        </Show>
      </Match>
      <Match when={props.params.request}>
        <Show when={joining()} fallback={<Gone message={roleText("requestGone")} />}>
          {(row) => (
            <Show
              when={row().kind === "member"}
              fallback={
                <ComputerJoinDetail
                  page={props.page}
                  inviteId={row().inviteId}
                  label={row().label}
                />
              }
            >
              <JoinDetail page={props.page} invite={row()} />
            </Show>
          )}
        </Show>
      </Match>
      <Match when={props.params.invite}>
        <Show when={invite()} fallback={<Gone message={roleText("inviteGone")} />}>
          {(row) => <InviteDetail page={props.page} invite={row()} />}
        </Show>
      </Match>
      <Match when={props.params.node}>
        <Show when={computer()} fallback={<Gone message={roleText("computerGone")} />}>
          {(row) => <ComputerDetail page={props.page} node={row()} />}
        </Show>
      </Match>
      <Match when={props.params.view === "add"}>
        <AddDevice page={props.page} />
      </Match>
      <Match when={props.params.view === "invite" && props.page.owner()}>
        <InviteScreen page={props.page} />
      </Match>
      <Match when={props.params.view === "kit"}>
        <KitDetail page={props.page} />
      </Match>
      <Match when={props.params.view === "help"}>
        <HelpMenu page={props.page} />
      </Match>
      <Match when={props.params.view === "lost"}>
        <LostDevice page={props.page} />
      </Match>
      <Match when={props.params.view === "kit-used"}>
        <StolenKit page={props.page} />
      </Match>
      <Match when={props.params.view === "unknown"}>
        <UnknownDevice page={props.page} />
      </Match>
    </Switch>
  );
}

function backLabel(page: AccessModel, parent: AccessParams) {
  if (parent.view) {
    return roleText("help");
  }
  const member = parent.member
    ? page.members().find((row) => row.accountId === parent.member)
    : undefined;
  return member ? memberName(member) : roleText("title");
}

export function MembershipPanel(props: {
  inventory: Membership;
  waitingDevice?: PendingDevice;
  deviceReview: DeviceReview;
  waitingRow: (row: HTMLElement) => void;
  listRef: (list: HTMLElement) => void;
  read: number;
  readsStarted: () => number;
  reachable: boolean;
  local: boolean;
  host: AccessHost;
  params?: AccessParams;
  motion: PeopleMotion;
  sandboxSetup: SandboxSetup;
  refresh: () => Promise<void> | undefined;
}) {
  const [busy, setBusy] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  const [created, setCreated] = createSignal<{
    invite: CreatedInvite;
    connection?: number;
    reads: number;
  }>();
  createTimeout(
    () => {
      setNow(Date.now());
      void props.refresh();
    },
    () => {
      const next = [
        ...props.inventory.invites.map((invite) => invite.expiresAtMs),
        (created()?.invite.expiresAt ?? 0) * 1000,
      ]
        .filter((expires) => expires > now())
        .toSorted((a, b) => a - b)[0];
      return next === undefined ? undefined : Math.max(0, next - Date.now());
    },
  );
  const [error, setError] = createSignal<PeopleError>();
  const [notice, setNotice] = createSignal("");
  const [checkRunning, setCheckRunning] = createSignal(false);
  const [computerDialog, setComputerDialog] = createSignal<string>();
  let active = false;
  let disposed = false;
  let stopKit: (() => void) | undefined;
  onSettled(() => () => {
    disposed = true;
    stopKit?.();
  });
  const owner = () => props.inventory.role === "owner";
  const members = createMemo(() => membersOf(props.inventory));
  const ownDevices = createMemo(() =>
    owner()
      ? devicesOf(props.inventory.ownerDevices ?? [], props.inventory.currentPeerKey)
      : (members()[0]?.devices ?? []),
  );
  const invites = createMemo(() =>
    owner() ? props.inventory.invites.filter((invite) => invite.expiresAtMs > now()) : [],
  );
  const nodes = createMemo(() => nodesOf({ ...props.inventory, invites: invites() }));
  const disabled = () =>
    busy() || !props.host.connection.connected || (owner() && !props.host.connection.canAdmin);

  let list: HTMLElement | undefined;
  let detail: HTMLElement | undefined;
  let heading: HTMLElement | undefined;
  let messages: HTMLElement | undefined;
  let outcome: HTMLElement | undefined;
  let listScroll = 0;
  const rows = new Map<string, HTMLElement>();
  const scroller = () => list?.closest(".content");
  const explicit = createMemo(() => {
    const params = props.params ?? {};
    return accessParent(params) ? JSON.stringify(params) : "";
  });
  const shown = createMemo(() => {
    if (explicit()) {
      return explicit();
    }
    const device = ownDevices().find((row) => row.current) ?? ownDevices()[0];
    return JSON.stringify(device ? { device: device.peerKey } : {});
  });
  const shownParams = () => {
    // SAFETY: shown only holds AccessParams serialized by the memos above.
    return JSON.parse(shown()) as AccessParams;
  };
  const parent = () => accessParent(props.params ?? {});
  let left = "";
  createPendingFocus(explicit, {
    requested: (next, previous) => {
      left = previous ?? "";
      return previous !== undefined && next !== previous;
    },
    focus: (next) => {
      const listVisible = list?.checkVisibility() ?? false;
      if (next && (!listVisible || document.activeElement === document.body)) {
        if (!listVisible) {
          scroller()?.scrollTo({ top: 0 });
        }
        if (heading?.isConnected) {
          focusProgrammatically(heading, { preventScroll: true });
        }
      } else if (
        !next &&
        !detail?.checkVisibility() &&
        !messages?.contains(document.activeElement)
      ) {
        scroller()?.scrollTo({ top: listScroll });
        const row = rows.get(left);
        const target =
          row?.isConnected && !row.matches(":disabled")
            ? row
            : list?.closest<HTMLElement>(".ocid-access");
        if (target) {
          focusProgrammatically(target, { preventScroll: true });
        }
      }
    },
  });

  const followOutcome = (from: string, mayFocus: () => boolean) => {
    if (explicit() !== from) {
      return;
    }
    onSettled(() => {
      if (outcome?.isConnected && mayFocus()) {
        focusProgrammatically(outcome);
      }
    });
  };

  const run: AccessModel["run"] = async (action, options = {}) => {
    if (active || disposed || disabled() || props.host.signal.aborted) {
      return undefined;
    }
    active = true;
    const focusAtEnd = trackFocus();
    setBusy(true);
    setNotice("");
    setError(undefined);
    const from = explicit();
    const current = props.host.connection;
    const { client, revision } = current;
    const valid = () =>
      !disposed &&
      !props.host.signal.aborted &&
      props.host.connection.connected &&
      props.host.connection.client === client &&
      props.host.connection.revision === revision;
    let result: Awaited<ReturnType<typeof action>> | undefined;
    try {
      const value = await action(props.host.bindRequest(), props.inventory);
      result = value;
      if (valid()) {
        const mayFocus = focusAtEnd();
        followOutcome(from, mayFocus);
        options.done?.(value, mayFocus);
      }
    } catch (failure) {
      if (valid()) {
        followOutcome(from, focusAtEnd());
        setError(peopleError(failure, options.approval ? "approve" : "update", props.host.redact));
        if (explicit() === from) {
          onSettled(() => messages?.scrollIntoView?.({ block: "nearest" }));
        }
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
  const getKit = () => {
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
      void run(
        () => changeMembership(gateway, snapshot, { action: "setRecoveryKey", recoveryKey }),
        {
          done: () => {
            setCheckRunning(false);
            setNotice(roleText("kitRegistered"));
          },
        },
      );
    };
    stopKit = openMemberKit(snapshot, onRegistration);
    if (!stopKit) {
      setError({ message: roleText("kitPopup"), diagnostic: "" });
    }
  };
  const usableInvite = createMemo<CreatedInvite | undefined>((previous) => {
    const made = created();
    const usable =
      made &&
      made.connection === props.host.connection.revision &&
      made.invite.expiresAt * 1000 > now() &&
      (props.read <= made.reads ||
        invites().some((invite) => invite.inviteId === made.invite.inviteId));
    if (
      previous &&
      !usable &&
      props.params?.view === "invite" &&
      detail?.contains(document.activeElement)
    ) {
      list?.closest<HTMLElement>(".ocid-access")?.focus({ preventScroll: true });
    }
    return usable ? made.invite : undefined;
  });
  const page: AccessModel = {
    get host() {
      return props.host;
    },
    get motion() {
      return props.motion;
    },
    get sandboxSetup() {
      return props.sandboxSetup;
    },
    nativeDashboard: isNativeMembershipDashboard(),
    inventory: () => props.inventory,
    owner,
    local: () => props.local,
    members,
    self: () => (owner() ? undefined : members()[0]),
    ownDevices,
    computers: () =>
      (nodes().nodes ?? []).filter(
        (node) => !ownDevices().some((device) => device.peerKey === node.parentPeerKey),
      ),
    toolsOf: (peerKey) => nodes().nodes?.find((node) => node.parentPeerKey === peerKey),
    invites,
    createdInvite: usableInvite,
    setCreatedInvite: (invite) => {
      setCreated(
        invite
          ? {
              invite,
              connection: props.host.connection.revision,
              reads: props.readsStarted(),
            }
          : undefined,
      );
    },
    waitingDevice: () => props.waitingDevice,
    waitingRow: (row) => props.waitingRow(row),
    roles: () => props.inventory.roles ?? [],
    now,
    disabled,
    busy,
    version: () => `${props.inventory.revision}:${props.inventory.digest}`,
    go: (params, options) => {
      if (!explicit()) {
        listScroll = scroller()?.scrollTop ?? 0;
      }
      setNotice("");
      setError(undefined);
      props.deviceReview.clear();
      props.host.navigate(params, options);
    },
    run,
    apply: (change, { notice: message, checkRunning: mayRun = false, leaveTo }) => {
      const from = explicit();
      void run((gateway, inventory) => changeMembership(gateway, inventory, change), {
        approval: change.action === "approve",
        done: () => {
          if (leaveTo && explicit() === from) {
            page.go(leaveTo, { replace: true });
          }
          if ("inviteId" in change && change.inviteId === created()?.invite.inviteId) {
            setCreated(undefined);
          }
          setNotice(message);
          setCheckRunning(mayRun);
        },
      });
    },
    getKit,
    get deviceReview() {
      return props.deviceReview;
    },
    addComputer: () => setComputerDialog("new"),
    reviewComputer: setComputerDialog,
  };
  return (
    <AccessFocusContext
      value={{
        heading: (element) => {
          heading = element;
        },
        row: () => {},
      }}
    >
      <div class={["access-page", { "access-page--detail": Boolean(explicit()) }]}>
        <header class="access-page__header">
          <h1 class="plugin-page-title">{roleText("title")}</h1>
          <AddressStatus
            hostname={props.inventory.hostname}
            reachable={props.reachable}
            role={owner() ? undefined : members()[0]?.role}
          />
        </header>
        <div class="access-page__messages" ref={(element) => (messages = element)}>
          <Show when={error()}>
            {(failure) => (
              <div tabindex="-1" ref={(element) => (outcome = element)}>
                <OperationError error={failure()} page />
              </div>
            )}
          </Show>
          <Show when={props.deviceReview.failed()}>
            <OperationError
              error={{ message: roleText("deviceRequestFailed"), diagnostic: "" }}
              page
            />
          </Show>
          <Show when={notice()}>
            <p
              role="status"
              class="callout success"
              tabindex="-1"
              ref={(element) => (outcome = element)}
            >
              {notice()}
              <Show when={checkRunning()}>
                {" "}
                <CheckRunningLink />
              </Show>
            </p>
          </Show>
        </div>
        <div
          class="access-page__list"
          ref={(element) => {
            list = element;
            props.listRef(element);
          }}
        >
          <AccessFocusContext
            value={{
              heading: () => {},
              row: (key, element) => {
                rows.set(key, element);
              },
            }}
          >
            <AccessList page={page} selected={shownParams()} preview={!explicit()} />
          </AccessFocusContext>
        </div>
        <div class="access-page__detail" ref={(element) => (detail = element)}>
          <Show when={parent()}>
            {(target) => (
              <PageLink
                page={page}
                params={target()}
                class={[
                  "access-back",
                  { "access-back--nested": Boolean(target().member || target().view) },
                ]}
              >
                <Icon name="chevronLeft" />
                {backLabel(page, target())}
              </PageLink>
            )}
          </Show>
          <Show
            when={shown() !== "{}"}
            fallback={<p class="access-empty">{roleText("pickOne")}</p>}
          >
            <Show keyed when={shown()}>
              <article class="access-detail">
                <Detail page={page} params={shownParams()} />
              </article>
            </Show>
          </Show>
        </div>
        <NodeJoinDialog
          link={nodes()}
          selected={computerDialog()}
          onSelect={setComputerDialog}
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
          onDecide={(invite, approve) =>
            run(
              (gateway, inventory) =>
                changeMembership(
                  gateway,
                  inventory,
                  approve
                    ? {
                        action: "approve",
                        inviteId: invite.inviteId,
                        code: invite.pending!.verificationCode,
                      }
                    : { action: "deny", inviteId: invite.inviteId },
                ),
              { approval: approve },
            )
          }
        />
      </div>
    </AccessFocusContext>
  );
}
