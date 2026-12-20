import { createSignal, For, Show } from "solid-js";
import {
  DEFAULT_NODE_INVITE_LIFETIME_SECONDS,
  PENDING_REDEMPTION_TTL_SECONDS,
} from "../../../../packages/openclaw-id-protocol/src/index.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGateway } from "../../app/gateway.ts";
import { changeMembership, readMembership } from "../../lib/openclaw-id/membership.ts";
import type { FormerPeople } from "../../lib/openclaw-id/remote-setup.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { buildNodeJoinCommands } from "../../pages/access/node-commands.ts";
import { administratorWarning, grantableRoles } from "../../pages/access/people-roles.ts";
import { AutomationResetReview } from "../automation-reset-review.tsx";
import { showConfirmDialog } from "../confirm-dialog.ts";
import { showEnrollmentDialog } from "./enrollment-dialog.tsx";

type Person = FormerPeople["members"][number] | FormerPeople["nodes"][number];
export function ReconnectPeople(props: {
  people: FormerPeople;
  gateway: ApplicationGateway;
  client: GatewayBrowserClient;
  revision: number;
  hostname: string;
  clawId: string;
  current: () => boolean;
}) {
  const [busy, setBusy] = createSignal(false);
  const [results, setResults] = createSignal(new Map<Person, string>());
  const [error, setError] = createSignal("");
  const invite = async (person: Person) => {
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
        const role = grantableRoles(inventory.roles ?? []).find((row) => row.name === person.role);
        if (!role) {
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
          role: person.role,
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
        setResults((previous) => new Map(previous).set(person, value));
      }
    } catch {
      setError(t("openclawId.remoteInviteError"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <strong>{props.hostname}</strong>
      <Show when={props.people.ownerDevices.length}>
        <p>{t("openclawId.remoteDeviceHelp")}</p>
        <For each={props.people.ownerDevices}>
          {(device) => (
            <div class="id-reset__copy">
              <strong>{device.label}</strong>
              <button
                type="button"
                class="btn"
                onClick={() =>
                  void showEnrollmentDialog({
                    client: props.client,
                    gateway: props.gateway,
                    revision: props.revision,
                  })
                }
              >
                {t("openclawId.enrollmentApprove")}
              </button>
            </div>
          )}
        </For>
      </Show>
      <For each={[...props.people.members, ...props.people.nodes]}>
        {(person) => (
          <div class="id-reset__copy">
            <strong>
              {"accountId" in person ? `${person.label} · ${person.role}` : person.name}
            </strong>
            <Show
              when={results().get(person)}
              fallback={
                <button
                  type="button"
                  class="btn"
                  disabled={busy()}
                  onClick={() => void invite(person)}
                >
                  {t("accountId" in person ? "openclawId.remoteInvite" : "openclawId.remotePair")}
                </button>
              }
            >
              {(value) => (
                <label class="field">
                  {t("accountId" in person ? "openclawId.remoteShare" : "openclawId.remoteRun")}
                  <textarea
                    readonly
                    value={value()}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </label>
              )}
            </Show>
          </div>
        )}
      </For>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <Show when={props.people.pendingInvites}>
        <p>{t("openclawId.remoteExpired", { count: String(props.people.pendingInvites) })}</p>
      </Show>
      <AutomationResetReview gateway={props.gateway} />
    </>
  );
}
