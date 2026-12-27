import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { NodeListNode } from "../../../../src/shared/node-list-types.js";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsStatus, type SettingIdentifier } from "../../components/solid/settings-ui.tsx";
import { formatList } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";

type NodeTargetOption = {
  id: string;
  label: string;
};

type ConfigAgentOption = {
  id: string;
  name?: string;
  isDefault: boolean;
  record: Record<string, unknown>;
};

export function resolveConfigAgents(config: Record<string, unknown> | null): ConfigAgentOption[] {
  const agentsNode = isRecord(config?.agents) ? config.agents : null;
  const entries = isRecord(agentsNode?.entries) ? agentsNode.entries : {};
  const defaults = isRecord(agentsNode?.defaults) ? agentsNode.defaults : null;
  const systemAgent = isRecord(defaults?.systemAgent) ? defaults.systemAgent : null;
  const ownerId = normalizeOptionalString(systemAgent?.agentId);
  const soleAgentId = Object.keys(entries).length === 1 ? Object.keys(entries)[0] : undefined;
  const agents: ConfigAgentOption[] = [];

  for (const [id, entry] of Object.entries(entries)) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = normalizeOptionalString(entry.name);
    const isDefault = id === (ownerId ?? soleAgentId);
    agents.push({ id, name, isDefault, record: entry });
  }

  return agents;
}

function readMachineList(scope: Record<string, unknown> | null): string[] | undefined {
  const tools = isRecord(scope?.tools) ? scope.tools : {};
  const exec = isRecord(tools.exec) ? tools.exec : {};
  return Array.isArray(exec.allowMachines)
    ? exec.allowMachines.filter((name): name is string => typeof name === "string")
    : undefined;
}

export function readAllowedSshMachines(
  config: Record<string, unknown> | null,
  agent?: Record<string, unknown>,
): string[] {
  return (agent && readMachineList(agent)) ?? readMachineList(config) ?? [];
}

export function resolveNodeTargets(
  nodes: readonly NodeListNode[],
  requiredCommands: string[],
): NodeTargetOption[] {
  const list: NodeTargetOption[] = [];

  for (const node of nodes) {
    const advertised = new Set(node.commands ?? []);
    const supports = requiredCommands.every((command) => advertised.has(command));
    if (!supports) {
      continue;
    }

    const nodeId = normalizeOptionalString(node.nodeId) ?? "";
    if (!nodeId) {
      continue;
    }
    const displayName = normalizeOptionalString(node.displayName) ?? nodeId;
    list.push({
      id: nodeId,
      label: displayName === nodeId ? nodeId : `${displayName} · ${nodeId}`,
    });
  }

  list.sort((a, b) => a.label.localeCompare(b.label));
  return list;
}

export function DeviceFact(props: {
  label: string;
  children: JSX.Element;
  class?: string | string[];
  title?: string;
  valueTitle?: string;
  mono?: boolean;
}) {
  return (
    <div
      class={["device-fact", props.class, { "device-fact--mono": props.mono }]}
      title={props.title}
    >
      <dt>{props.label}</dt>
      <dd title={props.valueTitle}>{props.children}</dd>
    </div>
  );
}

export function DeviceIdentityFacts(props: { id: string; remoteIp?: string }) {
  return (
    <>
      <DeviceFact label={t("devices.inventory.deviceIdLabel")} valueTitle={props.id}>
        <span class="device-fact__id">
          <span>{props.id}</span>
          <CopyButton
            text={props.id}
            idleLabel={t("devices.inventory.copyDeviceId")}
            iconFeedback
          />
        </span>
      </DeviceFact>
      <Show when={props.remoteIp}>
        <DeviceFact label={t("devices.inventory.remoteIpLabel")} mono>
          {props.remoteIp}
        </DeviceFact>
      </Show>
    </>
  );
}

const COMMAND_LINE_LIMIT = 16;

function CappedList(props: { values: readonly string[] }) {
  const visible = () => props.values.slice(0, COMMAND_LINE_LIMIT);
  const overflow = () => props.values.length - visible().length;
  return (
    <>
      {formatList(visible())}
      {overflow() > 0 ? ` +${overflow()}` : ""}
    </>
  );
}

