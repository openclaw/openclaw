import type { JSX } from "@solidjs/web";
import { createMemo, Errored, For, latest, Loading, Show } from "solid-js";
import { ShellLayoutBoundary } from "../../app/shell-layout-traits-solid.tsx";
import { HubTabs } from "../../components/solid/hub-tabs.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsSelect } from "../../components/solid/settings-select.tsx";
import {
  LearnMoreLink,
  SettingsRow,
  SettingsSection,
  SettingsStatus,
  SettingsToggleRow,
  SettingsValue,
  type SettingIdentifier,
} from "../../components/solid/settings-ui.tsx";
import { registerMemoryImportEnglish } from "../../i18n/locales/en-memory-import.ts";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { registerRouteSubtitlesEnglish } from "../../i18n/locales/en-route-subtitles.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import type { PluginCatalogItem } from "../../lib/plugins/index.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { memoryAddonPresentations } from "./memory-addon-presentation.ts";
import {
  selectedEngineId,
  DEFAULT_MEMORY_ENGINE_ID,
  type MemoryEngineSelection,
  type MemoryTab,
} from "./memory-schema.ts";

registerRouteSubtitlesEnglish();

registerEnglishCatalog(registerSettingsEnglish);

registerEnglishCatalog(registerPluginManagementEnglish);

registerEnglishCatalog(registerMemoryImportEnglish);

/**
 * Enablement as the page actually knows it, shared by the engine row and the
 * add-on rows. `loading` and `unknown` exist so a catalog that was never read
 * cannot render as a definite "Disabled"; only a successful read decides.
 */
export type MemoryPluginState = "enabled" | "disabled" | "loading" | "unknown";

export type MemoryCatalogState =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready"; plugins: readonly PluginCatalogItem[]; mutationAllowed: boolean };

function buildMemoryEngineOptions(catalog: MemoryCatalogState, selection: MemoryEngineSelection) {
  if (catalog.kind !== "ready") {
    return [];
  }
  const options = catalog.plugins
    .filter((plugin) => plugin.installed && plugin.kind?.includes("memory") === true)
    .map((plugin) => ({
      id: plugin.id,
      label:
        plugin.id === DEFAULT_MEMORY_ENGINE_ID
          ? t("memoryPage.engine.openClawMemory")
          : plugin.name,
      available: true,
    }))
    .toSorted((left, right) => {
      const leftIsDefault = left.id === DEFAULT_MEMORY_ENGINE_ID;
      const rightIsDefault = right.id === DEFAULT_MEMORY_ENGINE_ID;
      return leftIsDefault === rightIsDefault
        ? left.label.localeCompare(right.label)
        : leftIsDefault
          ? -1
          : 1;
    });
  const selected = selectedEngineId(selection);
  if (selected && !options.some((option) => option.id === selected)) {
    const unavailable = {
      id: selected,
      label:
        selected === DEFAULT_MEMORY_ENGINE_ID ? t("memoryPage.engine.openClawMemory") : selected,
      available: false,
    };
    if (selected === DEFAULT_MEMORY_ENGINE_ID) {
      options.unshift(unavailable);
    } else {
      options.push(unavailable);
    }
  }
  return options;
}

export function resolveMemoryPluginState(
  catalog: MemoryCatalogState,
  entry: PluginCatalogItem | undefined,
): MemoryPluginState {
  if (catalog.kind !== "ready") {
    return catalog.kind === "loading" ? "loading" : "unknown";
  }
  return !entry?.installed || entry.state === "not-installed" || entry.state === "error"
    ? "unknown"
    : entry.enabled
      ? "enabled"
      : "disabled";
}

export function findMemoryCatalogPlugin(catalog: MemoryCatalogState, pluginId: string | null) {
  return catalog.kind === "ready" && pluginId
    ? catalog.plugins.find((plugin) => plugin.id === pluginId)
    : undefined;
}

/** Additive memory plugin: no `kind`, so it layers on top of whichever engine wins the slot. */
type MemoryAddonRow = ReturnType<typeof buildMemoryAddonRows>[number];

