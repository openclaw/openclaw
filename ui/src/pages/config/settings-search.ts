import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConfigUiHints } from "../../api/types.ts";
import {
  isSettingsNavigationRouteVisible,
  type SettingsSearchBlock,
} from "../../app-navigation.ts";
import { pathForMemoryTab } from "../../app-route-paths.ts";
import type { NativeDeviceSettingsCapability } from "../../app/native-device-settings.ts";
import { currentThemeBranding } from "../../app/theme-branding.ts";
import { SECTION_META } from "../../components/config-form.meta.ts";
import {
  matchesConfigSectionSearch,
  parseConfigSearchQuery,
} from "../../components/config-form.search.ts";
import { splitConfigSchemaByTier } from "../../components/config-form.tiers.ts";
import { t } from "../../i18n/index.ts";
import { registerProfileEnglish } from "../../i18n/locales/en-profile.ts";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { schemaType, type JsonSchema } from "../../lib/config-form-utils.ts";
import { createSettingsSearchTextMatcher } from "../../lib/settings-search-text.ts";
import { PLUGIN_SETTINGS_VISIBLE_KEYS } from "../plugins/settings-model.ts";
import {
  configPageForSection,
  MEMORY_SETTINGS_KEYS,
  omitCuratedOwnedConfigLeaves,
} from "./config-sections.ts";
import { SETTINGS_SEARCH_TARGETS, type SettingsSearchTarget } from "./settings-targets.ts";
import { setupVisibleSchema } from "./setup-schema.ts";

registerSettingsEnglish();
registerProfileEnglish();

const STATIC_SETTINGS_BLOCKS: readonly SettingsSearchTarget[] =
  Object.values(SETTINGS_SEARCH_TARGETS);

// Curated pages render only a subset of their section's schema; search must
// promise exactly what the destination page can edit, or the result is a
// dead-end.
const CURATED_ROUTE_VISIBLE_KEYS: Partial<Record<string, readonly string[]>> = {
  memory: MEMORY_SETTINGS_KEYS,
  "plugin-settings": PLUGIN_SETTINGS_VISIBLE_KEYS,
  updates: ["channel", "checkOnStart", "auto"],
};

const preparedSectionsBySchema = new WeakMap<
  JsonSchema,
  {
    hints: ConfigUiHints;
    openclawIdEnabled: boolean;
    sections: Map<
      string,
      { schema: JsonSchema; tiers: ReturnType<typeof splitConfigSchemaByTier> }
    >;
  }
>();

function visibleSectionSchema(routeId: string, sectionSchema: JsonSchema): JsonSchema {
  const visibleKeys = CURATED_ROUTE_VISIBLE_KEYS[routeId];
  const properties = sectionSchema.properties;
  if (!visibleKeys || !properties) {
    return sectionSchema;
  }
  const visible = new Set(visibleKeys);
  return {
    ...sectionSchema,
    properties: Object.fromEntries(
      Object.entries(properties).filter(([child]) => visible.has(child)),
    ),
  };
}