export function CommandFact(props: { values: readonly string[] }) {
  return (
    <Show when={props.values.length > 0}>
      <DeviceFact label={t("devices.inventory.commands")} mono>
        <details>
          <summary>{t("devices.inventory.showDetails")}</summary>
          <CappedList values={props.values} />
        </details>
      </DeviceFact>
    </Show>
  );
}

export function PermissionFact(props: { permissions?: Readonly<Record<string, boolean>> }) {
  const granted = createMemo(() =>
    Object.entries(props.permissions ?? {})
      .filter(([, value]) => value)
      .map(([name]) => name)
      .toSorted(),
  );
  return (
    <Show when={granted().length > 0}>
      <DeviceFact label={t("devices.inventory.permissions")} mono>
        <CappedList values={granted()} />
      </DeviceFact>
    </Show>
  );
}

export function MetaLine(props: { parts: readonly string[]; plain?: boolean }) {
  return (
    <Show when={props.parts.length > 0}>
      <span class={["device-entry__meta", { "settings-row__desc": !props.plain }]}>
        <For each={props.parts}>
          {(part) => (
            <>
              <span class="device-entry__part">{part}</span>{" "}
            </>
          )}
        </For>
      </span>
    </Show>
  );
}

export function DeviceDisclosure(props: {
  setting: SettingIdentifier;
  revealed?: boolean;
  deviceId?: string;
  name: string;
  meta: readonly string[];
  alerts?: JSX.Element;
  status?: JSX.Element;
  children: JSX.Element;
}) {
  const [hasOpened, setHasOpened] = createSignal(false);
  let details: HTMLDetailsElement;
  onSettled(() => {
    const observer = new MutationObserver(() => {
      if (details.open) {
        setHasOpened(true);
        observer.disconnect();
      }
    });
    observer.observe(details, { attributes: true, attributeFilter: ["open"] });
    return () => observer.disconnect();
  });
  return (
    <details
      ref={(element) => (details = element)}
      class="device-entry"
      data-device-id={props.deviceId}
      onToggle={(event) => {
        if (event.currentTarget.open) {
          setHasOpened(true);
        }
      }}
    >
      <summary id={props.setting} class="settings-row settings-row--nav device-entry__summary">
        <span class="settings-row__text">
          <span class="settings-row__title">{props.name}</span>
          <span class="device-entry__line">
            <MetaLine parts={props.meta} />
            {props.alerts}
          </span>
        </span>
        <span class="settings-row__control">
          <Show when={props.status}>
            <span class="device-entry__status">{props.status}</span>
          </Show>
          <span class="settings-row__chevron">
            <Icon name="chevronDown" />
          </span>
        </span>
      </summary>
      <Show when={hasOpened() || props.revealed}>
        <div class="device-entry__body">{props.children}</div>
      </Show>
    </details>
  );
}

export function PolicyActionRow(props: {
  class?: string;
  title?: JSX.Element;
  description?: JSX.Element;
  children?: JSX.Element;
}) {
  return (
    <div class={["settings-row", "device-policy__action", props.class]} data-settings-info>
      <div class="settings-row__text">
        <Show when={props.title}>
          <span class="settings-row__title">{props.title}</span>
        </Show>
        <Show when={props.description}>
          <span class="settings-row__desc">{props.description}</span>
        </Show>
      </div>
      <Show when={props.children}>
        <div class="settings-row__control">{props.children}</div>
      </Show>
    </div>
  );
}

export function PolicyFailure(props: {
  title: string;
  message: string;
  busy?: boolean;
  onRetry: () => void;
}) {
  return (
    <PolicyActionRow
      title={
        <span role="alert">
          <SettingsStatus kind="danger" label={props.title} />
        </span>
      }
      description={props.message}
    >
      <button class="btn" disabled={props.busy} onClick={() => props.onRetry()}>
        {t("common.retry")}
      </button>
    </PolicyActionRow>
  );
}

export function agentDisplayName(agent: { id: string; name?: string }): string {
  const name = agent.name?.trim();
  if (!name) {
    return agent.id;
  }
  return name.toLowerCase() === agent.id.toLowerCase() ? name : `${name} (${agent.id})`;
}