function buildMemoryAddonRows(
  catalog: MemoryCatalogState,
  state: {
    errors: Readonly<Partial<Record<string, string>>>;
    notices: Readonly<Partial<Record<string, { message: string }>>>;
    refreshWarnings: Readonly<Partial<Record<string, string>>>;
  },
  engine: MemoryEngineSelection,
) {
  return memoryAddonPresentations.map((addon) => {
    const entry = findMemoryCatalogPlugin(catalog, addon.id);
    return {
      id: addon.id,
      label: t(addon.labelKey),
      description:
        selectedEngineId(engine) === "knowledge" && addon.id === "active-memory"
          ? t("memoryPage.addons.activeMemory.knowledgeDescription")
          : selectedEngineId(engine) === "knowledge" && addon.id === "memory-wiki"
            ? t("memoryPage.addons.memoryWiki.knowledgeDescription")
            : (entry?.description ?? addon.id),
      state: resolveMemoryPluginState(catalog, entry),
      error: state.errors[addon.id] ?? null,
      notice:
        [state.notices[addon.id]?.message, state.refreshWarnings[addon.id]]
          .filter(Boolean)
          .join(" ") || null,
    };
  });
}

export type MemoryEngineOutcome = { kind: "error" | "warning"; message: string };

type MemoryViewProps = {
  activeTab: MemoryTab;
  onTabChange: (tab: MemoryTab) => void;
  catalog: MemoryCatalogState;
  catalogScope?: object | null;
  addonOutcomes: Parameters<typeof buildMemoryAddonRows>[1];
  /** Read optimistic state at the control, outside held catalog and parent snapshots. */
  readAddonExpected: (id: string) => boolean | undefined;
  readAddonBusy: (id: string) => boolean;
  engineSelection: MemoryEngineSelection;
  enginePending?: boolean;
  engineDisabled: boolean;
  engineSaving: boolean;
  /** Distinguishes a rejected write from a committed write with a failed refresh. */
  engineOutcome: MemoryEngineOutcome | null;
  onEngineChange: (engineId: string | null) => void;
  canToggleAddons: boolean;
  onAddonChange: (pluginId: string, enabled: boolean) => void;
  pluginsHref: string;
  memoryImportHref: string;
  canImportMemory: boolean;
  overview: JSX.Element;
  memories: JSX.Element;
  dreams: JSX.Element;
  /** One embedded editor for every `memory.*` schema field. */
  editor: JSX.Element;
  /** Global dreaming controls, sharing runtimeConfig with the editor above. */
  dreamingSettings: JSX.Element;
};

const MEMORY_PANEL_ID = "memory-settings-panel";

const MEMORY_DOCS_URL = "https://docs.openclaw.ai/concepts/memory";

const MEMORY_ENGINE_OFF = "";

/** Row to a page in Settings; a link so it keeps open-in-new-tab, drawn like the other nav rows. */
function SettingsLinkRow(props: {
  setting: SettingIdentifier;
  title: string;
  description?: string;
  href: string;
}) {
  return (
    <a
      id={props.setting}
      class="settings-row settings-row--nav memory-page__nav-row"
      href={props.href}
    >
      <span class="settings-row__text">
        <span class="settings-row__title">{props.title}</span>
        {props.description ? (
          <span class="settings-row__desc">{props.description}</span>
        ) : undefined}
      </span>
      <span class="settings-row__control">
        <span class="settings-row__chevron">
          <Icon name="chevronRight" />
        </span>
      </span>
    </a>
  );
}

