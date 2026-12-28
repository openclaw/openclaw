import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, createSignal, latest, onSettled, Show } from "solid-js";
import {
  fingerprint,
  type IrohEndpointKey,
  type MemberRole,
  type PublicKeyText,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import { SettingsLoadingSkeleton } from "../../components/solid/settings-ui.tsx";
import { accessPageView, type RequestView } from "../../lib/openclaw-id/access-page-view.ts";
import {
  readMembership,
  usesMembership,
  type Membership,
} from "../../lib/openclaw-id/membership.ts";
import { createLayoutMeasurement } from "../../lib/reactive/layout-measurement.ts";
import { useVisiblePoll } from "../../lib/reactive/visible-poll.ts";
import { sessionTitleFrom } from "./access-format.ts";
import type { AccessHost, AccessRequest } from "./access-host.ts";
import { AddressStatus, WaitingRows, waitingDeviceRow } from "./access-list.tsx";
import { accessPageBack, type AccessParams } from "./access-location.ts";
import { accessParent } from "./access-params.ts";
import { roleText } from "./access-text.ts";
import type { QuickjsSwitch } from "./code-mode-role-notice.tsx";
import { quickjsExecutorPatch } from "./code-mode-switch.ts";
import { createDeviceReview, readPendingDevice, type PendingDevice } from "./device-request.ts";
import { InviteForm } from "./invite-form.tsx";
import {
  createInvite,
  decideInvite,
  removeMember,
  RoleClassificationChangedError,
} from "./invites.ts";
import { MembershipPanel } from "./membership-panel.tsx";
import { NodeSection } from "./node-section.tsx";
import { createNodeInvite, decideNodeInvite, removeNode } from "./nodes.ts";
import { signMembershipChange, thisOwnerDevice } from "./owner-signing.ts";
import {
  peopleError,
  type PeopleError,
  type PeopleErrorAction,
  type PeopleOperationError,
} from "./people-error.ts";
import { memberName, removalNote, roleName } from "./people-format.ts";
import { createPeopleMotion } from "./people-motion.ts";
import { OperationError } from "./people-operation-error.tsx";
import { observePeople } from "./people-refresh.ts";
import { guestCodeModeAgents, switchableQuickjsAgents } from "./people-roles.ts";
import { Members, PendingRequests, type RemovedMemberNotice } from "./people-sections.tsx";
import { RecoveryUses } from "./recovery-uses.tsx";
import type { SandboxSetup } from "./sandbox-role-notice.tsx";
import { askAgentToSetUpSandbox } from "./sandbox-setup.ts";
import type {
  Invite,
  Link,
  Member,
  MemberDevice,
  RemovalSummary,
  Role,
  StatusResult,
} from "./types.ts";

async function pendingFingerprints(invites: Invite[]): Promise<ReadonlyMap<string, string>> {
  const keys = invites.flatMap((invite) => (invite.pending ? [invite.pending.devicePub] : []));
  const entries = await Promise.all(
    keys.map(async (key) => {
      try {
        // SAFETY: fingerprint rejects a malformed key, which the catch below drops.
        return [key, await fingerprint(key as PublicKeyText)] as const;
      } catch {
        return undefined;
      }
    }),
  );
  return new Map(entries.filter((entry) => entry !== undefined));
}

function memberRole(status: StatusResult): string {
  return status.connection?.kind === "member" ? status.connection.role : "";
}

function viewerOf(status: StatusResult): "owner" | "member" {
  return status.connection?.kind === "member" ? "member" : "owner";
}

function isReachable(status: StatusResult): boolean {
  return (
    status.channel === "tunnel" ||
    !status.status.tunnel ||
    (status.status.tunnel.state === "running" && status.status.tunnel.relayOnline !== false)
  );
}

const MEMBER_REFRESH_MS = 10_000;
const PENDING_RETRY_MS = 5_000;

export function PeoplePage(props: { host: AccessHost; params?: AccessParams }) {
  const host = () => props.host;
  const motion = createPeopleMotion();
  const [state, setState] = createSignal<(StatusResult & { inventory?: Membership }) | null>(null);
  const [pendingDevice, setPendingDevice] = createSignal<PendingDevice | null>(null);
  const [ownDevicePub, setOwnDevicePub] = createSignal<string | null>(null);
  const [fingerprints, setFingerprints] = createSignal<ReadonlyMap<string, string>>(new Map());
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [busy, setBusy] = createSignal(false);
  const [creatingInvite, setCreatingInvite] = createSignal(false);
  const [error, setError] = createSignal<PeopleOperationError | null>(null);
  const [notice, setNotice] = createSignal<RemovedMemberNotice | null>(null);
  const [readError, setReadError] = createSignal<PeopleError | null>(null);
  let observer: ReturnType<typeof observePeople> | undefined;
  let disposed = false;
  let pendingLookups = 0;
  let pendingShown = 0;
  let pendingFailure = 0;
  let checksDevices = false;
  let page: HTMLElement | undefined;
  let pendingRow: HTMLElement | undefined;
  let requestList: HTMLElement | undefined;
  const [pendingFailed, setPendingFailed] = createSignal(false);
  const [v2Status, setV2Status] = createSignal<StatusResult | null>(null);
  const viewer = () => v2Status() && viewerOf(v2Status()!);
  const actionsInFlight = new Set<"invite" | "update">();
  let refreshedError: PeopleOperationError | null = null;

  const waitingDevice = createMemo<{ device: PendingDevice; listed: boolean } | null>(
    (previous) => {
      const device = viewer() ? pendingDevice() : null;
      const next = device ? { device, listed: Boolean(state()?.inventory) } : null;
      if (next?.listed !== previous?.listed && pendingRow?.contains(document.activeElement)) {
        page?.focus({ preventScroll: true });
      }
      return next;
    },
  );

  // Separate from the inventory, so neither waits for the other. Later answers win.
  const checkPendingDevice = async () => {
    const lookup = ++pendingLookups;
    try {
      const device = await readPendingDevice(host().bindRequest());
      if (!disposed && lookup > pendingShown) {
        pendingShown = lookup;
        setPendingDevice(device);
        if (lookup > pendingFailure) {
          setPendingFailed(false);
        }
      }
    } catch {
      // A failed check says nothing about the request, so what is shown stays until one succeeds.
      if (!disposed && lookup > pendingShown) {
        pendingFailure = Math.max(pendingFailure, lookup);
        setPendingFailed(true);
      }
    }
  };
  const requestRows = new Map<string, HTMLElement>();
  const seenRequests = new Set<string>();
  const requestRow = (request: string, row: HTMLElement) => requestRows.set(request, row);
  const rowView = (request: string): RequestView => {
    const row = requestRows.get(request);
    if (!row?.isConnected) {
      return "loading";
    }
    const { top, bottom } = row.getBoundingClientRect();
    if (top >= 0 && bottom <= window.innerHeight) {
      seenRequests.add(request);
    }
    return seenRequests.has(request) ? "shown" : "hidden";
  };
  const requestView = (search: string): RequestView => {
    const current = latest(state);
    if (!current) {
      return latest(readError) ? "hidden" : "loading";
    }
    const wanted = new URLSearchParams(search).get("request") ?? "";
    const { member, device, request: opened } = props.params ?? {};
    const inventory = current.inventory;
    const inView = inventory
      ? requestList?.checkVisibility() || (!member && !device && opened === wanted)
      : current.owner && !member && (!opened || opened === wanted);
    if (!inView) {
      return "hidden";
    }
    const listed = inventory
      ? inventory.role === "owner" &&
        inventory.invites.some(
          (invite) =>
            invite.pending &&
            invite.expiresAtMs > Date.now() &&
            `${invite.kind}:${invite.inviteId}` === wanted,
        )
      : pendingMembers().some((invite) => `member:${invite.inviteId}` === wanted) ||
        (latest(ownDevicePub) &&
          current.link.nodeInvites?.some(
            (invite) => invite.status === "pending" && `node:${invite.inviteId}` === wanted,
          ));
    if (listed) {
      return opened === wanted ? "shown" : rowView(wanted);
    }
    return observer?.refreshing && !latest(readError) ? "loading" : "hidden";
  };
  onSettled(() => {
    const go = () => host().navigate(accessParent(props.params ?? {}) ?? {}, { replace: true });
    accessPageBack.go = go;
    const leave = accessPageView.publish({ requestView });
    return () => {
      leave();
      if (accessPageBack.go === go) {
        accessPageBack.go = undefined;
      }
    };
  });
  createLayoutMeasurement(
    () => [state(), readError(), props.params],
    () => accessPageView.changed(),
    { targets: () => [page, requestList].filter((element) => element !== undefined) },
  );

  const refreshMembership = () => {
    void checkPendingDevice();
    return observer?.refresh();
  };

  const review = createDeviceReview({
    open: (operationId) => host().reviewDevice(operationId),
    refresh: () => void refreshMembership(),
    home: () => page,
  });

  const clearPage = () => {
    if (page?.contains(document.activeElement)) {
      page.focus({ preventScroll: true });
    }
    setState(null);
  };

  const stopV2 = () => {
    setV2Status(null);
    setPendingDevice(null);
    setPendingFailed(false);
    pendingShown = pendingLookups;
    checksDevices = false;
  };

  const retry = () => {
    setReadError(null);
    page?.focus({ preventScroll: true });
    void (checksDevices ? refreshMembership() : observer?.refresh());
  };

  const read = async (isCurrent: () => boolean) => {
    try {
      const gateway = host().bindRequest();
      const summary = await gateway<StatusResult>("openclawId.status", {});
      if (!isCurrent()) {
        return;
      }
      if (
        summary.status.state === "on" &&
        usesMembership(summary.link) &&
        (summary.owner ||
          summary.channel === "local_operator" ||
          summary.connection?.kind === "member" ||
          summary.connection?.kind === "owner")
      ) {
        setV2Status(summary);
        if (state() && !state()?.inventory) {
          clearPage();
        }
        if (!checksDevices) {
          checksDevices = true;
          void checkPendingDevice();
        }
        const inventory = await readMembership(
          gateway,
          summary.link,
          summary.connection?.kind === "member" ? (summary.connection.accountId ?? "") : undefined,
        );
        if (isCurrent()) {
          setState({ ...summary, inventory });
          setReadError(null);
        }
        return;
      }
      if (checksDevices) {
        stopV2();
        clearPage();
      }
      const next =
        summary.owner && summary.link.linked && !usesMembership(summary.link)
          ? {
              ...summary,
              link: (await gateway<{ link: Link }>("openclawId.people", {})).link,
            }
          : summary;
      const [own, nextFingerprints] = await Promise.all([
        thisOwnerDevice(next.link).catch(() => undefined),
        pendingFingerprints(next.link.invites ?? []),
      ]);
      if (!isCurrent()) {
        return;
      }
      host().agents.loadIdentities(
        guestCodeModeAgents(next.link.roles ?? []).map((agent) => agent.agentId),
      );
      await motion.leaveRequests(
        new Set(
          (next.link.invites ?? [])
            .filter((invite) => invite.status === "pending")
            .map((invite) => invite.inviteId),
        ),
      );
      if (!isCurrent()) {
        return;
      }
      motion.update(() => {
        setOwnDevicePub(own?.devicePub ?? null);
        setFingerprints(nextFingerprints);
        setNowMs(Date.now());
        setState(next);
        setReadError(null);
        if (refreshedError) {
          const previousError = refreshedError;
          refreshedError = null;
          setError((current) => (current === previousError ? null : current));
        }
      });
    } catch (failure) {
      if (isCurrent()) {
        const failureView = peopleError(failure, "load", host().redact);
        motion.update(() => setReadError(failureView));
      }
    }
  };

  onSettled(() => {
    observer = observePeople(
      host(),
      read,
      () => {
        setState(null);
        stopV2();
        setError(null);
        setNotice(null);
        setReadError(null);
      },
      accessPageView.changed,
    );
    const stopRequests = host().onEvent("openclawId.people.changed", (payload) => {
      if (checksDevices && asNullableRecord(payload)?.activityOnly !== true) {
        void checkPendingDevice();
      }
    });
    return () => {
      disposed = true;
      stopRequests();
      observer?.dispose();
    };
  });

  // The Gateway tells only owners when people or requests change.
  useVisiblePoll(MEMBER_REFRESH_MS, () => void refreshMembership(), {
    enabled: () => {
      const status = latest(v2Status);
      return status !== null && viewerOf(status) === "member";
    },
  });

  useVisiblePoll(PENDING_RETRY_MS, () => void checkPendingDevice(), {
    enabled: () => latest(pendingFailed),
  });

  const run = async <T,>(
    target: PeopleOperationError["target"],
    action: (link: Link, gateway: AccessRequest) => Promise<T>,
    kind: PeopleErrorAction = "update",
  ): Promise<T | undefined> => {
    const operation = target === "invite" ? "invite" : "update";
    const setPending = operation === "invite" ? setCreatingInvite : setBusy;
    if (
      disposed ||
      !state()?.link ||
      actionsInFlight.has(operation) ||
      !host().connection.connected
    ) {
      return undefined;
    }
    actionsInFlight.add(operation);
    setPending(true);
    motion.update(() => {
      setError(null);
      setNotice(null);
    });
    try {
      const gateway = host().bindRequest();
      const { link } = await gateway<{ link: Link }>("openclawId.people", {});
      if (disposed || !host().connection.connected || !host().connection.canAdmin) {
        return undefined;
      }
      return await action(link, gateway);
    } catch (failure) {
      if (!disposed) {
        const failureView = peopleError(failure, kind, host().redact);
        motion.update(() => setError({ target, ...failureView }));
      }
      if (failure instanceof RoleClassificationChangedError) {
        throw failure;
      }
      return undefined;
    } finally {
      actionsInFlight.delete(operation);
      if (!disposed) {
        await observer?.refresh();
        if (!disposed) {
          setPending(false);
        }
      }
    }
  };

  const remove = (member: Member) => {
    const index = Math.max(
      0,
      state()?.link.members?.findIndex((row) => row.accountId === member.accountId) ?? 0,
    );
    void run(`member:${member.accountId}`, async (link, gateway) => {
      const removal = await removeMember(gateway, link, member.accountId);
      if (!disposed) {
        motion.update(() =>
          setNotice({
            index,
            message: removalNote(memberName(member), removal),
          }),
        );
      }
    });
  };

  const removeDevice = (member: Member, device: MemberDevice) => {
    const index = Math.max(
      0,
      state()?.link.members?.findIndex((row) => row.accountId === member.accountId) ?? 0,
    );
    void run(`member:${member.accountId}`, async (link, gateway) => {
      const statement = await signMembershipChange(link, {
        op: "revoke_device",
        // SAFETY: the owner-only People response contains admitted iroh keys.
        peer_key: device.peerKey as IrohEndpointKey,
      });
      const result = await gateway<{ removal?: RemovalSummary | null }>("openclawId.authority", {
        action: "submit",
        statement,
      });
      if (!disposed) {
        motion.update(() =>
          setNotice({ index, message: removalNote(device.label, result.removal ?? null) }),
        );
      }
    });
  };

  const [sandboxStatus, setSandboxStatus] =
    createSignal<ReturnType<SandboxSetup["status"]>>("idle");
  const sandboxSetup: SandboxSetup = {
    status: sandboxStatus,
    ask: (roles) => {
      if (sandboxStatus() === "asking") {
        return;
      }
      setSandboxStatus("asking");
      askAgentToSetUpSandbox(host(), roles).then(
        () => !disposed && setSandboxStatus("asked"),
        () => !disposed && setSandboxStatus("failed"),
      );
    },
    checkAgain: () => {
      setSandboxStatus("idle");
      void observer?.refresh();
    },
  };

  const switchToQuickjs: QuickjsSwitch = async (agentIds) => {
    let roles: Role[];
    try {
      roles = (await host().request<{ link: Link }>("openclawId.people", {})).link.roles ?? [];
    } catch {
      return { saved: false, error: roleText("codeModeSwitchCheckFailed") };
    }
    const switchable = new Set(switchableQuickjsAgents(roles));
    if (disposed || !agentIds.every((agentId) => switchable.has(agentId))) {
      void observer?.refresh();
      const quickjsUnavailable = guestCodeModeAgents(roles).some(
        (agent) => agent.reason === "node_executor" && agent.quickjsUnavailable !== undefined,
      );
      return quickjsUnavailable
        ? { saved: false, error: roleText("codeModeSwitchQuickjsUnavailable"), unavailable: true }
        : { saved: false, error: roleText("codeModeSwitchAgentsChanged") };
    }
    const result = await host().config.patch((base) => {
      const raw = quickjsExecutorPatch(base, agentIds);
      return raw ? { raw } : { error: roleText("codeModeSwitchAgentsChanged") };
    }, "Use QuickJS so invited guests get Code Mode");
    if (result.saved && !disposed) {
      await observer?.refresh();
    }
    return result;
  };

  const canManage = () =>
    Boolean(latest(ownDevicePub)) && host().connection.canAdmin && !latest(busy);

  const request = () => (props.params?.member ? undefined : props.params?.request);
  const pendingMembers = () =>
    (latest(state)?.link.invites ?? []).filter(
      (invite) =>
        invite.status === "pending" && (!request() || request() === `member:${invite.inviteId}`),
    );
  const requestedNode = () =>
    request() && latest(ownDevicePub)
      ? latest(state)?.link.nodeInvites?.find(
          (invite) => invite.status === "pending" && request() === `node:${invite.inviteId}`,
        )
      : undefined;

  return (
    <section
      class={["ocid-access", { "ocid-access--split": Boolean(latest(v2Status)) }]}
      tabindex={-1}
      ref={(element) => (page = element)}
    >
      <Show when={!latest(v2Status)}>
        <header class="ocid-access__header">
          <h1 class="plugin-page-title">Remote access</h1>
          <Show when={latest(state)}>
            <p class="ocid-access__hint">
              Who can reach this claw from other devices through OpenClaw ID. Devices paired with
              this Gateway are in Settings → Devices.
            </p>
          </Show>
        </header>
      </Show>
      <Show
        when={!latest(state)?.inventory && latest(v2Status)}
        fallback={
          <>
            <OperationError error={latest(readError)} page onRetry={retry} />
            <Show when={!latest(state) && !latest(readError)}>
              <SettingsLoadingSkeleton label={roleText("loading")} rows={5} />
            </Show>
          </>
        }
      >
        {(status) => (
          <div class="access-page">
            <header class="access-page__header">
              <h1 class="plugin-page-title">{roleText("title")}</h1>
              <AddressStatus
                hostname={status().link.hostname}
                reachable={isReachable(status())}
                role={viewer() === "member" ? memberRole(status()) : undefined}
              />
            </header>
            <div class="access-page__list">
              <Show when={waitingDevice()}>
                {(waiting) => (
                  <WaitingRows
                    rows={[
                      waitingDeviceRow(waiting().device, {
                        own: viewer() === "member" || waiting().device.role === "owner",
                        review,
                        mounted: (row) => (pendingRow = row),
                      }),
                    ]}
                  />
                )}
              </Show>
              <Show when={review.failed()}>
                <p role="alert" class="ocid-access__hint">
                  {roleText("deviceRequestFailed")}
                </p>
              </Show>
              <Show
                when={latest(readError)}
                fallback={
                  <div class="settings-group">
                    <SettingsLoadingSkeleton label={roleText("loading")} rows={5} />
                  </div>
                }
              >
                <OperationError error={latest(readError)} page onRetry={retry} />
              </Show>
            </div>
          </div>
        )}
      </Show>
      <Show when={latest(state)?.inventory ? null : latest(state)}>
        {(current) => (
          <Show
            when={current().status.state !== "off"}
            fallback={
              <p class="ocid-access__empty">
                OpenClaw ID is off. Turn it on in Settings → Labs, then sign in from the account
                menu.
              </p>
            }
          >
            <Show
              when={current().link.linked}
              fallback={
                <p class="ocid-access__empty">
                  Turn on remote access before inviting people. On the computer that runs this claw,
                  open the account menu and choose Turn on remote access.
                </p>
              }
            >
              <Show
                when={current().owner}
                fallback={
                  <div>
                    <Show when={current().connection?.kind === "member"}>
                      <p class="ocid-access__hint" style={{ "overflow-wrap": "anywhere" }}>
                        {roleText("yourRole", {
                          role: roleName(memberRole(current())),
                        })}
                      </p>
                    </Show>
                    <p class="ocid-access__empty">
                      Only the owner can see who has access. Open this page from an approved owner
                      browser.
                    </p>
                  </div>
                }
              >
                <section class="ocid-access__group" aria-labelledby="ocid-access-people">
                  <h2 id="ocid-access-people" class="ocid-access__sr-only">
                    People
                  </h2>
                  <Show when={request()}>
                    <div class="ocid-access__section">
                      <a href={host().pageHref()}>All remote access</a>
                      <Show when={!pendingMembers().length && !requestedNode()}>
                        <p class="ocid-access__empty" role="status">
                          This join request is no longer available here.
                        </p>
                      </Show>
                    </div>
                  </Show>
                  <Show when={latest(ownDevicePub) && !props.params?.member && !request()}>
                    <InviteForm
                      sandboxSetup={canManage() ? sandboxSetup : undefined}
                      switchToQuickjs={host().config.canPatch ? switchToQuickjs : undefined}
                      motion={motion}
                      roles={current().link.roles ?? []}
                      disabled={!canManage() || latest(creatingInvite)}
                      busy={latest(creatingInvite)}
                      error={latest(error)?.target === "invite" ? latest(error) : null}
                      existingProfiles={current().link.existingProfiles ?? []}
                      onCreate={(email, role: MemberRole, confirmedAdmin, existingProfileId) =>
                        run("invite", (link, gateway) =>
                          createInvite(
                            gateway,
                            link,
                            email,
                            role,
                            confirmedAdmin,
                            existingProfileId ? { existingProfileId } : undefined,
                          ),
                        )
                      }
                    />
                  </Show>
                  <Show when={!props.params?.member}>
                    <PendingRequests
                      motion={motion}
                      requestRow={requestRow}
                      invites={pendingMembers()}
                      reviewing={Boolean(request())}
                      fingerprints={latest(fingerprints)}
                      error={latest(error)}
                      readOnly={!latest(ownDevicePub)}
                      disabled={!canManage()}
                      onRefresh={() => {
                        refreshedError = latest(error);
                        void observer?.refresh();
                      }}
                      onDecide={(invite, approve) =>
                        void run(
                          `request:${invite.inviteId}`,
                          (link, gateway) => decideInvite(gateway, link, invite, approve),
                          approve ? "approve" : "update",
                        )
                      }
                    />
                  </Show>
                  <Show when={!request()}>
                    <Members
                      selectedMember={props.params?.member}
                      selectedDevice={props.params?.device}
                      pageHref={host().pageHref}
                      motion={motion}
                      members={current().link.members ?? []}
                      error={latest(error)}
                      notice={latest(notice)}
                      readOnly={!latest(ownDevicePub)}
                      invites={current().link.invites ?? []}
                      ownerDevices={current().link.ownerDevices ?? []}
                      disabled={!canManage()}
                      nowMs={latest(nowMs)}
                      sessionTitle={sessionTitleFrom(host())}
                      onRemove={remove}
                      onRemoveDevice={removeDevice}
                    />
                    <RecoveryUses
                      uses={(current().link.recoveryUses ?? []).filter(
                        (use) => !props.params?.member || use.accountId === props.params.member,
                      )}
                      members={current().link.members ?? []}
                      pageHref={host().pageHref}
                    />
                  </Show>
                </section>
                <Show
                  when={
                    latest(ownDevicePub) &&
                    !props.params?.member &&
                    (!request() || requestedNode()?.inviteId)
                  }
                  keyed
                >
                  <OperationError
                    error={latest(error)?.target === "nodes" ? latest(error) : null}
                  />
                  <NodeSection
                    requestRow={requestRow}
                    link={current().link}
                    onlyInvite={requestedNode()}
                    disabled={!canManage()}
                    error={latest(error)?.target === "nodes" ? latest(error)?.message : undefined}
                    canCreate={Boolean(current().status.tunnel?.relayUrl)}
                    onCreate={(label) =>
                      run("nodes", (link, gateway) =>
                        createNodeInvite(
                          gateway,
                          link,
                          label,
                          current().status.tunnel?.relayUrl ?? "",
                        ),
                      )
                    }
                    onDecide={(invite, approve) =>
                      run(
                        "nodes",
                        (link, gateway) => decideNodeInvite(gateway, link, invite, approve),
                        approve ? "approve" : "update",
                      )
                    }
                    onRemove={(node) =>
                      void run("nodes", (link, gateway) => removeNode(gateway, link, node))
                    }
                  />
                </Show>
              </Show>
            </Show>
          </Show>
        )}
      </Show>
      <Show when={latest(state)?.inventory}>
        {(inventory) => (
          <Show
            keyed
            when={JSON.stringify([
              inventory().clawId,
              inventory().generation,
              inventory().role,
              inventory().accountId,
            ])}
          >
            <MembershipPanel
              inventory={inventory()}
              params={props.params}
              host={host()}
              motion={motion}
              local={latest(state)?.channel === "local_operator"}
              reachable={isReachable(latest(v2Status) ?? latest(state)!)}
              sandboxSetup={sandboxSetup}
              waitingDevice={waitingDevice()?.listed ? waitingDevice()?.device : undefined}
              deviceReview={review}
              waitingRow={(row) => (pendingRow = row)}
              listRef={(element) => (requestList = element)}
              requestRow={requestRow}
              refresh={refreshMembership}
            />
          </Show>
        )}
      </Show>
    </section>
  );
}
