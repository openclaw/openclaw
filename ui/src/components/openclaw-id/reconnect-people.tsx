import { createEffect, createSignal, For, Show } from "solid-js";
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

type Invitation = { inviteId: string; expiresAtMs: number } & (
  | { value: string; review?: never }
  | { review: string; value?: never }
);
type Person = FormerPeople["members"][number] | FormerPeople["nodes"][number];
export function ReconnectPeople(props: {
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
  const readInventory = async (issued = results(), clawId = props.clawId) => {
    const read = ++inventoryRead;
    const inventory = await readMembership(props.client.request.bind(props.client), { clawId });
    if (issued.size && props.current() && read === inventoryRead) {
      const active = new Map(inventory.invites.map((invite) => [invite.inviteId, invite]));
      setResults((previous) => {
        const next = new Map(previous);
        for (const [key, invite] of issued) {
          if (previous.get(key) !== invite) {
            continue;
          }
          const live = active.get(invite.inviteId);
          if (!live) {
            next.delete(key);
          } else if (live.pending) {
            next.set(key, {
              inviteId: live.inviteId,
              expiresAtMs: live.expiresAtMs,
              review: joinRequestSearch(live),
            });
          }
        }
        return next;
      });
      setError((message) => (message === "openclawId.remoteLiveError" ? undefined : message));
    }
    return inventory;
  };
  createEffect(
    () => ({ people: props.people, issued: results(), clawId: props.clawId }),
    ({ people, issued, clawId }, previous) => {
      if (issued.size && people !== previous?.people) {
        void readInventory(issued, clawId).catch(() => {
          if (props.current()) {
            setError("openclawId.remoteLiveError");
          }
        });
      }
    },
  );
  const invite = async (person: Person, key: string, selected?: string) => {
    setError(undefined);
    try {
      const request = props.client.request.bind(props.client);
      const inventory = await readInventory();
      if (!props.current()) {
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
              version: result.version,
              discoveryUrl: result.discoveryUrl ?? null,
            })?.command) ||
          result.url;
        invitation = { inviteId: result.inviteId, expiresAtMs, value };
      }
      if (props.current() && invitation.expiresAtMs > Date.now()) {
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
  const rows = () => [...distinguishMembers(props.people.members), ...props.people.nodes];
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
      <p>{t("openclawId.remoteDeviceHelp")}</p>
      <section class="remote-setup__approval">
        <EnrollmentReview
          gateway={props.gateway}
          client={props.client}
          current={() => props.current()}
          emptyMessage={
            [...results().values()].some((result) => result.review)
              ? t("openclawId.remoteJoinPending")
              : undefined
          }
        />
      </section>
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
        <For each={rows()}>
          {(person, index) => {
            const key = () =>
              "accountId" in person
                ? `member:${person.accountId}`
                : `node:${index()}:${person.name}`;
            const complete = () => person.state === "paired" || person.state === "joined";
            const review = () => !complete() && results().get(key())?.review;
            const actionable = () => person.state === "not_invited" || person.state === "waiting";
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
                    <button
                      type="button"
                      class="btn primary"
                      aria-label={`${t("openclawId.remoteReview")} · ${"accountId" in person ? person.label : person.name}`}
                      disabled={props.busy}
                      onClick={() => props.review(search())}
                    >
                      {t("openclawId.remoteReview")}
                    </button>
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
      </div>
      <Show when={error()}>{(key) => <p role="alert">{t(key())}</p>}</Show>
      <AutomationResetReview gateway={props.gateway} />
    </>
  );
}
