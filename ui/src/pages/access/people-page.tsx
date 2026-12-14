import { createMemo, createSignal, latest, onSettled, Show } from "solid-js";
import {
  fingerprint,
  type IrohEndpointKey,
  type MemberRole,
  type PublicKeyText,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { AccessHost, AccessRequest } from "./access-host.ts";
import type { AccessParams } from "./access-location.ts";
import { roleText } from "./access-text.ts";
import { InviteForm } from "./invite-form.tsx";
import {
  createInvite,
  type CreatedInvite,
  decideInvite,
  matchesInviteTarget,
  removeMember,
  retryInvitePublication,
  RoleClassificationChangedError,
} from "./invites.ts";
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
import { Members, PendingRequests, type RemovedMemberNotice } from "./people-sections.tsx";
import { RecoveryUses } from "./recovery-uses.tsx";
import type { SandboxSetup } from "./sandbox-role-notice.tsx";
import { askAgentToSetUpSandbox } from "./sandbox-setup.ts";
import type { Invite, Link, Member, MemberDevice, RemovalSummary, StatusResult } from "./types.ts";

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

function sessionTitleFrom(host: AccessHost) {
  return (sessionKey: string): string | undefined => {
    const key = host.sessions.normalizeKey(sessionKey);
    const row = host.sessions.rows.find((candidate) => candidate.key === key);
    return row?.derivedTitle || row?.displayName || row?.label || undefined;
  };
}

function memberRole(status: StatusResult): string {
  return status.connection?.kind === "member" ? status.connection.role : "";
}

export function PeoplePage(props: { host: AccessHost; params?: AccessParams }) {
  const host = props.host;
  const [connection, setConnection] = createSignal({ ...host.connection });
  const motion = createPeopleMotion();
  const [state, setState] = createSignal<
    (StatusResult & { isCurrent: () => boolean; inviteRevision: number }) | null
  >(null);
  let inviteRevision = 0;
  const [ownerDevice, setOwnerDevice] = createSignal<{ devicePub: string; verified: boolean }>();
  const [fingerprints, setFingerprints] = createSignal<ReadonlyMap<string, string>>(new Map());
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [busy, setBusy] = createSignal(false);
  const [creatingInvite, setCreatingInvite] = createSignal(false);
  const [error, setError] = createSignal<PeopleOperationError | null>(null);
  const [notice, setNotice] = createSignal<RemovedMemberNotice | null>(null);
  const [readError, setReadError] = createSignal<PeopleError | null>(null);
  let observer: ReturnType<typeof observePeople> | undefined;
  let disposed = false;
  const actionsInFlight = new Set<"invite" | "update">();
  let refreshedError: PeopleOperationError | null = null;

  const read = async (isCurrent: () => boolean) => {
    try {
      const summary = await host.request<StatusResult>("openclawId.status", {});
      if (!isCurrent()) {
        return;
      }
      const revision = inviteRevision;
      const next =
        summary.owner && summary.link.linked
          ? {
              ...summary,
              link: (await host.request<{ link: Link }>("openclawId.people", {})).link,
            }
          : summary;
      let ownerError: PeopleError | undefined;
      const [own, nextFingerprints] = await Promise.all([
        thisOwnerDevice(next.link).catch((failure: unknown) => {
          ownerError = peopleError(failure, "refresh", host.redact);
          return undefined;
        }),
        pendingFingerprints(next.link.invites ?? []),
      ]);
      if (!isCurrent()) {
        return;
      }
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
        const previous = latest(ownerDevice);
        const device =
          ownerError && previous && latest(state)?.link.clawId === next.link.clawId
            ? next.link.ownerDevices?.find((entry) => entry.devicePub === previous.devicePub)
            : own;
        setOwnerDevice(device ? { devicePub: device.devicePub, verified: !ownerError } : undefined);
        setFingerprints(nextFingerprints);
        setNowMs(Date.now());
        setState({ ...next, isCurrent, inviteRevision: revision });
        setReadError(ownerError ?? null);
        if (refreshedError) {
          const previousError = refreshedError;
          refreshedError = null;
          setError((current) => (current === previousError ? null : current));
        }
      });
    } catch (failure) {
      if (isCurrent()) {
        const action = latest(state) ? "refresh" : "load";
        motion.update(() => setReadError(peopleError(failure, action, host.redact)));
      }
    }
  };

  onSettled(() => {
    observer = observePeople(host, read, undefined, () =>
      setState((current) => (current ? { ...current, isCurrent: () => false } : null)),
    );
    const stopConnection = host.subscribe(() => setConnection({ ...host.connection }));
    return () => {
      disposed = true;
      stopConnection();
      observer?.dispose();
    };
  });

  const run = async <T,>(
    target: PeopleOperationError["target"],
    action: (link: Link, gateway: AccessRequest, gatewayUrl: string) => Promise<T>,
    kind: PeopleErrorAction = "update",
  ): Promise<T | undefined> => {
    const operation = target === "invite" ? "invite" : "update";
    const setPending = operation === "invite" ? setCreatingInvite : setBusy;
    if (
      disposed ||
      !state()?.link ||
      actionsInFlight.has(operation) ||
      !host.connection.connected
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
      const gatewayUrl = host.connection.gatewayUrl;
      const gateway = host.bindRequest();
      const { link } = await gateway<{ link: Link }>("openclawId.people", {});
      if (disposed || !host.connection.connected || !host.connection.canAdmin) {
        return undefined;
      }
      const result = await action(link, gateway, gatewayUrl);
      if (operation === "invite") {
        inviteRevision++;
      }
      return result;
    } catch (failure) {
      if (!disposed) {
        motion.update(() => setError({ target, ...peopleError(failure, kind, host.redact) }));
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
      askAgentToSetUpSandbox(host, roles).then(
        () => !disposed && setSandboxStatus("asked"),
        () => !disposed && setSandboxStatus("failed"),
      );
    },
    checkAgain: () => {
      setSandboxStatus("idle");
      void observer?.refresh();
    },
  };

  const canManage = () =>
    Boolean(latest(ownerDevice)?.verified) &&
    latest(connection).connected &&
    latest(connection).canAdmin &&
    !latest(busy);

  const request = () => (props.params?.member ? undefined : props.params?.request);
  const inviteForm = createMemo((previous: object | undefined) =>
    latest(ownerDevice) && !props.params?.member && !request() ? (previous ?? {}) : undefined,
  );
  const inviteCurrent = (invite: CreatedInvite) => {
    const current = latest(state);
    const { connected, canAdmin, gatewayUrl } = latest(connection);
    if (!current || !matchesInviteTarget(invite, current.link, gatewayUrl)) {
      return false;
    }
    return connected && canAdmin && latest(ownerDevice)?.verified && current.isCurrent()
      ? true
      : undefined;
  };
  const pendingMembers = () =>
    (latest(state)?.link.invites ?? []).filter(
      (invite) =>
        invite.status === "pending" && (!request() || request() === `member:${invite.inviteId}`),
    );
  const requestedNode = () =>
    request() && latest(ownerDevice)?.verified
      ? latest(state)?.link.nodeInvites?.find(
          (invite) => invite.status === "pending" && request() === `node:${invite.inviteId}`,
        )
      : undefined;

  return (
    <section class="ocid-access">
      <header class="ocid-access__header">
        <h1 class="plugin-page-title">Remote access</h1>
        <p class="ocid-access__hint">
          Who can reach this claw from other devices through OpenClaw ID. Devices paired with this
          Gateway are in Settings → Devices.
        </p>
      </header>
      <OperationError error={latest(readError)} page>
        <Show when={latest(state)}>
          <button
            type="button"
            class="btn btn--sm"
            disabled={!latest(connection).connected}
            onClick={() => void observer?.refresh()}
          >
            {roleText("updateList")}
          </button>
        </Show>
      </OperationError>
      <Show when={latest(state)}>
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
                      <a href={host.pageHref()}>All remote access</a>
                      <Show when={!pendingMembers().length && !requestedNode()}>
                        <p class="ocid-access__empty" role="status">
                          This join request is no longer available here.
                        </p>
                      </Show>
                    </div>
                  </Show>
                  <Show when={inviteForm()}>
                    <InviteForm
                      sandboxSetup={canManage() ? sandboxSetup : undefined}
                      redact={host.redact}
                      motion={motion}
                      roles={current().link.roles ?? []}
                      invites={current().link.invites}
                      disabled={!canManage() || latest(creatingInvite)}
                      busy={latest(creatingInvite)}
                      error={latest(error)?.target === "invite" ? latest(error) : null}
                      existingProfiles={current().link.existingProfiles ?? []}
                      onReset={() =>
                        setError((failure) => (failure?.target === "invite" ? null : failure))
                      }
                      isCurrent={inviteCurrent}
                      invitesCurrent={current().inviteRevision === inviteRevision}
                      onCreate={(email, role: MemberRole, confirmedAdmin, existingProfileId) =>
                        run("invite", (link, gateway, gatewayUrl) =>
                          createInvite(
                            gateway,
                            link,
                            email,
                            role,
                            confirmedAdmin,
                            existingProfileId ? { existingProfileId } : undefined,
                            gatewayUrl,
                          ),
                        )
                      }
                      onRetry={(invite) => {
                        const form = latest(inviteForm);
                        const isCurrent = current().isCurrent;
                        const canReplay = () =>
                          isCurrent() &&
                          latest(inviteForm) === form &&
                          inviteCurrent(invite) === true;
                        return run(
                          "invite",
                          (link, gateway, gatewayUrl) =>
                            retryInvitePublication(gateway, link, gatewayUrl, invite, canReplay),
                          { retryInvite: invite.publication },
                        );
                      }}
                    />
                  </Show>
                  <Show when={!props.params?.member}>
                    <PendingRequests
                      motion={motion}
                      invites={pendingMembers()}
                      reviewing={Boolean(request())}
                      fingerprints={latest(fingerprints)}
                      error={latest(error)}
                      readOnly={!latest(ownerDevice)?.verified}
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
                      pageHref={host.pageHref}
                      motion={motion}
                      members={current().link.members ?? []}
                      error={latest(error)}
                      notice={latest(notice)}
                      readOnly={!latest(ownerDevice)?.verified}
                      invites={current().link.invites ?? []}
                      ownerDevices={current().link.ownerDevices ?? []}
                      disabled={!canManage()}
                      nowMs={latest(nowMs)}
                      sessionTitle={sessionTitleFrom(host)}
                      onRemove={remove}
                      onRemoveDevice={removeDevice}
                    />
                    <RecoveryUses
                      uses={(current().link.recoveryUses ?? []).filter(
                        (use) => !props.params?.member || use.accountId === props.params.member,
                      )}
                      members={current().link.members ?? []}
                      pageHref={host.pageHref}
                    />
                  </Show>
                </section>
                <Show
                  when={
                    latest(ownerDevice)?.verified &&
                    !props.params?.member &&
                    (!request() || requestedNode()?.inviteId)
                  }
                  keyed
                >
                  <OperationError
                    error={latest(error)?.target === "nodes" ? latest(error) : null}
                  />
                  <NodeSection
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
    </section>
  );
}