function EngineSection(props: MemoryViewProps) {
  // The slot is exclusive (resolveMemorySlotDecisionShared): only one memory-kind
  // plugin loads. Plugins can add any number of engines with long names, so this
  // is a select; the section's description states the exclusivity up front.
  const engineId = () => selectedEngineId(props.engineSelection);
  const value = () => engineId() ?? MEMORY_ENGINE_OFF;
  const engineOptions = createMemo(() =>
    buildMemoryEngineOptions(props.catalog, props.engineSelection),
  );
  const blocked = () =>
    props.engineDisabled || (props.catalog.kind === "ready" && !props.catalog.mutationAllowed);
  const available = () => engineOptions().length > 0;
  const options = () => [
    ...engineOptions().map((option) => ({
      value: option.id,
      label: option.available
        ? option.label
        : `${option.label} (${t("memoryPage.engine.unavailable")})`,
    })),
    { value: MEMORY_ENGINE_OFF, label: t("memoryPage.engine.off") },
  ];
  return (
    <SettingsSection
      title={t("memoryPage.engine.title")}
      description={t("memoryPage.engine.description")}
    >
      <>
        <SettingsRow
          setting="plugins.slots.memory"
          title={t("memoryPage.engine.rowTitle")}
          description={
            !available() && props.catalog.kind !== "loading"
              ? t("memoryPage.engine.catalogUnavailable")
              : undefined
          }
          control={
            // Keep the same select while the catalog refreshes after a write.
            <Show
              when={available()}
              fallback={
                <SettingsValue mono={true} value={engineId() ?? t("memoryPage.engine.off")} />
              }
            >
              <SettingsSelect
                aria-label={t("memoryPage.engine.rowTitle")}
                aria-busy={props.engineSaving ? "true" : undefined}
                value={value()}
                options={options()}
                disabled={blocked()}
                onChange={(event) => {
                  if (props.engineSaving) {
                    // A busy select keeps focus, so put back what the write is still applying.
                    event.currentTarget.value = value();
                    return;
                  }
                  props.onEngineChange(event.currentTarget.value || null);
                }}
              />
            </Show>
          }
        />
        {available() ? <DisabledEngineRow {...props} engineDisabled={blocked()} /> : undefined}
        {!available() || props.engineOutcome === null ? undefined : (
          <SettingsRow
            info
            title={t(
              props.engineOutcome.kind === "error"
                ? "memoryPage.engine.changeFailed"
                : "pluginsPage.needsAttention",
            )}
            description={props.engineOutcome.message}
            control={
              <SettingsStatus
                kind={props.engineOutcome.kind === "error" ? "danger" : "warn"}
                label={t(
                  props.engineOutcome.kind === "error"
                    ? "common.failed"
                    : "pluginsPage.needsAttention",
                )}
              />
            }
          />
        )}
      </>
    </SettingsSection>
  );
}

/**
 * The select shows the slot owner, which stays selected even when
 * that plugin is disabled — so re-picking it fires no change event and there
 * would be no way back. This row is the only path that re-enables the owner.
 */
function DisabledEngineRow(props: MemoryViewProps) {
  const engineId = () => selectedEngineId(props.engineSelection);
  const state = () =>
    resolveMemoryPluginState(props.catalog, findMemoryCatalogPlugin(props.catalog, engineId()));
  return (
    <>
      {!props.enginePending && engineId() !== null && state() === "disabled" && (
        <SettingsRow
          setting="memoryPage.enableEngine"
          title={t("memoryPage.engine.disabledTitle")}
          description={t("memoryPage.engine.disabledHint")}
          control={
            <button
              class="btn btn--sm"
              disabled={props.engineDisabled || props.engineSaving}
              onClick={() => props.onEngineChange(engineId())}
            >
              {t("memoryPage.engine.enable")}
            </button>
          }
        />
      )}
    </>
  );
}

// Only `enabled` is a positive claim; the other three are deliberately muted so
// an unread catalog never looks like a decided "off".
function AddonStatus(props: { state: MemoryPluginState }) {
  return (
    <SettingsStatus
      kind={props.state === "enabled" ? "ok" : "muted"}
      label={t(
        props.state === "enabled" || props.state === "disabled" || props.state === "loading"
          ? `common.${props.state}`
          : "memoryPage.addons.stateUnknown",
      )}
    />
  );
}

function AddonRow(props: { addon: MemoryAddonRow; owner: MemoryViewProps }) {
  // Read optimistic affordances at the control, outside the held catalog row snapshot.
  // A retry dismisses the old error ahead of its action's held catalog update.
  const error = () => (props.owner.readAddonBusy(props.addon.id) ? null : props.addon.error);
  return (
    <>
      {props.owner.canToggleAddons &&
      props.owner.catalog.kind === "ready" &&
      props.owner.catalog.mutationAllowed &&
      (props.addon.state === "enabled" || props.addon.state === "disabled") ? (
        <SettingsToggleRow
          setting={`memoryPage.addons.${props.addon.id}`}
          title={props.addon.label}
          ariaLabel={t("memoryPage.addons.toggleAriaLabel", { plugin: props.addon.label })}
          description={props.addon.description}
          checked={props.owner.readAddonExpected(props.addon.id) ?? props.addon.state === "enabled"}
          saving={props.owner.readAddonBusy(props.addon.id)}
          onChange={(enabled) => props.owner.onAddonChange(props.addon.id, enabled)}
        />
      ) : (
        <SettingsRow
          info
          title={props.addon.label}
          description={props.addon.description}
          control={<AddonStatus state={props.addon.state} />}
        />
      )}
      {latest(error) === null ? undefined : (
        <SettingsRow
          info
          title={t("memoryPage.addons.changeFailed", { plugin: props.addon.label })}
          description={error()}
          control={<SettingsStatus kind="danger" label={t("common.failed")} />}
        />
      )}
      {props.addon.notice === null ? undefined : (
        <SettingsRow
          info
          title={t("pluginsPage.needsAttention")}
          description={props.addon.notice}
          control={<SettingsStatus kind="warn" label={t("pluginsPage.needsAttention")} />}
        />
      )}
    </>
  );
}

