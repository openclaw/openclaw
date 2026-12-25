import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import {
  DEFAULT_NODE_INVITE_LIFETIME_SECONDS,
  PENDING_REDEMPTION_TTL_SECONDS,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import {
  changeMembership,
  joinRequestSearch,
  type MembershipInvite,
  readMembership,
} from "../../lib/openclaw-id/membership.ts";
import { distinguishMembers, type FormerPeople } from "../../lib/openclaw-id/remote-setup.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createTimeout } from "../../lib/reactive/timers.ts";
import { buildNodeJoinCommands } from "../../pages/access/node-commands.ts";
import { administratorWarning, grantableRoles } from "../../pages/access/people-roles.ts";
import { AutomationResetReview } from "../automation-reset-review.tsx";
import { showConfirmDialog } from "../confirm-dialog.ts";
import { EnrollmentReview } from "./enrollment-dialog.tsx";
import { OpenClawAddress } from "./open-claw-address.tsx";

type ReviewMatch = "issued" | "inferred" | { label: string; code: string };
type Invitation = { inviteId: string; expiresAtMs: number } & (
  | { value: string; review?: never }
  | { review: string; match: ReviewMatch; value?: never }
);
type Person = FormerPeople["members"][number] | FormerPeople["nodes"][number];

function personKey(person: Person, index: number) {
  return "accountId" in person ? `member:${person.accountId}` : `node:${index}:${person.name}`;
}

function reconcileInvitations(
  rows: Person[],
  invites: MembershipInvite[],
  issued: Map<string, Invitation>,
) {
  const live = new Map(invites.map((invite) => [invite.inviteId, invite]));
  const next = new Map<string, Invitation>();
  const unmatched = new Map<string, Person>();
  const review = (key: string, invite: MembershipInvite, match: ReviewMatch) => {
    next.set(key, {
      inviteId: invite.inviteId,
      expiresAtMs: invite.expiresAtMs,
      review: joinRequestSearch(invite),
      match,
    });
  };
  for (const [index, person] of rows.entries()) {
    if (person.state === "joined" || person.state === "paired") {
      continue;
    }
    const key = personKey(person, index);
    const local = issued.get(key);
    const invite =
      local && (!local.review || local.match === "issued") ? live.get(local.inviteId) : undefined;
    if (invite?.pending) {
      review(key, invite, "issued");
    } else if (invite && local?.value) {
      next.set(key, local);
    } else {
      unmatched.set(key, person);
    }
    if (invite) {
      live.delete(invite.inviteId);
    }
  }
  const nodeRows = Map.groupBy(unmatched, ([, person]) =>
    "name" in person ? person.name : undefined,
  );
  const requests = Map.groupBy(live.values(), (invite) =>
    invite.pending?.request.target.role === "node" ? invite.label : undefined,
  );
  for (const invite of live.values()) {
    const pending = invite.pending;
    if (!pending) {
      continue;
    }
    const target = pending.request.target;
    if (target.role === "member") {
      const key = `member:${target.accountId}`;
      if (unmatched.delete(key)) {
        review(key, invite, "inferred");
      }
    } else if (target.role === "node") {
      const candidates = nodeRows.get(invite.label);
      if (!candidates?.length) {
        continue;
      }
      if (candidates.length === 1 && requests.get(invite.label)?.length === 1) {
        review(candidates[0]![0], invite, "inferred");
      } else {
        review(`request:${invite.inviteId}`, invite, { label: invite.label, code: pending.code });
      }
    }
  }
  return next;
}

export function ReconnectPeople(props: {
  canApprove: boolean;
  people: FormerPeople;
  busy: boolean;
  review: (search: string) => void;
  run: (work: () => Promise<void>) => Promise<void>;
  gateway: ApplicationGateway;
  client: GatewayBrowserClient;
  hostname: string;
  clawId: string;
  current: () => boolean;
}) {
  const [results, setResults] = createSignal(new Map<string, Invitation>());
  const [error, setError] = createSignal<
    "openclawId.remoteLiveError" | "openclawId.remoteInviteError" | "openclawId.remoteRole"
  >();
  const [picker, setPicker] = createSignal<{
    accountId: string;
    roles: string[];
    selected: string;
  }>();
  createTimeout(
    () =>
      setResults(
        (previous) =>
          new Map([...previous].filter(([, invite]) => invite.expiresAtMs > Date.now())),
      ),
    () => {
      if (!results().size) {
        return undefined;
      }
      const next = Math.min(...Array.from(results().values(), (invite) => invite.expiresAtMs));
      return Math.max(0, next - Date.now());
    },
  );
  let inventoryRead = 0;
  const readInventory = async (clawId: string, rows: Person[], forInvite?: string) => {
    const read = ++inventoryRead;
    try {
      const inventory = await readMembership(props.client.request.bind(props.client), { clawId });
      if (!props.current() || read !== inventoryRead) {
        return undefined;
      }
      const invitations = reconcileInvitations(rows, inventory.invites, results());
      setResults(invitations);
      setError((message) => (message === "openclawId.remoteLiveError" ? undefined : message));
      return forInvite && invitations.has(forInvite) ? undefined : inventory;
    } catch {
      if (props.current() && read === inventoryRead) {
        setError(forInvite ? "openclawId.remoteInviteError" : "openclawId.remoteLiveError");
      }
      return undefined;
    }
  };
  const roster = createMemo(() => {
    const clawId = props.clawId;
    const rows = [...distinguishMembers(props.people.members), ...props.people.nodes];
    const refresh = (forInvite?: string) => readInventory(clawId, rows, forInvite);
    const { canApprove } = props;
    onSettled(() => {
      if (canApprove) {
        void refresh();
      }
    });
    return { rows, refresh };
  });
  const invite = async (person: Person, key: string, selected?: string) => {
    setError(undefined);
    try {
      const request = props.client.request.bind(props.client);
      const inventory = await roster().refresh(key);
      if (!inventory || !props.current()) {
        return;
      }
      let invitation: Invitation;
      if ("accountId" in person) {
        const roles = grantableRoles(inventory.roles ?? []);
        const role = roles.find((row) => row.name === (selected ?? person.role));
        if (!role && roles.length) {
          setPicker({
            accountId: person.accountId,
            roles: roles.map((row) => row.name),
            selected: "",
          });
          return;
        }
        if (!role) {
          setPicker(undefined);
          setError("openclawId.remoteRole");
          return;
        }
        if (
          role.admin &&
          !(await showConfirmDialog({
            title: person.label,
            message: administratorWarning(role.name),
            confirmLabel: t("openclawId.remoteInvite"),
          }))
        ) {
          return;
        }
        if (!props.current()) {
          return;
        }
        const expiresAtMs = Date.now() + PENDING_REDEMPTION_TTL_SECONDS * 1000;
        const result = await changeMembership(request, inventory, {
          action: "inviteMember",
          audience: { kind: "account_id", value: person.accountId },
          role: role.name,
          expiresAtMs,
        });
        invitation = { inviteId: result.inviteId, expiresAtMs, value: result.url };
      } else {
        const expiresAtMs = Date.now() + DEFAULT_NODE_INVITE_LIFETIME_SECONDS * 1000;
        const result = await changeMembership(request, inventory, {
          action: "inviteNode",
          label: person.name,
          expiresAtMs,
        });
        const value =
          (result.version &&
            buildNodeJoinCommands({
              joinLink: result.url,
              displayName: person.name,
              version: result.version,
              discoveryUrl: result.discoveryUrl ?? null,
            })?.command) ||
          result.url;
        invitation = { inviteId: result.inviteId, expiresAtMs, value };
      }
      if (props.current() && invitation.expiresAtMs > Date.now()) {
        ++inventoryRead;
        setResults((previous) => new Map(previous).set(key, invitation));
      }
    } catch {
      setError("openclawId.remoteInviteError");
    }
  };
  const [copied, setCopied] = createSignal<string>();
  const copy = async () => {
    setCopied(
      t(
        (await copyToClipboard(`https://${props.hostname}`))
          ? "common.copied"
          : "common.copyFailed",
      ),
    );
  };
  const separateRequests = createMemo(() =>
    [...results().values()].flatMap((invitation) =>
      invitation.review && typeof invitation.match === "object"
        ? [{ ...invitation.match, search: invitation.review }]
        : [],
    ),
  );
  const ReviewButton = (request: { label: string; search: string }) => (
    <button
      type="button"
      class="btn primary"
      aria-label={`${t("openclawId.remoteReview")} · ${request.label}`}
      disabled={props.busy}
      onClick={() => props.review(request.search)}
    >
      {t("openclawId.remoteReview")}
    </button>
  );
  const labels = {
    waiting: "openclawId.remoteWaiting",
    paired: "openclawId.remotePaired",
    joined: "openclawId.remoteJoined",
    invited: "openclawId.remoteInvited",
    not_invited: "openclawId.remoteNotInvited",
  } as const;
  return (
    <>
      <div class="remote-setup__row">
        <strong class="remote-setup__address">{props.hostname}</strong>
        <button type="button" class="btn" onClick={() => void copy()}>
          {copied() ?? t("openclawId.remoteCopy")}
        </button>
      </div>
      <Show when={props.canApprove} fallback={<OpenClawAddress hostname={props.hostname} />}>
        <p>{t("openclawId.remoteDeviceHelp")}</p>
        <section class="remote-setup__approval">
          <EnrollmentReview
            gateway={props.gateway}
            client={props.client}
            current={() => props.current()}
            onRefresh={() => void roster().refresh()}
            emptyMessage={
              [...results().values()].some((result) => result.review)
                ? t("openclawId.remoteJoinPending")
                : undefined
            }
          />
        </section>
      </Show>
      <div class="remote-setup__rows" aria-live="polite">
        <For each={props.people.ownerDevices}>
          {(device) => (
            <div class="remote-setup__row">
              <div>
                <strong>{device.label}</strong>
                <small>{t("openclawId.remoteOwnerDevice")}</small>
              </div>
              <span class={["remote-setup__state", { complete: device.state === "reconnected" }]}>
                {t(
                  device.state === "reconnected"
                    ? "openclawId.remoteReconnected"
                    : "openclawId.remoteWaiting",
                )}
              </span>
            </div>
          )}
        </For>
        <For each={roster().rows}>
          {(person, index) => {
            const key = () => personKey(person, index());
            const complete = () => person.state === "paired" || person.state === "joined";
            const review = () => !complete() && results().get(key())?.review;
            const actionable = () =>
              props.canApprove && (person.state === "not_invited" || person.state === "waiting");
            const unassigned = "accountId" in person && person.role === null;
            const choice = () =>
              "accountId" in person && picker()?.accountId === person.accountId
                ? picker()
                : undefined;
            const action = () =>
              t(
                unassigned && !choice()
                  ? "openclawId.remoteChooseRole"
                  : "accountId" in person
                    ? "openclawId.remoteInvite"
                    : "openclawId.remotePair",
              );
            const share = () =>
              t("accountId" in person ? "openclawId.remoteShare" : "openclawId.remoteRun");
            const accessibleName = (text: string) =>
              "accountId" in person && person.duplicate ? `${text} · ${person.label}` : undefined;
            const send = () => invite(person, key(), choice()?.selected);
            return (
              <div class="remote-setup__row">
                <div>
                  <strong>{"accountId" in person ? person.label : person.name}</strong>
                  <small>
                    {"accountId" in person
                      ? (person.role ?? t("openclawId.remoteUnassigned"))
                      : t("openclawId.remoteNode")}
                  </small>
                </div>
                <Show
                  when={review()}
                  fallback={
                    <span class={["remote-setup__state", { complete: complete() }]}>
                      {t(labels[person.state])}
                    </span>
                  }
                >
                  {(search) => (
                    <ReviewButton
                      label={"accountId" in person ? person.label : person.name}
                      search={search()}
                    />
                  )}
                </Show>
                <Show when={actionable() && !review()}>
                  <Show
                    when={results().get(key())}
                    fallback={
                      <>
                        <Show when={choice()}>
                          {(draft) => (
                            <select
                              aria-label={t("openclawId.remoteRoleFor", {
                                name: "accountId" in person ? person.label : person.name,
                              })}
                              disabled={props.busy}
                              value={draft().selected}
                              onChange={(event) =>
                                setPicker({ ...draft(), selected: event.currentTarget.value })
                              }
                            >
                              <option value="">{t("openclawId.remoteChooseRole")}</option>
                              <For each={draft().roles}>
                                {(name) => <option value={name}>{name}</option>}
                              </For>
                            </select>
                          )}
                        </Show>
                        <button
                          type="button"
                          class="btn"
                          aria-label={accessibleName(action())}
                          disabled={props.busy || choice()?.selected === ""}
                          onClick={() => void props.run(send)}
                        >
                          {action()}
                        </button>
                      </>
                    }
                  >
                    {(invitation) => (
                      <label class="field">
                        {share()}
                        <textarea
                          aria-label={accessibleName(share())}
                          readonly
                          value={invitation().value}
                          onFocus={(event) => event.currentTarget.select()}
                        />
                      </label>
                    )}
                  </Show>
                </Show>
              </div>
            );
          }}
        </For>
        <For each={separateRequests()}>
          {(request) => (
            <div class="remote-setup__row">
              <div>
                <strong>{request.label}</strong>
                <small>
                  {t("openclawId.remoteNode")} · <code>{request.code}</code>
                </small>
              </div>
              <ReviewButton label={`${request.label} · ${request.code}`} search={request.search} />
            </div>
          )}
        </For>
      </div>
      <Show when={error()}>{(key) => <p role="alert">{t(key())}</p>}</Show>
      <Show when={props.canApprove}>
        <AutomationResetReview gateway={props.gateway} />
      </Show>
    </>
  );
}
