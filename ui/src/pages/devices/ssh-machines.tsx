import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import type { ExecToolConfig } from "../../../../src/config/types.tools.ts";
import { formatHostForUrl } from "../../../../src/infra/net/hostname.ts";
import { showConfirmDialog } from "../../components/confirm-dialog.ts";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { LearnMoreLink, SettingsSection } from "../../components/solid/settings-ui.tsx";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { liveValue } from "../../lib/reactive/live-value.ts";
import { DeviceDisclosure } from "./view-shared.tsx";

type Machine = NonNullable<ExecToolConfig["machines"]>[string] & { name: string };
export const SSH_HELP = "https://docs.openclaw.ai/nodes/node-exec#ssh-machines";

function machinesIn(config: Readonly<Record<string, unknown>>) {
  const exec = asNullableRecord(asNullableRecord(config.tools)?.exec);
  return Object.entries(asNullableRecord(exec?.machines) ?? {}).flatMap(([name, value]) => {
    const saved = asNullableRecord(value);
    return typeof saved?.host === "string" &&
      typeof saved.user === "string" &&
      typeof saved.port === "number"
      ? [{ name, host: saved.host, user: saved.user, port: saved.port }]
      : [];
  });
}

async function changeMachine(config: RuntimeConfigCapability, previous?: Machine, next?: Machine) {
  const saved = await config.patchFromSnapshot((base) => {
    const machines = machinesIn(base);
    if (
      previous &&
      !machines.some(
        (item) =>
          item.name === previous.name &&
          item.user === previous.user &&
          item.host === previous.host &&
          item.port === previous.port,
      )
    ) {
      return { error: t("devices.ssh.changed") };
    }
    const changes: Record<string, unknown> = Object.create(null);
    if (previous && previous.name !== next?.name) {
      changes[previous.name] = null;
    }
    if (next) {
      const { name, ...settings } = next;
      if (name !== previous?.name && machines.some((item) => item.name === name)) {
        return { error: t("devices.ssh.duplicate") };
      }
      changes[name] = settings;
    }
    return {
      options: { note: "Update SSH machines", raw: { tools: { exec: { machines: changes } } } },
    };
  });
  if (!saved) {
    throw new Error(config.state.lastError ?? t("devices.ssh.failed"));
  }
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
  async function save(form: HTMLFormElement) {
    if (busy() || !props.config) {
      return;
    }
    const data = new FormData(form);
    setError("");
    setBusy(true);
    props.onBusyChange?.(true);
    try {
      await changeMachine(props.config, props.machine, {
        name: name().trim(),
        host: normalizeOptionalString(data.get("host")) ?? "",
        user: normalizeOptionalString(data.get("user")) ?? "",
        port: Number(data.get("port")),
      });
      if (form.isConnected) {
        props.close();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("devices.ssh.failed"));
    } finally {
      setBusy(false);
      if (form.isConnected) {
        props.onBusyChange?.(false);
      }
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
        <button type="button" class="btn" disabled={busy()} onClick={() => props.close()}>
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

export function SshMachines(props: {
  config?: RuntimeConfigCapability;
  saved: Record<string, unknown> | null;
}) {
  const machines = createMemo(() => machinesIn(props.saved ?? {}));
  const [editing, setEditing] = createSignal<Machine | undefined>(undefined);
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
      <Show when={props.saved}>
        <SettingsSection
          title={t("devices.ssh.title")}
          description={t(machines().length ? "devices.ssh.hint" : "devices.ssh.empty")}
        >
          <Show when={error()}>
            <InlineAlert tone="danger" role="alert">
              {error()}
            </InlineAlert>
          </Show>
          <For each={machines()} keyed={(machine) => machine.name}>
            {(item) => (
              <DeviceDisclosure
                setting={`tools.exec.machines.${item().name}`}
                name={item().name}
                meta={[
                  `${item().user}@${formatHostForUrl(item().host)}${item().port === 22 ? "" : ":" + item().port}`,
                ]}
              >
                <span class="settings-row__desc">
                  {t("devices.ssh.example", { name: item().name })}
                </span>
                <div class="device-entry__actions">
                  <button class="btn" onClick={() => setEditing(item())}>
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
              </DeviceDisclosure>
            )}
          </For>
        </SettingsSection>
      </Show>
      <Show when={editing()}>
        {(machine) => (
          <openclaw-modal-dialog
            label={t("devices.ssh.edit")}
            onModal-cancel={() => setEditing(undefined)}
          >
            <section class="oc-dialog device-pair-setup">
              <header class="oc-dialog__header">
                <h2 class="oc-dialog__title">{t("devices.ssh.edit")}</h2>
                <IconButton
                  icon="x"
                  label={t("common.dismiss")}
                  onClick={() => setEditing(undefined)}
                />
              </header>
              <SshMachineForm
                config={props.saved ? props.config : undefined}
                machine={machine()}
                close={() => setEditing(undefined)}
              />
            </section>
          </openclaw-modal-dialog>
        )}
      </Show>
    </>
  );
}
