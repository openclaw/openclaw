import { createMemo, createSignal, Show } from "solid-js";
import { parsePluginCapabilities } from "../../../../packages/plugin-package-contract/src/capabilities.js";
import { isMobileNavLayout, mobileNavLayoutMediaQuery } from "../../app/mobile-nav-layout.ts";
import { HeaderSearch } from "../../components/solid/header-search.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { MenuHeading } from "../../components/solid/menu-heading.tsx";
import {
  createMenuControls,
  Menu,
  type MenuEntry,
  type MenuItem,
} from "../../components/solid/menu.tsx";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { createMediaQuery } from "../../lib/reactive/platform.ts";
import { PLUGIN_CAPABILITY_FAMILIES, PluginCapabilityIcon } from "./capability-families.tsx";
import {
  clearPluginDiscoveryFilters,
  pluginDiscoveryFilterCount,
  togglePluginDiscoveryCapability,
  togglePluginDiscoveryOfficial,
  type PluginDiscoverySelection,
} from "./discovery-selection.ts";

registerEnglishCatalog(registerPluginManagementEnglish);

const CAPABILITY_ITEM_PREFIX = "capability:";
const OFFICIAL_ITEM_ID = "official";
const CLEAR_ITEM_ID = "clear";

const normalize = (value: string) => value.toLocaleLowerCase().normalize("NFC");

export function PluginCatalogFilterMenu(props: {
  selection: PluginDiscoverySelection;
  onUpdate: (update: (current: PluginDiscoverySelection) => PluginDiscoverySelection) => void;
}) {
  const controls = createMenuControls();
  const mobile = createMediaQuery(mobileNavLayoutMediaQuery(), isMobileNavLayout());
  const [query, setQuery] = createSignal("");
  const [pinnedAtOpen, setPinnedAtOpen] = createSignal<readonly string[]>([]);
  const selected = createMemo(() => parsePluginCapabilities(props.selection.capabilities));
  const displayed = createMemo<{ pinned: readonly string[]; slugs: readonly string[] }>(
    (previous) => {
      const pinned = pinnedAtOpen();
      const retained = previous?.pinned === pinned ? previous.slugs : pinned;
      return { pinned, slugs: [...new Set([...retained, ...selected()])] };
    },
  );
  const count = createMemo(() => pluginDiscoveryFilterCount(props.selection));
  const label = () =>
    count() > 0
      ? t("pluginsPage.filters.labelActive", { count: String(count()) })
      : t("pluginsPage.filters.label");
  const options = createMemo(() => {
    const known = PLUGIN_CAPABILITY_FAMILIES.flatMap(({ family, path, slug }) =>
      slug ? [{ slug, path, label: t(`pluginsPage.capabilityFamilies.${family}.name`) }] : [],
    );
    const unlisted = displayed()
      .slugs.filter((slug) => !known.some((option) => option.slug === slug))
      .map((slug) => ({ slug, path: undefined, label: slug }));
    return [...known, ...unlisted];
  });
  const rows = createMemo(() => {
    const terms = normalize(query().trim()).split(/\s+/u).filter(Boolean);
    const matches = options().filter((option) =>
      terms.every((term) => normalize(`${option.label} ${option.slug}`).includes(term)),
    );
    const pinned = pinnedAtOpen();
    return {
      pinned: matches.filter((option) => pinned.includes(option.slug)),
      rest: matches.filter((option) => !pinned.includes(option.slug)),
    };
  });
  const headingEntry: MenuEntry = {
    kind: "content",
    id: "capabilities-heading",
    content: (
      <MenuHeading
        label={t("pluginsPage.filters.capabilities")}
        trailing={<span class="oc-menu-heading__value">{t("pluginsPage.filters.matchAll")}</span>}
      />
    ),
  };
  const searchEntry: MenuEntry = {
    kind: "content",
    id: "capabilities-search",
    content: (
      <HeaderSearch
        label={t("pluginsPage.filters.searchCapabilities")}
        query={query()}
        autofocus={mobile() ? undefined : "menu"}
        controlRef={() => controls.ref()}
        inputProps={{ "data-search": "", "data-form-control": "" }}
        onQueryChange={setQuery}
      />
    ),
  };
  const emptyEntry: MenuEntry = {
    kind: "content",
    id: "capabilities-empty",
    content: (
      <div class="oc-menu-item muted" role="status">
        {t("pluginsPage.filters.noCapabilities", { query: query().trim() })}
      </div>
    ),
  };
  const pinnedEndEntry: MenuEntry = {
    kind: "content",
    id: "capabilities-pinned-end",
    content: <div role="separator" />,
  };
  const capabilitiesEndEntry: MenuEntry = {
    kind: "content",
    id: "capabilities-end",
    content: <div role="separator" />,
  };
  const officialEndEntry: MenuEntry = {
    kind: "content",
    id: "official-end",
    content: <div role="separator" />,
  };
  const capabilityItem = (option: {
    slug: string;
    path: string | undefined;
    label: string;
  }): MenuItem => ({
    id: `${CAPABILITY_ITEM_PREFIX}${option.slug}`,
    label: option.label,
    type: "checkbox",
    checked: selected().includes(option.slug),
    closeOnSelect: false,
    icon: option.path ? <PluginCapabilityIcon path={option.path} /> : undefined,
  });
  const items = createMemo((): MenuEntry[] => {
    const { pinned, rest } = rows();
    return [
      headingEntry,
      searchEntry,
      {
        kind: "group",
        id: "capabilities",
        items:
          pinned.length + rest.length === 0
            ? [emptyEntry]
            : [
                ...pinned.map(capabilityItem),
                ...(pinned.length && rest.length ? [pinnedEndEntry] : []),
                ...rest.map(capabilityItem),
              ],
      },
      capabilitiesEndEntry,
      {
        id: OFFICIAL_ITEM_ID,
        label: t("pluginsPage.filters.officialOnly"),
        type: "checkbox",
        checked: props.selection.intent === "official",
        closeOnSelect: false,
        icon: <Icon name="badgeCheck" />,
      },
      officialEndEntry,
      {
        id: CLEAR_ITEM_ID,
        label: t("pluginsPage.filters.clear"),
        disabled: count() === 0,
        focusableWhenDisabled: true,
        closeOnSelect: false,
        icon: <Icon name="x" />,
      },
    ];
  });
  return (
    <Menu
      id="plugin-filter-menu"
      lazy="while-open"
      label={label()}
      class="plugin-filter-menu"
      triggerClass="btn btn--sm btn--icon plugins-hub-header__secondary oc-action oc-action-secondary plugin-filter-menu__trigger"
      triggerAttributes={{ title: label() }}
      placement="bottom-end"
      controls={controls}
      items={items()}
      onBeforeShow={() => {
        setQuery("");
        setPinnedAtOpen([...selected()]);
      }}
      onSelect={(item) => {
        if (item.id === OFFICIAL_ITEM_ID) {
          props.onUpdate(togglePluginDiscoveryOfficial);
        } else if (item.id === CLEAR_ITEM_ID) {
          props.onUpdate(clearPluginDiscoveryFilters);
        } else if (item.id.startsWith(CAPABILITY_ITEM_PREFIX)) {
          const slug = item.id.slice(CAPABILITY_ITEM_PREFIX.length);
          props.onUpdate((current) => togglePluginDiscoveryCapability(current, slug));
        }
      }}
      trigger={
        <>
          <Icon name="listFilter" />
          <Show when={count() > 0}>
            <span class="plugin-filter-menu__count settings-count" aria-hidden="true">
              {count()}
            </span>
          </Show>
        </>
      }
    />
  );
}