function AddonsSection(props: MemoryViewProps) {
  const addons = createMemo(() =>
    buildMemoryAddonRows(props.catalog, props.addonOutcomes, props.engineSelection),
  );
  return (
    <SettingsSection
      title={t("memoryPage.addons.title")}
      description={t("memoryPage.addons.description")}
    >
      <For each={addons()} keyed={(addon) => addon.id}>
        {(addon) => <AddonRow addon={addon()} owner={props} />}
      </For>
      <SettingsLinkRow
        setting="memoryPage.allPlugins"
        title={t("memoryPage.addons.manage")}
        href={props.pluginsHref}
      />
    </SettingsSection>
  );
}

function MemoryCatalogSections(props: MemoryViewProps) {
  return (
    <>
      <EngineSection {...props} />
      <AddonsSection {...props} />
    </>
  );
}

function SettingsTab(props: MemoryViewProps) {
  const catalogScope = createMemo(() => props.catalogScope);
  return (
    <>
      <div class="settings-page">
        <Errored
          fallback={(_error) => (
            <MemoryCatalogSections {...props} catalog={{ kind: "unavailable" }} />
          )}
        >
          <Loading
            on={catalogScope()}
            fallback={<MemoryCatalogSections {...props} catalog={{ kind: "loading" }} />}
          >
            <MemoryCatalogSections {...props} />
          </Loading>
        </Errored>
      </div>
      {props.editor}
      <div class="settings-page">
        {props.dreamingSettings}
        <SettingsSection title={t("memoryPage.import.title")}>
          {props.canImportMemory ? (
            <SettingsLinkRow
              setting="memoryPage.importMemory"
              title={t("tabs.memoryImport")}
              description={t("subtitles.memoryImport")}
              href={props.memoryImportHref}
            />
          ) : (
            <SettingsRow
              info
              title={t("tabs.memoryImport")}
              description={t("subtitles.memoryImport")}
              control={<SettingsValue value={t("memoryImport.adminRequired")} />}
            />
          )}
        </SettingsSection>
      </div>
    </>
  );
}

export function Memory(props: MemoryViewProps) {
  return (
    <ShellLayoutBoundary
      traits={{
        memoryPage: true,
        toolbarHeader: true,
        settingsPage: true,
        settingsWorkspace: true,
      }}
    >
      <section class="memory-page">
        <section class="content-header content-header--settings content-header--page hub-page-header hub-page-header--stacked">
          <div class="hub-page-header__title">
            <h1 class="page-title">{t("tabs.memory")}</h1>
            <div class="page-subtitle">
              {t("subtitles.memory")} <LearnMoreLink url={MEMORY_DOCS_URL} />
            </div>
          </div>
          <div class="hub-page-header__tabs">
            <HubTabs<MemoryTab>
              id="memory"
              active={props.activeTab}
              tabs={[
                { value: "overview", label: t("memoryPage.tabs.overview") },
                { value: "memories", label: t("memoryPage.tabs.memories") },
                { value: "dreams", label: t("memoryPage.tabs.dreams") },
                { value: "settings", label: t("memoryPage.tabs.settings") },
              ]}
              ariaLabel={t("memoryPage.tablistLabel")}
              panelId={MEMORY_PANEL_ID}
              onSelect={(tab) => props.onTabChange(tab)}
            />
          </div>
        </section>
        <div id={MEMORY_PANEL_ID} class="memory-page__panel" role="tabpanel">
          {props.activeTab === "overview" ? (
            props.overview
          ) : props.activeTab === "memories" ? (
            props.memories
          ) : props.activeTab === "dreams" ? (
            props.dreams
          ) : (
            <SettingsTab {...props} />
          )}
        </div>
      </section>
    </ShellLayoutBoundary>
  );
}