export function findSettingsSearchBlocks(params: {
  query: string;
  openclawIdEnabled?: boolean;
  schema: unknown;
  value: Record<string, unknown> | null;
  uiHints: ConfigUiHints;
  identityAvailable?: boolean;
  multipleProfiles?: boolean;
  basePath?: string;
  canAdmin?: boolean;
  nativeDeviceSettings?: NativeDeviceSettingsCapability | null;
}): SettingsSearchBlock[] {
  if (!params.query.trim()) {
    return [];
  }
  const criteria = parseConfigSearchQuery(params.query);
  const textMatcher = createSettingsSearchTextMatcher(criteria.text);
  const matches: SettingsSearchBlock[] =
    criteria.tags.length === 0 && criteria.text
      ? STATIC_SETTINGS_BLOCKS.filter(
          (block) =>
            (params.identityAvailable || !block.requiresIdentity) &&
            (params.multipleProfiles || !block.requiresMultipleProfiles) &&
            (params.nativeDeviceSettings || !block.requiresNativeDeviceSettings) &&
            isSettingsNavigationRouteVisible(
              block.routeId,
              params.canAdmin !== false,
              params.nativeDeviceSettings,
            ),
        )
          .map((block): SettingsSearchBlock & { searchText: string } => {
            const snapshot = params.nativeDeviceSettings?.snapshot ?? null;
            const label = t(block.labelKey);
            const nativeKeys = snapshot
              ? Object.entries(block.nativeSearchKeys ?? {})
                  .filter(([, available]) => available(snapshot))
                  .map(([key]) => key)
              : [];
            return Object.assign(
              { routeId: block.routeId },
              block.search === undefined ? {} : { search: block.search },
              {
                hash: block.hash,
                label,
                searchText: [
                  label,
                  ...[...block.searchKeys, ...nativeKeys]
                    .filter(
                      (key) =>
                        currentThemeBranding().lobsterdex ||
                        key !== "configView.appearance.tabIcon.lobsterdex",
                    )
                    .map((key) => t(key)),
                  block.aliases ?? "",
                ].join(" "),
              },
            );
          })
          .filter((block) => textMatcher(block.searchText))
      : [];
  const schema = isRecord(params.schema) ? (params.schema as JsonSchema) : null;
  if (!schema || schemaType(schema) !== "object" || !schema.properties) {
    return matches;
  }
  let prepared = preparedSectionsBySchema.get(schema);
  // Schema responses replace both objects. Keep only the current hint revision;
  // draft values, query text, locale, and route visibility are evaluated below.
  const openclawIdEnabled = params.openclawIdEnabled === true;
  if (
    !prepared ||
    prepared.hints !== params.uiHints ||
    prepared.openclawIdEnabled !== openclawIdEnabled
  ) {
    prepared = { hints: params.uiHints, openclawIdEnabled, sections: new Map() };
    preparedSectionsBySchema.set(schema, prepared);
  }
  const value = params.value ?? {};
  for (const [key, rawSectionSchema] of Object.entries(schema.properties)) {
    const routeId = configPageForSection(key);
    if (
      !isSettingsNavigationRouteVisible(
        routeId,
        params.canAdmin !== false,
        params.nativeDeviceSettings,
      )
    ) {
      continue;
    }
    let section = prepared.sections.get(key);
    if (!section) {
      const sectionSchema = omitCuratedOwnedConfigLeaves(
        key === "wizard"
          ? setupVisibleSchema(rawSectionSchema)
          : visibleSectionSchema(routeId, rawSectionSchema),
        key,
        openclawIdEnabled,
      );
      section = {
        schema: sectionSchema,
        tiers: splitConfigSchemaByTier({
          schema: sectionSchema,
          path: [key],
          hints: params.uiHints,
        }),
      };
      prepared.sections.set(key, section);
    }
    const { schema: sectionSchema, tiers: tierSplit } = section;
    const meta = SECTION_META[key];
    const matchesTier = (tierSchema: JsonSchema | null) =>
      Boolean(
        tierSchema &&
        matchesConfigSectionSearch({
          key,
          schema: tierSchema,
          value: value[key],
          hints: params.uiHints,
          criteria,
          label: meta?.label,
          description: meta?.description,
          textMatcher,
        }),
      );
    const matchesCommon = matchesTier(tierSplit.common);
    const matchesAdvanced = matchesTier(tierSplit.advanced);
    if (!matchesCommon && !matchesAdvanced) {
      continue;
    }
    const encodedKey = encodeURIComponent(key);
    const editorHash = `#config-section-${encodedKey}`;
    matches.push({
      routeId,
      label: meta?.label ?? sectionSchema.title ?? key,
      ...(routeId === "memory"
        ? {
            pathname: pathForMemoryTab("settings", params.basePath),
            ...(matchesAdvanced ? { search: "?advanced=1" } : {}),
            hash: editorHash,
          }
        : routeId === "plugin-settings"
          ? {
              search: "?tab=advanced",
              hash: "#plugin-settings-advanced",
            }
          : {
              search: `?section=${encodedKey}${matchesAdvanced || key === "wizard" ? "&advanced=1" : ""}`,
              hash: editorHash,
            }),
    });
  }
  return matches;
}
