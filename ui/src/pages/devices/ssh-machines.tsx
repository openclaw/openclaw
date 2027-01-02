import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createMemo, createSignal, createUniqueId, Show } from "solid-js";
import { formatHostForUrl } from "../../../../src/infra/net/hostname.ts";
import { allowsSshMachine } from "../../../../src/shared/ssh-nodes.ts";
import { pathForRoute } from "../../app-route-paths.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { LearnMoreLink } from "../../components/solid/settings-ui.tsx";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { liveValue } from "../../lib/reactive/live-value.ts";
import { DeviceDisclosure, readAllowedSshMachines, resolveConfigAgents } from "./view-shared.tsx";

const CREDENTIALS = ["password", "identityData", "identityPassphrase"] as const;
type Credential = (typeof CREDENTIALS)[number];
const SECRET_INPUT_PROPS = {
  autocomplete: "off",
  autocapitalize: "off",
  spellcheck: false,
  "data-1p-ignore": "",
  "data-lpignore": "true",
  "data-bwignore": "",
  "data-form-type": "other",
} as const;
type CredentialEdits = Partial<Record<Credential, string | null>>;

export type Machine = {
  name: string;
  host: string;
  user: string;
  port: number;
  credentials: readonly Credential[];
};
export const SSH_HELP = "https://docs.openclaw.ai/nodes/node-exec#ssh-machines";

function machineIn(config: Readonly<Record<string, unknown>>, name: string): Machine | undefined {
  const nodes = asNullableRecord(asNullableRecord(config.gateway)?.nodes);
  const saved = asNullableRecord(asNullableRecord(nodes?.ssh)?.[name]);
  return typeof saved?.host === "string" &&
    typeof saved.user === "string" &&
    typeof saved.port === "number"
    ? {
        name,
        host: saved.host,
        user: saved.user,
        port: saved.port,
        credentials: CREDENTIALS.filter((key) => saved[key] !== undefined),
      }
    : undefined;
}

async function changeMachine(
  config: RuntimeConfigCapability,
  previous?: Machine,
  next?: Omit<Machine, "credentials"> & { edits: CredentialEdits },
  canceled?: () => boolean,
) {
  const saved = await config.patchFromSnapshot((base) => {
    if (canceled?.()) {
      return { options: { raw: {}, note: "", canDispatch: () => false } };
    }
    const current = previous && machineIn(base, previous.name);
    if (
      previous &&
      (current?.host !== previous.host ||
        current.user !== previous.user ||
        current.port !== previous.port)
    ) {
      return { error: t("devices.ssh.changed") };
    }
    const changes: Record<string, unknown> = Object.create(null);
    if (previous && previous.name !== next?.name) {
      changes[previous.name] = null;
    }
    if (next) {
      const { name, edits, ...settings } = next;
      if (name !== previous?.name) {
        if (machineIn(base, name)) {
          return { error: t("devices.ssh.duplicate") };
        }
        if (current?.credentials.some((key) => edits[key] === undefined)) {
          return { error: t("devices.ssh.renameSecrets") };
        }
      }
      changes[name] = { ...settings, ...edits };
    }
    return {
      options: {
        note: "Update SSH machines",
        raw: { gateway: { nodes: { ssh: changes } } },
      },
    };
  });
  if (!saved) {
    throw new Error(config.state.lastError ?? t("devices.ssh.failed"));
  }
}

function CredentialField(props: {
  name: Credential;
  label: string;
  multiline?: boolean;
  disabled: boolean;
  saved: boolean;
  onRemove: (form: HTMLFormElement, key: Credential) => void;
}) {
  const placeholder = () => (props.saved ? t("devices.ssh.credentialSaved") : "");
  return (
    <div class="ssh-machine-credential">
      <label class="field">
        <span>{props.label}</span>
        <Show
          when={props.multiline}
          fallback={
            <input
              {...SECRET_INPUT_PROPS}
              class="settings-input"
              type="password"
              name={props.name}
              disabled={props.disabled}
              placeholder={placeholder()}
            />
          }
        >
          <textarea
            {...SECRET_INPUT_PROPS}
            class="settings-input"
            rows={4}
            name={props.name}
            disabled={props.disabled}
            placeholder={placeholder()}
          />
        </Show>
      </label>
      <Show when={props.saved}>
        <button
          type="button"
          class="btn btn--sm"
          aria-label={t("devices.ssh.credentialRemove", { name: props.label })}
          disabled={props.disabled}
          onClick={(event) => {
            const form = event.currentTarget.form;
            if (form) {
              props.onRemove(form, props.name);
            }
          }}
        >
          {t("devices.inventory.remove")}
        </button>
      </Show>
    </div>
  );
}

