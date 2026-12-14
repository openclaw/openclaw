import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import { Picker } from "../../components/select-picker.ts";
import { Icon } from "../../components/solid/icon.tsx";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeader,
} from "../../components/solid/settings-ui.tsx";
import { Switch } from "../../components/solid/switch.tsx";
import { formatUnit } from "../../lib/format.ts";
import { getLocale, t } from "../../lib/reactive/i18n.ts";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import {
  LOCAL_MODEL_POWER_SOURCES,
  LOCAL_MODEL_UNLOAD_AFTER_MS,
  type LocalModelChange,
  type LocalModelPowerSource,
  type LocalModelSettings,
  type ProviderUnloadOverride,
} from "./local-models.ts";
import { renderMutationMessage } from "./view-status.tsx";

export type LocalModelsViewProps = {
  settings: LocalModelSettings;
  /** The value being written; its switch keeps focus while the other controls wait. */
  saving: LocalModelChange | null;
  /** The config has not been read yet: keep each control's place without a value. */
  pending: boolean;
  disabled: boolean;
  /** Why the controls are disabled, shown on the menus. */
  title: string | null;
  message?: ModelProviderRowMessage;
  /** Providers whose own unload time wins over these settings, named under the controls. */
  providerOverrides: readonly ProviderUnloadOverride[];
  onChange: (change: LocalModelChange) => void;
};

const POWER_ICONS = { pluggedIn: "plug", onBattery: "battery" } as const;

const powerLabel = (source: LocalModelPowerSource) => t(`modelProviders.localModels.${source}`);

/** The menu's choices read in minutes; a value set by hand keeps its exact amount. */
function unloadAfterLabel(ms: number): string {
  if (ms === 0) {
    return t("modelProviders.localModels.never");
  }
  const [unit, size] =
    ms % 60_000 === 0
      ? (["minute", 60_000] as const)
      : ms % 1_000 === 0
        ? (["second", 1_000] as const)
        : (["millisecond", 1] as const);
  return formatUnit({ value: ms / size, unit, unitDisplay: "long" });
}

/** One control per power source, under the column labels above the rows. */
function PowerCells(props: { children: (source: LocalModelPowerSource) => JSX.Element }) {
  return (
    <For each={LOCAL_MODEL_POWER_SOURCES}>
      {(source) => <span class="model-providers__local-cell">{props.children(source)}</span>}
    </For>
  );
}

function UnloadAfterPicker(props: {
  label: string;
  value: number;
  disabled: boolean;
  title: string | null;
  onChange: (value: number) => void;
}) {
  const options = createMemo(() => {
    const choices = LOCAL_MODEL_UNLOAD_AFTER_MS.map((ms) => ({
      value: String(ms),
      label: unloadAfterLabel(ms),
    }));
    // A value set by hand stays as written until one of the choices replaces it.
    return LOCAL_MODEL_UNLOAD_AFTER_MS.includes(props.value)
      ? choices
      : [
          ...choices,
          { value: String(props.value), label: unloadAfterLabel(props.value), disabled: true },
        ];
  });
  return (
    <Picker
      params={{
        label: props.label,
        value: String(props.value),
        options: options(),
        disabled: props.disabled,
        title: props.title ?? "",
        showOptionTooltips: false,
        onChange: (value) => {
          if (Number(value) !== props.value) {
            props.onChange(Number(value));
          }
        },
      }}
    />
  );
}

/** One line naming each provider whose own unload time wins, with that time. */
function providerOverrideNote(overrides: readonly ProviderUnloadOverride[]): string {
  const providers = new Intl.ListFormat(getLocale(), { type: "conjunction" }).format(
    overrides.map(({ provider, unloadAfterMs }) =>
      unloadAfterMs === 0
        ? t("modelProviders.localModels.providerNever", { provider })
        : t("modelProviders.localModels.providerAfter", {
            provider,
            time: unloadAfterLabel(unloadAfterMs),
          }),
    ),
  );
  return overrides.length === 1
    ? t("modelProviders.localModels.providerOverride", { providers })
    : t("modelProviders.localModels.providerOverrides", { providers });
}

export function LocalModels(props: LocalModelsViewProps) {
  const controlLabel = (setting: string, source: LocalModelPowerSource) =>
    t("modelProviders.localModels.control", { setting, power: powerLabel(source) });
  const saving = (field: LocalModelChange["field"], source: LocalModelPowerSource) =>
    props.saving?.field === field && props.saving.source === source;
  // The parts of SettingsSection carapace, as Providers uses it: that component has no place after
  // its card for the provider line, which refers to the times above.
  return (
    <section class="settings-section oc-settings-section model-providers__local-models">
      <SettingsSectionHeader
        carapace
        title={t("modelProviders.localModels.title")}
        description={t("modelProviders.localModels.note")}
      />
      <SettingsGroup>
        <div class="settings-section__heading model-providers__local-columns" aria-hidden="true">
          <For each={LOCAL_MODEL_POWER_SOURCES}>
            {(source) => (
              <span class="model-providers__local-cell">
                <Icon name={POWER_ICONS[source]} style={{ width: "14px", height: "14px" }} />
                {powerLabel(source)}
              </span>
            )}
          </For>
        </div>
        <SettingsRow
          setting="models.localModels.preloadOnChatOpen"
          title={t("modelProviders.localModels.preload")}
          description={t("modelProviders.localModels.preloadHelp")}
          controlPending={props.pending}
          control={
            <PowerCells>
              {(source) => (
                <Switch
                  checked={props.settings.preloadOnChatOpen[source]}
                  pending={props.pending}
                  ariaLabel={controlLabel(t("modelProviders.localModels.preload"), source)}
                  saving={saving("preloadOnChatOpen", source)}
                  disabled={
                    props.disabled ||
                    (props.saving !== null && !saving("preloadOnChatOpen", source))
                  }
                  onChange={(value) =>
                    props.onChange({ field: "preloadOnChatOpen", source, value })
                  }
                />
              )}
            </PowerCells>
          }
        />
        <SettingsRow
          setting="models.localModels.unloadAfterMs"
          title={t("modelProviders.localModels.unloadAfter")}
          description={t("modelProviders.localModels.unloadAfterHelp")}
          controlPending={props.pending}
          control={
            <PowerCells>
              {(source) => (
                <UnloadAfterPicker
                  label={controlLabel(t("modelProviders.localModels.unloadAfter"), source)}
                  value={props.settings.unloadAfterMs[source]}
                  disabled={props.disabled || props.saving !== null}
                  title={props.title}
                  onChange={(value) => props.onChange({ field: "unloadAfterMs", source, value })}
                />
              )}
            </PowerCells>
          }
        />
      </SettingsGroup>
      <Show when={props.providerOverrides.length > 0}>
        <p class="settings-section__desc">{providerOverrideNote(props.providerOverrides)}</p>
      </Show>
      {renderMutationMessage(props.message)}
    </section>
  );
}
