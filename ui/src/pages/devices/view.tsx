import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeNullableString } from "@openclaw/normalization-core/string-coerce";
import type { JSX } from "@solidjs/web";
import {
  createMemo,
  Errored,
  For,
  isPending,
  latest,
  Loading,
  Show,
  omit,
  type Accessor,
} from "solid-js";
import { resolveNodeIdFromCandidates } from "../../../../src/shared/node-match.js";
import {
  ALL_SSH_MACHINES,
  matchesDeniedSshNode,
  sshNodeId,
} from "../../../../src/shared/ssh-nodes.js";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import {
  SettingsEmpty,
  SettingsRow,
  SettingsSection,
  SettingsPage,
  SettingsLoadingSkeleton,
} from "../../components/solid/settings-ui.tsx";
import { registerDevicesEnglish } from "../../i18n/locales/en-devices.ts";
import { formatUiError } from "../../lib/format-error.ts";
import "../../styles/devices.css";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import type { DevicePolicyRead } from "./devices-policy-reads.ts";
import { ExecApprovals, resolveExecApprovalsState } from "./view-exec-approvals.tsx";
import { DeviceInventory } from "./view-inventory-readiness.tsx";
import {
  agentDisplayName,
  PolicyActionRow,
  PolicyFailure,
  readAllowedSshMachines,
  resolveConfigAgents,
  resolveNodeTargets,
} from "./view-shared.tsx";
import type { DevicesProps } from "./view.types.ts";

registerEnglishCatalog(registerDevicesEnglish);

export function DevicesView(props: DevicesProps) {
  const bindingState = createMemo(() => resolveBindingsState(omit(props, "inventorySaving")));
  const approvalsState = createMemo(() =>
    resolveExecApprovalsState(omit(props, "inventorySaving")),
  );
  return (
    <SettingsPage wide={true}>
      {}
      <Show when={props.initialInventoryReady} fallback={<SettingsLoadingSkeleton />}>
        {props.connected && (!props.canManagePairing || !props.canAdmin) ? (
          <InlineAlert tone="info" role="note">
            {t(
              props.roleAllowsAdmin === true
                ? "devices.readOnly.browserPairingRequired"
                : !props.canManagePairing && !props.canAdmin
                  ? "devices.readOnly.pairingAndAdminRequired"
                  : !props.canManagePairing
                    ? "devices.readOnly.pairingRequired"
                    : "devices.readOnly.adminRequired",
            )}
          </InlineAlert>
        ) : undefined}
        <For
          each={[
            props.devicesError,
            props.devicesLoadError,
            props.lastError,
            props.nodesLoadError,
          ].filter(Boolean)}
        >
          {(error) => (
            <InlineAlert tone="danger" role="alert">
              {error}
            </InlineAlert>
          )}
        </For>
        <DeviceInventory {...props} />
        <PolicyRead
          read={props.execApprovalsRead}
          title={t("devices.execApprovals.title")}
          failure={t("devices.execApprovals.loadFailed")}
          onRetry={() => props.onLoadExecApprovals()}
        >
          {(pending) => (
            <ExecApprovals
              {...approvalsState()}
              loading={pending() || approvalsState().loading}
              disabled={pending() || approvalsState().disabled}
            />
          )}
        </PolicyRead>
        <PolicyRead
          read={props.configRead}
          title={t("devices.binding.execNodeBinding")}
          failure={t("devices.binding.loadFailed")}
          onRetry={() => props.onLoadConfig()}
        >
          {(pending) => (
            <Bindings
              {...bindingState()}
              configLoading={pending() || props.configLoading}
              disabled={pending() || bindingState().disabled}
            />
          )}
        </PolicyRead>
      </Show>
    </SettingsPage>
  );
}

function PolicyRead(props: {
  read: DevicePolicyRead;
  title: string;
  failure: string;
  onRetry: () => void;
  children: (pending: Accessor<boolean>) => JSX.Element;
}) {
  return (
    <Errored
      fallback={(error) => (
        <SettingsSection title={props.title}>
          <PolicyFailure
            title={props.failure}
            message={formatUiError(error())}
            onRetry={props.onRetry}
          />
        </SettingsSection>
      )}
    >
      <Loading on={props.read.scope()} fallback={props.children(() => true)}>
        {(latest(props.read.value), null)}
        {props.children(() => isPending(props.read.value))}
      </Loading>
    </Errored>
  );
}

type BindingAgent = BindingState["agents"][number];
type BindingState = ReturnType<typeof resolveBindingsState>;

function resolveBindingsState(input: DevicesProps) {
  return {
    ...input,
    ...resolveAgentBindings(input.configForm),
    ready: Boolean(input.configForm),
    disabled:
      !input.canEditBindings ||
      input.configLoading ||
      input.configSaving ||
      input.configFormMode === "raw",
    nodes: resolveNodeTargets(input.nodes, ["system.run"]),
    inventory: input.nodes,
  };
}