export function SshMachineForm(props: {
  config?: RuntimeConfigCapability;
  machine?: Machine;
  hidden?: boolean;
  onBusyChange?: (busy: boolean) => void;
  close: () => void;
}) {
  const id = createUniqueId();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [name, setName] = createSignal(() => props.machine?.name ?? "");
  const [removed, setRemoved] = createSignal<readonly Credential[]>([]);
  const saved = (key: Credential) =>
    Boolean(props.machine?.credentials.includes(key)) && !removed().includes(key);
  function removeCredential(form: HTMLFormElement, key: Credential) {
    const fields: Credential[] = key === "identityData" ? [key, "identityPassphrase"] : [key];
    for (const field of fields) {
      const input = form.elements.namedItem(field);
      if (input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement) {
        input.value = "";
      }
    }
    setRemoved([...removed(), ...fields.filter(saved)]);
  }

  async function save(form: HTMLFormElement) {
    if (busy() || !props.config) {
      return;
    }
    const data = new FormData(form);
    setError("");
    setBusy(true);
    props.onBusyChange?.(true);
    const edits: CredentialEdits = {};
    for (const key of CREDENTIALS) {
      const value = data.get(key);
      if (typeof value === "string" && value) {
        edits[key] = value;
      } else if (removed().includes(key)) {
        edits[key] = null;
      }
    }
    try {
      await changeMachine(
        props.config,
        props.machine,
        {
          name: name().trim(),
          host: normalizeOptionalString(data.get("host")) ?? "",
          user: normalizeOptionalString(data.get("user")) ?? "",
          port: Number(data.get("port")),
          edits,
        },
        () => !form.isConnected,
      );
      if (form.isConnected) {
        props.close();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("devices.ssh.failed"));
    } finally {
      setBusy(false);
      props.onBusyChange?.(false);
    }
  }
  return (
    <>
      <div class="oc-dialog__body" hidden={props.hidden}>
        <form
          id={id}
          class="ssh-machine-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <label class="field">
            <span>{t("devices.ssh.name")}</span>
            <input
              class="settings-input"
              aria-label={t("devices.ssh.name")}
              disabled={busy()}
              required
              maxlength={48}
              value={name()}
              onInput={(event) => setName(event.currentTarget.value)}
            />
            <small>{t("devices.ssh.example", { name: name().trim() || "Lab" })}</small>
          </label>
          <div class="ssh-machine-address">
            <label class="field">
              <span>{t("devices.ssh.host")}</span>
              <input
                class="settings-input"
                disabled={busy()}
                required
                name="host"
                ref={liveValue(() => props.machine?.host ?? "")}
                autocapitalize="none"
              />
            </label>
            <label class="field">
              <span>{t("devices.ssh.port")}</span>
              <input
                class="settings-input"
                disabled={busy()}
                required
                type="number"
                min="1"
                max="65535"
                name="port"
                ref={liveValue(() => String(props.machine?.port ?? 22))}
              />
            </label>
          </div>
          <label class="field">
            <span>{t("devices.ssh.user")}</span>
            <input
              class="settings-input"
              disabled={busy()}
              required
              name="user"
              ref={liveValue(() => props.machine?.user ?? "")}
              autocapitalize="none"
            />
          </label>
          <details
            class="ssh-machine-credentials"
            open={Boolean(props.machine?.credentials.length)}
          >
            <summary>{t("devices.ssh.credentials")}</summary>
            <small>{t("devices.ssh.credentialsHint", { example: "${LAB_SSH_PASSWORD}" })}</small>
            <CredentialField
              name="password"
              label={t("devices.ssh.password")}
              disabled={busy()}
              saved={saved("password")}
              onRemove={removeCredential}
            />
            <CredentialField
              name="identityData"
              label={t("devices.ssh.privateKey")}
              multiline
              disabled={busy()}
              saved={saved("identityData")}
              onRemove={removeCredential}
            />
            <CredentialField
              name="identityPassphrase"
              label={t("devices.ssh.passphrase")}
              disabled={busy()}
              saved={saved("identityPassphrase")}
              onRemove={removeCredential}
            />
          </details>
          <Show
            when={error()}
            fallback={
              <div class="ssh-machine-note">
                <Icon name="key" />
                {t("devices.ssh.keyHint")}
              </div>
            }
          >
            <InlineAlert tone="danger" role="alert">
              {error()} <LearnMoreLink url={SSH_HELP} />
            </InlineAlert>
          </Show>
        </form>
      </div>
      <openclaw-modal-actions class="oc-dialog__footer" hidden={props.hidden}>
        <button type="button" class="btn" onClick={() => props.close()}>
          {t("common.cancel")}
        </button>
        <button type="submit" form={id} class="btn primary" disabled={busy() || !props.config}>
          {busy()
            ? t("devices.ssh.checking")
            : props.machine
              ? t("common.save")
              : t("devices.ssh.save")}
        </button>
      </openclaw-modal-actions>
    </>
  );
}

