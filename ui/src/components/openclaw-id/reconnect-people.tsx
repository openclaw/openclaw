import { createSignal, For, Show } from "solid-js";
import {
  DEFAULT_NODE_INVITE_LIFETIME_SECONDS,
  PENDING_REDEMPTION_TTL_SECONDS,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { changeMembership, readMembership } from "../../lib/openclaw-id/membership.ts";
import type { FormerPeople } from "../../lib/openclaw-id/remote-setup.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { buildNodeJoinCommands } from "../../pages/access/node-commands.ts";
import { administratorWarning, grantableRoles } from "../../pages/access/people-roles.ts";
import { AutomationResetReview } from "../automation-reset-review.tsx";
import { showConfirmDialog } from "../confirm-dialog.ts";
import { EnrollmentReview } from "./enrollment-dialog.tsx";

type Person = FormerPeople["members"][number] | FormerPeople["nodes"][number];
export function ReconnectPeople(props: {
  people: FormerPeople;
  gateway: ApplicationGateway;
  client: GatewayBrowserClient;
  hostname: string;
  clawId: string;
  current: () => boolean;
}) {
  const [busy, setBusy] = createSignal(false);
  const [results, setResults] = createSignal(new Map<string, string>());
  const [error, setError] = createSignal("");
  const [picker, setPicker] = createSignal<{
    accountId: string;
    roles: string[];
    selected: string;
  }>();
  const invite = async (person: Person, key: string, selected?: string) => {
    if (busy() || !props.current()) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const request = props.client.request.bind(props.client);
      const inventory = await readMembership(request, { clawId: props.clawId });
      if (!props.current()) {
        return;
      }
      let value: string;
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
          setError(t("openclawId.remoteRole"));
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
        const result = await changeMembership(request, inventory, {
          action: "inviteMember",
          audience: { kind: "account_id", value: person.accountId },
          role: role.name,
          expiresAtMs: Date.now() + PENDING_REDEMPTION_TTL_SECONDS * 1000,
        });
        value = result.url;
      } else {
        const result = await changeMembership(request, inventory, {
          action: "inviteNode",
          label: person.name,
          expiresAtMs: Date.now() + DEFAULT_NODE_INVITE_LIFETIME_SECONDS * 1000,
        });
        value =
          (result.version &&
            buildNodeJoinCommands({
              joinLink: result.url,
              version: result.version,
              discoveryUrl: result.discoveryUrl ?? null,
            })?.command) ||
          result.url;
      }
      if (props.current()) {
        setResults((previous) => new Map(previous).set(key, value));
      }
    } catch {
      setError(t("openclawId.remoteInviteError"));
    } finally {
      setBusy(false);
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
  const rows = () => [...props.people.members, ...props.people.nodes];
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
            const actionable = () => person.state === "not_invited" || person.state === "waiting";
            const unassigned = "accountId" in person && person.role === null;
            const choice = () =>
              "accountId" in person && picker()?.accountId === person.accountId
                ? picker()
                : undefined;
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
                <span
                  class={[
                    "remote-setup__state",
                    { complete: person.state === "paired" || person.state === "joined" },
                  ]}
                >
                  {t(labels[person.state])}
                </span>
                <Show when={actionable()}>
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
                              disabled={busy()}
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
                          disabled={busy() || choice()?.selected === ""}
                          onClick={() => void invite(person, key(), choice()?.selected)}
                        >
                          {t(
                            unassigned && !choice()
                              ? "openclawId.remoteChooseRole"
                              : "accountId" in person
                                ? "openclawId.remoteInvite"
                                : "openclawId.remotePair",
                          )}
                        </button>
                      </>
                    }
                  >
                    {(value) => (
                      <label class="field">
                        {t(
                          "accountId" in person ? "openclawId.remoteShare" : "openclawId.remoteRun",
                        )}
                        <textarea
                          readonly
                          value={value()}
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
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <AutomationResetReview gateway={props.gateway} />
    </>
  );
}
