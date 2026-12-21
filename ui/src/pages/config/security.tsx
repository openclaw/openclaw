import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For } from "solid-js";
import type { ApplicationContext } from "../../app/context.ts";
import type { ConfigFormProps } from "../../components/config-form.shared.ts";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import {
  SettingsNavRow,
  SettingsPage,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
  SettingsToggleRow,
  SettingsValue,
} from "../../components/solid/settings-ui.tsx";
import { registerPreferencesEnglish } from "../../i18n/locales/en-preferences.ts";
import { PROFILE_OPTIONS } from "../../lib/agents/tool-catalog.ts";
import type { GatewayConnectionScope } from "../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { useGatewayPage } from "../../lib/reactive/gateway-page.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { gatewayCommandDefaults } from "./gateway-command-defaults.ts";
import {
  extractQuickSettingsSecurity,
  type ExecApprovalDefaults,
  type GatewayNetworkAccess,
} from "./security-model.ts";

registerEnglishCatalog(registerPreferencesEnglish);

export type SecurityViewProps = {
  security: ReturnType<typeof extractQuickSettingsSecurity>;
  configBusy: boolean;
  configLoaded?: boolean;
  onOpenGatewaySettings?: () => void;
  onOpenDevices?: () => void;
  onBrowserEnabledToggle?: (enabled: boolean) => void;
  onToolProfileChange?: (profile: string) => void;
  onOpenApprovals?: () => void;
  buildEditor: (curatedSections: ConfigFormProps["curatedSections"]) => JSX.Element;
};

const GATEWAY_AUTH_VALUES = ["none", "token", "password", "trusted-proxy", "unknown"];

function knownValueLabel(values: readonly string[], group: string, value: string) {
  return values.includes(value) ? t(`quickSettings.security.${group}.${value}`) : value;
}

function ReservedText(props: { reserve: string[]; children?: string }) {
  return (
    <span class="security-page__reserved-text">
      <For each={props.reserve}>{(text) => <span aria-hidden="true" data-reserve={text} />}</For>
      <span>{props.children}</span>
    </span>
  );
}

function networkAccessDetail(access: GatewayNetworkAccess) {
  switch (access.kind) {
    case "unknown":
      return (
        <ReservedText reserve={[t("quickSettings.security.networkAccessDetail.configured")]} />
      );
    case "custom":
      return t("quickSettings.security.networkAccessDetail.configuredHost", { host: access.host });
    case "via":
      return t("quickSettings.security.networkAccessDetail.via", { host: access.host });
    case "reportedTailnet":
    case "reportedHost":
      return t("quickSettings.security.networkAccessDetail.listening", { host: access.host });
    case "reportedLoopback":
    case "reportedAllInterfaces":
      return undefined;
    case "reportedServe":
    case "reportedFunnel":
      return t(`quickSettings.security.networkAccessDetail.${access.kind}`);
    default:
      return t("quickSettings.security.networkAccessDetail.configured");
  }
}

function networkAccessStatus(access: GatewayNetworkAccess, gatewayAuth: string) {
  if (access.kind === "funnel" || access.kind === "reportedFunnel") {
    return "warn";
  }
  if (access.kind === "reportedLoopback") {
    return "ok";
  }
  if (access.kind === "unknown" || access.kind === "default" || access.kind === "loopback") {
    return null;
  }
  if (gatewayAuth === "none") {
    return "warn";
  }
  return access.kind === "reportedServe" || access.kind === "reportedTailnet" ? "ok" : null;
}