function Bindings(props: BindingState) {
  const supportsBinding = () => props.nodes.length > 0;
  const nodesPending = () => props.loading && props.inventory.length === 0;
  const hasBinding = () =>
    props.defaultBinding !== null || props.agents.some((agent) => agent.binding !== null);
  return (
    <SettingsSection
      title={t("devices.binding.execNodeBinding")}
      description={t("devices.binding.execNodeBindingSubtitle")}
    >
      {props.configFormMode === "raw" ? (
        <PolicyActionRow description={t("devices.binding.formModeHint")} />
      ) : undefined}
      {!props.ready ? (
        props.configLoading ? (
          <SettingsLoadingSkeleton rows={1} />
        ) : (
          <PolicyActionRow description={t("devices.binding.loadConfigHint")}>
            <button class="btn" disabled={!props.connected} onClick={() => props.onLoadConfig()}>
              {t("common.loadConfig")}
            </button>
          </PolicyActionRow>
        )
      ) : !supportsBinding() && !hasBinding() ? (
        nodesPending() ? (
          <SettingsLoadingSkeleton rows={1} />
        ) : (
          <SettingsEmpty message={t("devices.binding.noNodes")} />
        )
      ) : (
        <>
          <SettingsRow
            setting="tools.exec.node"
            title={t("devices.binding.defaultBinding")}
            description={
              supportsBinding() || nodesPending() ? (
                t("devices.binding.defaultBindingHint")
              ) : (
                <>
                  {t("devices.binding.defaultBindingHint")} {t("devices.binding.noNodes")}
                </>
              )
            }
            control={<BindingSelect {...props} agent={null} />}
          />
          <For each={props.agents} keyed={(agent) => agent.id}>
            {(agent) => <AgentBinding {...props} agent={agent()} />}
          </For>
        </>
      )}
    </SettingsSection>
  );
}

function AgentBinding(props: BindingState & { agent: BindingAgent }) {
  return (
    <SettingsRow
      setting={`devices.agentBinding.${props.agent.id}`}
      title={agentDisplayName(props.agent)}
      description={props.agent.isDefault ? t("devices.binding.defaultAgent") : undefined}
      control={<BindingSelect {...props} agent={props.agent} />}
    />
  );
}

function BindingSelect(props: BindingState & { agent: BindingAgent | null }) {
  const isDefault = () => props.agent === null;
  const sentinel = () => (isDefault() ? "" : "__default__");
  const selected = () =>
    isDefault() ? (props.defaultBinding ?? "") : (props.agent?.binding ?? "__default__");
  const inventory = createMemo(() => {
    const allowed = props.agent?.allowedSsh;
    return allowed
      ? props.inventory.filter(
          (node) => !node.nodeId.startsWith("ssh:") || allowed.has(node.nodeId),
        )
      : props.inventory;
  });
  const denied = createMemo(() => props.inventory.filter((node) => !inventory().includes(node)));
  const defaultUnavailable = () => {
    const binding = props.defaultBinding;
    return binding?.startsWith("ssh:")
      ? !targets().some((node) => node.id === binding)
      : Boolean(binding && matchesDeniedSshNode(inventory(), denied(), binding));
  };
  const targets = createMemo(() =>
    props.agent?.allowedSsh ? resolveNodeTargets(inventory(), ["system.run"]) : props.nodes,
  );
  const options = createMemo(() => {
    const value = selected();
    let resolvedId: string | undefined;
    if (value !== sentinel()) {
      try {
        if (!matchesDeniedSshNode(inventory(), denied(), value)) {
          resolvedId = resolveNodeIdFromCandidates(inventory(), value);
        }
      } catch {}
    }
    const result = targets().map((node) => ({
      label: node.label,
      id: node.id === resolvedId ? value : node.id,
      disabled: false,
    }));
    if (value !== sentinel() && !result.some((node) => node.id === value)) {
      result.push({
        id: value,
        label: `${value} (${t("devices.binding.unavailable")})`,
        disabled: true,
      });
    }
    return result;
  });

  return (
    <SettingsSelect
      aria-label={t(isDefault() ? "devices.binding.node" : "devices.binding.binding")}
      value={selected()}
      disabled={props.disabled || (targets().length === 0 && selected() === sentinel())}
      onChange={(event) => {
        const value = event.currentTarget.value.trim();
        if (props.agent === null) {
          props.onBindDefault(value || null);
        } else {
          props.onBindAgent(props.agent.id, value === "__default__" ? null : value);
        }
      }}
      options={[
        {
          value: sentinel(),
          label: isDefault()
            ? t("devices.binding.anyNode")
            : t("devices.binding.useDefaultValue", {
                node: defaultUnavailable()
                  ? t("devices.binding.unavailable")
                  : (props.defaultBinding ?? t("devices.binding.anyNode")),
              }),
        },
        ...options().map((node) => ({
          value: node.id,
          label: node.label,
          disabled: node.disabled,
        })),
      ]}
    />
  );
}

function resolveAgentBindings(config: Record<string, unknown> | null) {
  const allowedSsh = (agent?: Record<string, unknown>) => {
    const allowed = readAllowedSshMachines(config, agent);
    return allowed.includes(ALL_SSH_MACHINES) ? undefined : new Set(allowed.map(sshNodeId));
  };
  const fallbackAgent = {
    id: "main",
    name: undefined,
    isDefault: true,
    binding: null,
    allowedSsh: allowedSsh(),
  };
  if (!config) {
    return { defaultBinding: null, agents: [fallbackAgent] };
  }
  const tools = isRecord(config.tools) ? config.tools : {};
  const exec = isRecord(tools.exec) ? tools.exec : {};
  const defaultBinding = normalizeNullableString(exec.node);

  const agents = resolveConfigAgents(config).map((entry) => {
    const toolsEntry = isRecord(entry.record.tools) ? entry.record.tools : {};
    const execEntry = isRecord(toolsEntry.exec) ? toolsEntry.exec : {};
    return {
      id: entry.id,
      name: entry.name,
      isDefault: entry.isDefault,
      binding: normalizeNullableString(execEntry.node),
      allowedSsh: allowedSsh(entry.record),
    };
  });

  return { defaultBinding, agents: agents.length === 0 ? [fallbackAgent] : agents };
}
