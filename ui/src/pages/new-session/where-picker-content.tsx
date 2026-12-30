import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  For,
  Loading,
  Show,
  useContext,
} from "solid-js";
import { hasOperatorPairingAccess } from "../../app/operator-access.ts";
import {
  cloudProfileLabel,
  resolveCloudProfileIconData,
} from "../../components/cloud-profile-icon-data.ts";
import { canOpenGatewayHealthChat } from "../../components/sidebar-gateway-health.ts";
import { HeaderSearch } from "../../components/solid/header-search.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { MenuHeading } from "../../components/solid/menu-heading.tsx";
import { StrokeIcon } from "../../components/solid/stroke-icon.tsx";
import { UserFacingError } from "../../lib/format-error.ts";
import { prettifyPlatform } from "../../lib/platform-label.ts";
import { t } from "../../lib/reactive/i18n.ts";
import {
  resolveSessionNavigationAgentId,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import { nativeListener } from "../../lib/solid-native-listener.ts";
import { SessionMenuItem, CloudProfileMenuItems } from "./cloud-target-view.tsx";
import { cloudMachinesForOs, defaultCloudOs } from "./discovery.ts";
import type { SuggestedProfileAdoption } from "./draft-suggested-cloud-profile.ts";
import {
  environmentPlacementRuntime,
  environmentCloudDisabledReason,
} from "./hosted-environments.ts";
import { PickerNavigation, pickerOptionRef } from "./picker-navigation.ts";
import { createPickerScrollRef, PickerSkeleton } from "./picker.tsx";
import { environmentCapabilityLabels } from "./place-facts.ts";
import { DevicePoolIcon, EnvironmentDeviceIcon } from "./where-chip-icons.tsx";
import type { WhereChipProps } from "./where-chip.tsx";

function ConnectDeviceIcon() {
  return (
    <StrokeIcon>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v8M8 12h8" />
    </StrokeIcon>
  );
}
function EnvironmentHeading(props: {
  label: string;
  action: "connect-machine" | "manage-cloud-workers";
  disabled: boolean;
  onAction: (() => void) | undefined;
}) {
  return (
    <MenuHeading
      class="new-session-page__environment-heading"
      label={props.label}
      trailing={
        <Show when={props.onAction}>
          <button
            type="button"
            class="oc-menu-heading__action"
            data-action={props.action}
            aria-label={t(
              props.action === "connect-machine"
                ? "newSession.connectMachine"
                : "newSession.manageCloudWorkers",
            )}
            disabled={props.disabled}
            ref={nativeListener("click", () => props.onAction?.())}
          >
            <ConnectDeviceIcon />
          </button>
        </Show>
      }
    />
  );
}

export function WherePickerContent(props: Omit<WhereChipProps, "ref">) {
  const navigation = useContext(PickerNavigation);
  const autoRef = pickerOptionRef();
  const setupRef = pickerOptionRef();
  const [saving, setSaving] = createOptimistic(false);
  const presentAdoption = action(function* (request: SuggestedProfileAdoption) {
    if (request.isCurrent()) {
      setSaving(true);
    }
    yield Promise.race([request.completion, request.retired]);
  });
  const [suggestionOs, setSuggestionOs] = createSignal<{ id: string; os: string }>();
  const findSuggestion = (id: string) =>
    props.params.gateway.suggestedProfiles.find((entry) => entry.id === id);
  const suggestionMachines = (id: string, os?: string) => {
    const suggestion = findSuggestion(id);
    return suggestion ? cloudMachinesForOs(suggestion, os || defaultCloudOs(suggestion)) : [];
  };
  const adoptSuggestedProfile = (id: string, chosenMachine?: string, chosenOs?: string) => {
    const pendingOs = suggestionOs();
    const suggestion = findSuggestion(id);
    const os =
      chosenOs ??
      (pendingOs?.id === id ? pendingOs.os : undefined) ??
      (suggestion ? defaultCloudOs(suggestion) || undefined : undefined);
    const machines = suggestionMachines(id, os);
    const machineId = chosenMachine ?? (machines.length === 1 ? machines[0]!.id : undefined);
    void props.params.place.suggestedCloudProfile.adopt(
      id,
      { ...(os ? { os } : {}), ...(machineId ? { machine: machineId } : {}) },
      (profileId) => {
        if (machineId || os) {
          props.params.place.cloudMachines.applyPending(profileId, machineId, os);
          props.params.onChange();
        }
        setSuggestionOs(undefined);
      },
      (request) => {
        void Promise.resolve()
          .then(() => presentAdoption(request))
          .catch(request.reportError);
      },
    );
  };
  const suggestionHasChoices = (id: string) => {
    const pendingOs = suggestionOs();
    const selectableOs =
      findSuggestion(id)?.operatingSystems?.filter((option) => !option.disabledReason) ?? [];
    return (
      selectableOs.length > 1 ||
      suggestionMachines(id, pendingOs?.id === id ? pendingOs.os : undefined).length > 1
    );
  };
  const selectSuggestionOs = (os: string, id: string) => {
    setSuggestionOs({ id, os });
    const machines = suggestionMachines(id, os);
    if (machines.length <= 1) {
      adoptSuggestedProfile(id, machines[0]?.id, os);
    }
  };
  const suggestionLabel = (profile: {
    id: string;
    providerId: string;
    providerDisplayId?: string;
  }) => {
    const label = resolveCloudProfileIconData(profile).label;
    const shared = props.params.gateway.suggestedProfiles.some(
      (entry) => entry.id !== profile.id && resolveCloudProfileIconData(entry).label === label,
    );
    return shared ? `${label} · ${profile.id}` : label;
  };
  const selectCloudOption = (kind: "os" | "machine", id: string) =>
    props.params.place.cloudMachines[kind === "os" ? "selectOs" : "select"](
      props.params.place.cloudProfileId,
      id,
      props.state.cloudProfiles,
      props.params.submitting || props.params.pendingPlacement,
      props.params.onChange,
    );
  const requestDeviceUpdate = async (nodeId: string) => {
    const client = props.params.context?.gateway.snapshot.client;
    if (!client) {
      throw new UserFacingError(t("common.offline"));
    }
    await client.request("node.update", { nodeId });
    await props.params.gateway.inventory.refresh();
  };
  const investigateUpdate = async (
    device: { deviceId: string; label: string; updateStatus?: { targetVersion?: string } },
    reason: string,
  ) => {
    const context = props.params.context;
    if (!context) {
      throw new UserFacingError(t("common.offline"));
    }
    const { client } = context.gateway.snapshot;
    const agentId = resolveSessionNavigationAgentId(context);
    const created = await context.sessions.createResult(
      { agentId },
      { reconciliation: "background" },
    );
    const { matches, pendingMatches } = context.router.getState();
    if (
      (pendingMatches[0] ?? matches[0])?.routeId !== "new-session" ||
      client !== context.gateway.snapshot.client
    ) {
      return;
    }
    if (!created) {
      throw new UserFacingError(t("common.offline"));
    }
    const { options } = sessionNavigationTarget({
      context,
      face: "chat",
      sessionKey: created.key,
      agentId,
      exactKey: true,
      focusComposer: true,
      draft: t("newSession.updateInvestigatePrompt", {
        device: device.label,
        nodeId: device.deviceId,
        version: device.updateStatus?.targetVersion ?? "",
        reason,
      }),
    });
    context.navigate("chat", options);
  };
  const gatewayIcon = <Icon name="home" />;
  const cloudProfilesCompletion = createMemo(
    () => ({ promise: props.params.gateway.cloudProfilesRead }),
    { equals: (previous, next) => previous.promise === next.promise },
  );
  const cloudProfilesRead = createMemo(() => cloudProfilesCompletion().promise?.then(() => null));
  const inventoryCompletion = createMemo(() => ({ promise: props.params.gateway.inventory.read }), {
    equals: (previous, next) => previous.promise === next.promise,
  });
  const inventoryRead = createMemo(() => inventoryCompletion().promise?.then(() => null));
  const view = createMemo(() => {
    const localName = props.params.gateway.gatewayName.trim() || t("newSession.local");
    const query = props.params.place.browser.environmentQuery
      .trim()
      .toLocaleLowerCase()
      .normalize("NFC");
    const matches = (...values: (string | undefined)[]) =>
      values.some((value) => value?.toLocaleLowerCase().normalize("NFC").includes(query));
    const showLocal = matches(
      t("newSession.local"),
      t("newSession.gatewayHost"),
      props.params.gateway.gatewayName,
    );
    const devices = props.state.devices
      .filter((device) =>
        matches(
          t("newSession.device"),
          t("newSession.yourDevices"),
          device.label,
          device.deviceId,
          ...device.facts,
        ),
      )
      .toSorted((a, b) => Number(b.listedFirst) - Number(a.listedFirst));
    const hosted = props.params.place.modelControl
      .hostedEnvironments()
      .filter((entry) => matches(entry.label, entry.id, t("newSession.hosted")));
    const showHostedSetup = matches("OpenAI Agents API", t("newSession.hosted"));
    const cloudProfiles = props.state.cloudProfiles.filter((profile) =>
      matches(
        t("newSession.cloud"),
        profile.id,
        profile.providerId,
        profile.providerDisplayId,
        resolveCloudProfileIconData(profile).label,
        profile.trust === "disposable"
          ? t("newSession.environmentDisposable")
          : profile.trust === "persistent"
            ? t("newSession.environmentPersistent")
            : undefined,
      ),
    );
    const suggestions = props.params.place.isAdmin()
      ? props.params.gateway.suggestedProfiles.filter((suggestion) =>
          matches(
            t("newSession.cloud"),
            t("newSession.suggestedBackends"),
            suggestion.id,
            suggestion.providerId,
            suggestion.providerDisplayId,
            resolveCloudProfileIconData(suggestion).label,
          ),
        )
      : [];
    const readySuggestions = suggestions.filter((suggestion) => !suggestion.unavailableReason);
    const unavailableSuggestions = suggestions.filter((suggestion) => suggestion.unavailableReason);
    const showSuggestion = suggestions.length > 0;
    const showMissingCloud =
      props.params.place.canWrite() &&
      Boolean(props.params.place.cloudProfileId) &&
      !props.state.cloudProfiles.some(
        (profile) => profile.id === props.params.place.cloudProfileId,
      ) &&
      matches(t("newSession.cloud"), props.params.place.cloudProfileId);
    const showAuto =
      props.state.devices.length > 1 &&
      (devices.length > 0 || matches(t("newSession.autoDeviceChoose"), t("newSession.autoDevice")));
    const autoHelp =
      props.state.autoDeviceDisabledReason ??
      t(
        props.params.place.modelControl.autoPlacementSelectionMode(
          environmentPlacementRuntime(props.params.place.modelControl),
        ) === "eligible-order"
          ? "newSession.autoDeviceHintEligible"
          : "newSession.autoDeviceHint",
      );
    const cloudDisabledReason = environmentCloudDisabledReason(props.params.place.modelControl);
    const hostDisabledReason = props.params.place.modelControl.hostEnvironmentDisabledReason();
    const hostedLoading = props.params.place.modelControl.hostedEnvironmentsLoading();
    const busy =
      props.params.submitting ||
      props.params.place.suggestedCloudProfile.pending ||
      props.params.pendingPlacement;
    return {
      cloudDisabledReason,
      hostDisabledReason,
      hostedLoading,
      localName,
      showLocal,
      devices,
      hosted,
      showHostedSetup,
      cloudProfiles,
      showSuggestion,
      readySuggestions,
      unavailableSuggestions,
      showMissingCloud,
      showAuto,
      autoHelp,
      busy,
    };
  });
  const scrollRef = createPickerScrollRef(
    () => props.params.place.browser.popoverOpen("where"),
    view,
  );
  const busy = () => saving() || view().busy;
  function CloudHeading(heading: { pending?: boolean }) {
    return (
      <EnvironmentHeading
        label={t("newSession.cloud")}
        action="manage-cloud-workers"
        disabled={busy()}
        onAction={
          props.params.place.isAdmin() && !heading.pending
            ? () => {
                props.params.place.browser.close();
                props.params.onNavigate("cloud-workers");
              }
            : undefined
        }
      />
    );
  }
  return (
    <div class="new-session-page__environment-layout new-session-page__picker-navigation">
      <div class="new-session-page__picker-root new-session-page__environment-picker">
        <HeaderSearch
          label={t("newSession.environmentSearchPlaceholder")}
          query={props.params.place.browser.environmentQuery}
          autofocus="popover"
          disabled={busy()}
          inputRef={(node) => navigation?.inputRef(node)}
          onInputKeyDown={(event) => navigation?.keydown(event)}
          onQueryChange={(query) => {
            navigation?.clear();
            props.params.place.browser.changeEnvironmentQuery(query);
          }}
        />
        <div
          class="new-session-page__environment-list new-session-page__picker-scroll"
          ref={scrollRef}
        >
          <Show when={view().showLocal || view().devices.length || view().showAuto}>
            <EnvironmentHeading
              label={t("newSession.yourDevices")}
              action="connect-machine"
              disabled={busy()}
              onAction={props.params.place.isAdmin() ? props.params.onConnectMachine : undefined}
            />
          </Show>
          {view().showAuto ? (
            <openclaw-tooltip class="new-session-page__environment-details" placement="right-start">
              <button
                type="button"
                class="session-menu__item new-session-page__environment-option"
                data-value="auto-device"
                data-popover="close"
                aria-pressed={props.params.place.autoDevice ? "true" : "false"}
                aria-description={view().autoHelp}
                disabled={
                  busy() ||
                  (!props.params.place.autoDevice && Boolean(props.state.autoDeviceDisabledReason))
                }
                ref={[
                  autoRef,
                  nativeListener("click", () => props.params.place.selectDevice("", true)),
                ]}
              >
                <span class="session-menu__icon" aria-hidden="true">
                  <DevicePoolIcon />
                </span>
                <span class="session-menu__text">{t("newSession.autoDeviceChoose")}</span>
                <span class="session-menu__check" aria-hidden="true">
                  {props.params.place.autoDevice ? <Icon name="check" /> : undefined}
                </span>
              </button>
              <div slot="content" class="new-session-page__environment-card">
                <strong>{t("newSession.autoDeviceChoose")}</strong>
                <div class="new-session-page__card-row">
                  <span class="new-session-page__card-icon" aria-hidden="true">
                    <Icon name="info" />
                  </span>
                  <span>{view().autoHelp}</span>
                </div>
              </div>
            </openclaw-tooltip>
          ) : undefined}
          {view().showLocal ? (
            <SessionMenuItem
              item={{
                value: "gateway",
                label: view().localName,
                icon: gatewayIcon,
                summary: t("newSession.runsOnGateway"),
                compact: true,
                checked: props.state.kind === "local",
                disabled: Boolean(view().hostDisabledReason),
                title: view().hostDisabledReason,
                onSelect: () => props.params.place.selectDevice(""),
              }}
              submitting={busy()}
            />
          ) : undefined}
          <For each={view().devices} keyed={(device) => device.deviceId}>
            {(device) => {
              const icon = <EnvironmentDeviceIcon device={device()} />;
              const item = createMemo(() => {
                const current = device();
                return {
                  value: `device:${current.deviceId}`,
                  label: current.label,
                  sub: current.subtitle,
                  icon,
                  platform: current.platform ? prettifyPlatform(current.platform) : undefined,
                  capabilityLabels: environmentCapabilityLabels(current.capabilities),
                  hideDetails: current.hideDetails,
                  remediation: current.remediation,
                  updateStatus: current.updateStatus,
                  onUpdate:
                    current.updateSupported &&
                    hasOperatorPairingAccess(
                      props.params.context?.gateway.snapshot.hello?.auth ?? null,
                    )
                      ? () => requestDeviceUpdate(device().deviceId)
                      : undefined,
                  onInvestigateUpdate:
                    props.params.context &&
                    canOpenGatewayHealthChat(props.params.context.gateway.snapshot)
                      ? (reason: string) => investigateUpdate(device(), reason)
                      : undefined,
                  capacityLabel:
                    current.selectable && current.workerSlots
                      ? t("newSession.concurrentSessionsValue", {
                          used: String(current.workerSlots.total - current.workerSlots.available),
                          total: String(current.workerSlots.total),
                        })
                      : undefined,
                  compact: true,
                  checked:
                    props.state.kind === "device" &&
                    props.params.place.deviceId === current.deviceId,
                  disabled: !current.selectable,
                  title: current.disabledReason,
                  onSelect: () => props.params.place.selectDevice(device().deviceId),
                };
              });
              return <SessionMenuItem item={item()} submitting={busy()} />;
            }}
          </For>
          <Loading
            on={inventoryCompletion()}
            fallback={
              props.params.place.canWrite() && view().devices.length === 0 ? (
                <PickerSkeleton section="devices" />
              ) : undefined
            }
          >
            {inventoryRead()}
          </Loading>
          {view().hosted.length || view().showHostedSetup ? (
            <MenuHeading
              class="new-session-page__environment-heading"
              label={t("newSession.hosted")}
            />
          ) : undefined}
          {
            <For each={view().hosted} keyed={(entry) => entry.id}>
              {(entry) => (
                <SessionMenuItem
                  hosted
                  item={{
                    value: `runtime:${entry().id}`,
                    label: entry().label,
                    icon: <Icon name="cloud" />,
                    compact: true,
                    summary: t("newSession.hostedHint"),
                    selectedSummary: entry().model,
                    checked: props.state.hostedRuntimeId === entry().id,
                    disabled: Boolean(entry().disabledReason),
                    title: entry().disabledReason,
                    onSelect: () => props.params.place.selectHostedEnvironment(entry().id),
                  }}
                  submitting={busy()}
                />
              )}
            </For>
          }
          {view().showHostedSetup && view().hostedLoading ? (
            <PickerSkeleton />
          ) : view().showHostedSetup && !view().hosted.some((entry) => entry.id === "agentsapi") ? (
            <a
              class="session-menu__item new-session-page__environment-option"
              ref={setupRef}
              href="https://docs.openclaw.ai/plugins/agentsapi"
              target="_blank"
              rel="noreferrer"
              aria-description={t("newSession.hostedSetupHint")}
            >
              <span class="session-menu__icon">
                <Icon name="info" />
              </span>
              <span class="session-menu__text">{t("newSession.hostedSetup")}</span>
            </a>
          ) : undefined}
          <Show
            when={view().cloudProfiles.length}
            fallback={
              <Loading
                on={cloudProfilesCompletion()}
                fallback={
                  props.params.place.isAdmin() && props.params.place.canWrite() ? (
                    <CloudHeading pending />
                  ) : view().showSuggestion || view().showMissingCloud ? (
                    <CloudHeading />
                  ) : undefined
                }
              >
                {cloudProfilesRead()}
                <Show when={view().showSuggestion || view().showMissingCloud}>
                  <CloudHeading />
                </Show>
              </Loading>
            }
          >
            <CloudHeading />
          </Show>
          <CloudProfileMenuItems
            params={{
              profiles: view().cloudProfiles,
              profileLabel: cloudProfileLabel,
              selectedId: props.params.place.cloudProfileId,
              selectedOs: props.state.selectedOsId,
              selectedMachine: props.state.selectedMachineId,
              onSelectOs: (id) => selectCloudOption("os", id),
              onSelectMachine: (id) => selectCloudOption("machine", id),
              submitting: busy(),
              disabled: Boolean(view().cloudDisabledReason),
              disabledReason: view().cloudDisabledReason,
              profileDisabledReason: (profile) =>
                environmentCloudDisabledReason(props.params.place.modelControl, profile),
              onSelect: (id, useDefaults) => {
                if (useDefaults) {
                  props.params.place.cloudMachines.applyPending(id);
                }
                props.params.place.selectCloudProfile(id);
              },
            }}
          />
          {view().showSuggestion ? (
            <>
              <Show when={view().cloudProfiles.length}>
                <MenuHeading
                  class="new-session-page__environment-heading"
                  label={t("newSession.suggestedBackends")}
                />
              </Show>
              <CloudProfileMenuItems
                params={{
                  profiles: view().readySuggestions,
                  selectedId: suggestionOs()?.id ?? "",
                  selectedOs: suggestionOs()?.os,
                  profileLabel: suggestionLabel,
                  selectOnChoice: false,
                  valuePrefix: "suggested-cloud",
                  submitting: busy(),
                  disabled: Boolean(view().cloudDisabledReason),
                  disabledReason: view().cloudDisabledReason,
                  onSelect: (id) => {
                    if (!suggestionHasChoices(id)) {
                      adoptSuggestedProfile(id);
                    }
                  },
                  onSelectOs: selectSuggestionOs,
                  onSelectMachine: (machineId, id) => adoptSuggestedProfile(id, machineId),
                }}
              />
              <CloudProfileMenuItems
                params={{
                  profiles: view().unavailableSuggestions,
                  selectedId: "",
                  profileLabel: suggestionLabel,
                  valuePrefix: "suggested-cloud",
                  submitting: busy(),
                  profileDisabledReason: (profile) =>
                    view().unavailableSuggestions.find((entry) => entry.id === profile.id)
                      ?.unavailableReason,
                  onSelect: () => undefined,
                }}
              />
            </>
          ) : undefined}
          <Loading
            on={cloudProfilesCompletion()}
            fallback={
              props.params.place.isAdmin() &&
              props.params.place.canWrite() &&
              view().cloudProfiles.length === 0 ? (
                <PickerSkeleton section="cloud" />
              ) : undefined
            }
          >
            {cloudProfilesRead()}
          </Loading>
          {view().showMissingCloud ? (
            <SessionMenuItem
              item={{
                value: `cloud:${props.params.place.cloudProfileId}`,
                label: props.params.place.cloudProfileId,
                icon: <Icon name="cloud" />,
                description: t("newSession.catalogUnavailable"),
                compact: true,
                checked: true,
                disabled: true,
                title: t("newSession.catalogUnavailable"),
                onSelect: () => undefined,
              }}
              submitting={busy()}
            />
          ) : undefined}
          <Loading on={cloudProfilesCompletion()}>
            {cloudProfilesRead()}
            {!view().showLocal &&
            view().devices.length === 0 &&
            view().cloudProfiles.length === 0 &&
            view().hosted.length === 0 &&
            !view().showHostedSetup &&
            !view().showMissingCloud &&
            !view().showSuggestion ? (
              <div class="new-session-page__environment-empty" role="status">
                {t("newSession.environmentSearchEmpty")}
              </div>
            ) : undefined}
          </Loading>
        </div>
      </div>
    </div>
  );
}