function GatewayAccessSection(props: SecurityViewProps) {
  const gatewayAuthLabel = () =>
    knownValueLabel(GATEWAY_AUTH_VALUES, "gatewayAuthValue", props.security.gatewayAuth);
  const networkAccessLabel = () =>
    t(`quickSettings.security.networkAccessValue.${props.security.networkAccess.kind}`);
  const networkStatus = () =>
    networkAccessStatus(props.security.networkAccess, props.security.gatewayAuth);
  return (
    <SettingsSection title={t("quickSettings.security.accessTitle")}>
      <SettingsNavRow
        setting="securityPage.gatewayAuth"
        title={t("quickSettings.security.gatewayAuth")}
        control={
          props.security.gatewayAuth === "none" ? (
            <SettingsStatus kind="warn" label={gatewayAuthLabel()} />
          ) : props.security.gatewayAuthReported ? (
            <SettingsStatus kind="ok" label={gatewayAuthLabel()} />
          ) : (
            <SettingsValue value={gatewayAuthLabel()} />
          )
        }
        onClick={() => props.onOpenGatewaySettings?.()}
      />
      <SettingsNavRow
        setting="securityPage.networkAccess"
        title={t("quickSettings.security.networkAccess")}
        description={networkAccessDetail(props.security.networkAccess)}
        control={
          networkStatus() ? (
            <SettingsStatus kind={networkStatus() ?? "muted"} label={networkAccessLabel()} />
          ) : (
            <SettingsValue
              value={
                <ReservedText reserve={[t("quickSettings.security.networkAccessValue.unknown")]}>
                  {networkAccessLabel()}
                </ReservedText>
              }
            />
          )
        }
        onClick={() => props.onOpenGatewaySettings?.()}
      />
      <SettingsNavRow
        setting="securityPage.devices"
        title={t("tabs.devices")}
        onClick={() => props.onOpenDevices?.()}
      />
    </SettingsSection>
  );
}

function AgentCapabilitiesSection(props: SecurityViewProps) {
  const unread = () => props.configLoaded === false;
  const profile = () => props.security.toolProfile;
  const isKnownProfile = () => PROFILE_OPTIONS.some((option) => option.id === profile());
  const profileOptions = () => [
    { value: "", label: t("quickSettings.security.toolProfileUnset") },
    ...PROFILE_OPTIONS.map((item) => ({ value: item.id, label: t(item.labelKey) })),
    ...(profile() && !isKnownProfile() ? [{ value: profile(), label: profile() }] : []),
  ];
  const profileDescription = (id: string) =>
    t(`quickSettings.security.toolProfileDescription.${id}`);
  const defaults = createMemo(() => gatewayCommandDefaults(props.security.execPolicy));
  return (
    <SettingsSection title={t("quickSettings.security.agentsTitle")}>
      <SettingsNavRow
        setting="securityPage.execPolicy"
        title={defaults().title}
        description={defaults().description}
        control={<SettingsValue value={defaults().value} />}
        onClick={() => props.onOpenDevices?.()}
      />
      <SettingsRow
        setting="tools.profile"
        title={t("quickSettings.security.toolProfile")}
        description={
          <ReservedText
            reserve={["default", ...PROFILE_OPTIONS.map(({ id }) => id), "custom"].map(
              profileDescription,
            )}
          >
            {unread()
              ? undefined
              : profileDescription(
                  profile() === "" ? "default" : isKnownProfile() ? profile() : "custom",
                )}
          </ReservedText>
        }
        stackedOnNarrow
        control={
          <SettingsSelect
            aria-label={t("quickSettings.security.toolProfile")}
            value={unread() ? "" : profile()}
            options={unread() ? [{ value: "", label: t("common.unknown") }] : profileOptions()}
            disabled={unread() || props.configBusy}
            onChange={(event) => props.onToolProfileChange?.(event.currentTarget.value)}
          />
        }
      />
      <SettingsToggleRow
        setting="browser.enabled"
        title={t("quickSettings.security.browserEnabled")}
        checked={props.security.browserEnabled}
        disabled={unread() || props.configBusy}
        actions={unread() ? <SettingsValue value={t("common.unknown")} /> : undefined}
        controlClass={unread() ? "security-page__unknown-toggle" : undefined}
        onChange={(enabled) => props.onBrowserEnabledToggle?.(enabled)}
      />
      <SettingsNavRow
        setting="securityPage.approvals"
        title={t("tabs.approvals")}
        onClick={() => props.onOpenApprovals?.()}
      />
    </SettingsSection>
  );
}

const SWITCHED_GROUPS = new Set(["approvals.exec", "approvals.plugin", "security.installPolicy"]);