export function SshNodeEntry(props: {
  basePath?: string;
  onEdit?: (machine: Machine) => void;
  name: string;
  config?: RuntimeConfigCapability;
  saved: Record<string, unknown> | null;
}) {
  const entry = createMemo(() => machineIn(props.saved ?? {}, props.name));
  const needsAccess = createMemo(() => {
    const agents = resolveConfigAgents(props.saved);
    const allows = (agent?: Record<string, unknown>) =>
      allowsSshMachine(readAllowedSshMachines(props.saved, agent), props.name);
    return (
      entry() !== undefined &&
      !(agents.length === 0 ? allows() : agents.some(({ record }) => allows(record)))
    );
  });
  const [error, setError] = createSignal("");
  async function remove(machine: Machine, button: HTMLButtonElement) {
    const confirmed = await showConfirmDialog({
      title: t("devices.ssh.removeTitle", { name: machine.name }),
      message: t("devices.ssh.removeHint"),
      confirmLabel: t("devices.inventory.remove"),
      danger: true,
    });
    if (confirmed && button.isConnected && props.config) {
      setError("");
      try {
        await changeMachine(props.config, machine);
      } catch (err) {
        setError(err instanceof Error ? err.message : t("devices.ssh.failed"));
      }
    }
  }
  return (
    <>
      <DeviceDisclosure
        setting={`gateway.nodes.ssh.${props.name}`}
        name={props.name}
        meta={[
          entry()
            ? `SSH · ${entry()!.user}@${formatHostForUrl(entry()!.host)}${entry()!.port === 22 ? "" : ":" + entry()!.port}`
            : "SSH",
          ...(needsAccess() ? [t("devices.ssh.noAccess")] : []),
        ]}
      >
        <Show when={entry()}>
          {(item) => (
            <>
              <span class="settings-row__desc">
                <Show
                  when={needsAccess()}
                  fallback={t("devices.ssh.example", { name: item().name })}
                >
                  {t("devices.ssh.accessHint")}{" "}
                  <a href={pathForRoute("agents", props.basePath)}>
                    {t("devices.ssh.accessAction")}
                  </a>
                </Show>
              </span>
              <div class="device-entry__actions">
                <button class="btn" onClick={() => props.onEdit?.(item())}>
                  {t("devices.ssh.editAction")}
                </button>
                <button
                  class="btn danger"
                  disabled={!props.config}
                  onClick={(event) => void remove(item(), event.currentTarget)}
                >
                  {t("devices.inventory.removeAction")}
                </button>
              </div>
              <Show when={error()}>
                <InlineAlert tone="danger" role="alert">
                  {error()}
                </InlineAlert>
              </Show>
            </>
          )}
        </Show>
      </DeviceDisclosure>
    </>
  );
}

export function SshEditor(props: {
  config?: RuntimeConfigCapability;
  saved: boolean;
  machine: Machine;
  close: () => void;
}) {
  return (
    <openclaw-modal-dialog label={t("devices.ssh.edit")} onModal-cancel={() => props.close()}>
      <section class="oc-dialog device-pair-setup">
        <header class="oc-dialog__header">
          <h2 class="oc-dialog__title">{t("devices.ssh.edit")}</h2>
          <IconButton icon="x" label={t("common.dismiss")} onClick={() => props.close()} />
        </header>
        <SshMachineForm
          config={props.saved ? props.config : undefined}
          machine={props.machine}
          close={() => props.close()}
        />
      </section>
    </openclaw-modal-dialog>
  );
}