function summarizeSwitchedGroup(path: Array<string | number>, value: unknown) {
  if (!SWITCHED_GROUPS.has(path.join("."))) {
    return null;
  }
  return (
    <SettingsValue
      value={t(asNullableRecord(value)?.enabled === true ? "common.enabled" : "common.disabled")}
    />
  );
}

export function Security(props: SecurityViewProps) {
  return (
    <section class="security-page">
      <SettingsPage>
        <GatewayAccessSection {...props} />
        <AgentCapabilitiesSection {...props} />
      </SettingsPage>
      {props.buildEditor({
        approvals: {
          label: t("quickSettings.security.forwardingTitle"),
          summarizeObject: summarizeSwitchedGroup,
        },
        security: {
          label: t("quickSettings.security.policiesTitle"),
          summarizeObject: summarizeSwitchedGroup,
        },
      })}
    </section>
  );
}

function gatewayUrlHost(gatewayUrl: string | undefined): string | null {
  try {
    return gatewayUrl ? new URL(gatewayUrl).hostname : null;
  } catch {
    return null;
  }
}

export function SecurityPage(props: {
  context: ApplicationContext;
  configBusy: boolean;
  configObject: Record<string, unknown>;
  configLoaded?: boolean;
  gatewayUrl?: string;
  buildEditor: SecurityViewProps["buildEditor"];
}) {
  const [execApprovalDefaults, setExecApprovalDefaults] = createSignal<ExecApprovalDefaults | null>(
    null,
    { ownedWrite: true },
  );
  let requestedScope: GatewayConnectionScope | null = null;
  const clearHostPolicy = () => {
    requestedScope = null;
    setExecApprovalDefaults(null);
  };
  const connection = useGatewayPage({
    getGateway: () => props.context.gateway,
    invalidateRequests: clearHostPolicy,
    onSnapshot: ({ snapshot }) => {
      if (!canCallGatewayMethod(snapshot, "exec.approvals.get", "operator.admin")) {
        clearHostPolicy();
        return;
      }
      if (requestedScope && connection.isCurrent(requestedScope)) {
        return;
      }
      const scope = connection.capture();
      if (!scope) {
        return;
      }
      requestedScope = scope;
      void scope.client
        .request<{ resolvedDefaults?: ExecApprovalDefaults }>("exec.approvals.get", {})
        .then((result) => {
          if (
            requestedScope === scope &&
            connection.isCurrent(scope) &&
            canCallGatewayMethod(connection.snapshot, "exec.approvals.get", "operator.admin")
          ) {
            setExecApprovalDefaults(result.resolvedDefaults ?? null);
          }
        })
        .catch(() => undefined);
    },
  });
  return (
    <Security
      security={extractQuickSettingsSecurity(props.configObject, {
        configLoaded: props.configLoaded,
        authMode: props.context.gateway.snapshot.hello?.snapshot?.authMode,
        connectedHost: gatewayUrlHost(props.gatewayUrl),
        bindHost: props.context.gateway.snapshot.hello?.snapshot?.bindHost,
        tailscaleMode: props.context.gateway.snapshot.hello?.snapshot?.tailscaleMode,
        execApprovalDefaults: execApprovalDefaults(),
      })}
      configBusy={props.configBusy}
      configLoaded={props.configLoaded}
      onOpenGatewaySettings={() => props.context.navigate("infrastructure")}
      onOpenDevices={() => props.context.navigate("devices")}
      onOpenApprovals={() => props.context.navigate("approvals")}
      onBrowserEnabledToggle={(enabled) =>
        enabled
          ? props.context.runtimeConfig.removeFormValue(["browser", "enabled"])
          : props.context.runtimeConfig.patchForm(["browser", "enabled"], false)
      }
      onToolProfileChange={(profile) =>
        profile
          ? props.context.runtimeConfig.patchForm(["tools", "profile"], profile)
          : props.context.runtimeConfig.removeFormValue(["tools", "profile"])
      }
      buildEditor={props.buildEditor}
    />
  );
}
