import { isDeepStrictEqual } from "node:util";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveConfigEnvVars } from "../config/env-substitution.js";
import { createConfigRuntimeEnv } from "../config/env-vars.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRecord } from "../plugins/manifest-registry.js";
import { resolvePluginConfigEnablement } from "../plugins/plugin-config-enablement.js";
import type { PluginConfigUiHint } from "../plugins/types.js";
import { getPath, setPathCreateStrict } from "../secrets/path-utils.js";
import {
  parseConcreteConfigPathTokens,
  type ConcreteConfigPathSegment,
} from "../shared/dot-path.js";
import type { JsonSchemaObject } from "../shared/json-schema.types.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import { t } from "./i18n/index.js";
import type { WizardPrompter } from "./prompts.js";

type ConfigurablePlugin = {
  id: string;
  name: string;
  uiHints: Record<string, PluginConfigUiHint>;
  jsonSchema?: JsonSchemaObject;
  manifest: PluginManifestRecord;
};

const loadPluginMetadataSnapshotModule = createLazyRuntimeModule(
  () => import("../plugins/plugin-metadata-snapshot.js"),
);

type JsonSchemaProperty = {
  type?: string;
  enum?: unknown[];
};

function getExistingPluginConfig(
  config: OpenClawConfig,
  pluginId: string,
): Record<string, unknown> {
  return (config.plugins?.entries?.[pluginId]?.config as Record<string, unknown>) ?? {};
}

function resolvePluginField(
  fieldKey: string,
  existing: Record<string, unknown>,
  jsonSchema?: JsonSchemaObject,
): { pathSegments: ConcreteConfigPathSegment[]; schemaProp?: JsonSchemaProperty } {
  const segments = parseConcreteConfigPathTokens(fieldKey);
  let value: unknown = existing;
  let cursor: unknown = jsonSchema;

  const pathSegments = segments.map((segment) => {
    const schema =
      cursor && typeof cursor === "object" ? (cursor as Record<string, unknown>) : undefined;
    const arrayContainer = Array.isArray(value) || (value == null && schema?.type === "array");
    const arrayIndex =
      typeof segment === "string" && arrayContainer
        ? parseConfigPathArrayIndex(segment)
        : undefined;
    const resolved = arrayIndex ?? segment;
    value =
      value !== null && typeof value === "object"
        ? Reflect.get(value, String(resolved))
        : undefined;
    const properties = schema?.properties;
    cursor =
      schema?.type === "array"
        ? schema.items
        : properties && typeof properties === "object"
          ? (properties as Record<string, unknown>)[String(segment)]
          : undefined;
    return resolved;
  });
  return {
    pathSegments,
    schemaProp: cursor && typeof cursor === "object" ? (cursor as JsonSchemaProperty) : undefined,
  };
}

function hasSavedValue(value: unknown, schemaProp?: JsonSchemaProperty): boolean {
  return (
    (value !== undefined && value !== null && value !== "") ||
    (Array.isArray(schemaProp?.enum) && schemaProp.enum.includes(value))
  );
}

function formatCurrentValue(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  return JSON.stringify(value);
}

function parseJsonNumberInput(value: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function discoverConfigurablePlugins(
  manifestPlugins: readonly PluginManifestRecord[],
): ConfigurablePlugin[] {
  const result: ConfigurablePlugin[] = [];
  for (const plugin of manifestPlugins) {
    if (!plugin.configUiHints) {
      continue;
    }
    const promptableHints: Record<string, PluginConfigUiHint> = {};
    for (const [key, hint] of Object.entries(plugin.configUiHints)) {
      if (!hint.advanced) {
        promptableHints[key] = hint;
      }
    }
    if (Object.keys(promptableHints).length === 0) {
      continue;
    }
    result.push({
      id: plugin.id,
      name: plugin.name ?? plugin.id,
      uiHints: promptableHints,
      jsonSchema: plugin.configSchema,
      manifest: plugin,
    });
  }
  return result.toSorted((a, b) => a.name.localeCompare(b.name));
}

async function listEnabledConfigurableManifestPlugins(params: {
  config: OpenClawConfig;
  workspaceDir?: string;
}): Promise<readonly PluginManifestRecord[]> {
  const { loadPluginMetadataSnapshot } = await loadPluginMetadataSnapshotModule();
  const snapshot = loadPluginMetadataSnapshot({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: process.env,
  });
  return snapshot.plugins.filter((plugin) => {
    const entry = params.config.plugins?.entries?.[plugin.id];
    return plugin.enabledByDefault || entry?.enabled === true;
  });
}

function isListGap(settings: unknown, path: readonly ConcreteConfigPathSegment[]): boolean {
  let value = settings;
  return path.some((part) => {
    const list = Array.isArray(value) ? value : undefined;
    value = Reflect.get(Object(value), part);
    return list !== undefined && Number(part) < list.length && value === undefined;
  });
}

async function promptPluginFields(params: {
  plugin: ConfigurablePlugin;
  config: OpenClawConfig;
  prompter: WizardPrompter;
  showConfigured?: boolean;
}): Promise<OpenClawConfig> {
  const { plugin, config, prompter } = params;
  const existing = getExistingPluginConfig(config, plugin.id);
  type Answer = { pathSegments: ConcreteConfigPathSegment[]; value: unknown };
  const answers = new Map<string, Answer>();
  const skipped = new Map<string, Answer>();

  const ask = async (key: string, needed = false) => {
    const hint = plugin.uiHints[key]!;
    const { pathSegments, schemaProp } = resolvePluginField(key, existing, plugin.jsonSchema);
    const currentValue = getPath(existing, pathSegments.map(String));
    const enumValues = Array.isArray(schemaProp?.enum) ? schemaProp.enum : undefined;
    const hasValue = hasSavedValue(currentValue, schemaProp);

    if (hasValue && !params.showConfigured) {
      return;
    }

    const label = terminalText`${hint.label ?? key}`;
    const helpSuffix = hint.help ? terminalText` — ${hint.help}` : "";

    if (hint.sensitive) {
      await prompter.note(
        t("wizard.plugins.sensitiveField", {
          label,
          plugin: plugin.id,
          field: key,
        }),
        t("wizard.plugins.sensitiveTitle"),
      );
      return;
    }

    let nextValue: unknown;
    const choices =
      enumValues ??
      (schemaProp?.type === "boolean" && !hasValue && !needed ? [true, false] : undefined);
    if (choices) {
      const options = choices.map((choice, index) => ({
        value: String(index),
        label: enumValues
          ? terminalText`${JSON.stringify(choice) ?? String(choice)}`
          : choice
            ? "Yes"
            : "No",
      }));
      if (!needed) {
        options.unshift({
          value: "__keep__",
          label: hasValue
            ? t("wizard.plugins.currentValue", {
                value: terminalText`${formatCurrentValue(currentValue) || JSON.stringify(currentValue)}`,
              })
            : t("wizard.plugins.useDefault"),
        });
      }
      const selected = await prompter.select({
        message: `${label}${helpSuffix}`,
        options,
        initialValue: needed ? undefined : "__keep__",
        searchable: !enumValues,
      });
      const keep = !needed && (selected === "__keep__" || selected === undefined);
      if (keep) {
        if (!hasValue) {
          skipped.set(key, { pathSegments, value: enumValues ? enumValues[0] : false });
        }
        return;
      }
      nextValue = choices[Number(selected)];
    } else if (schemaProp?.type === "boolean") {
      nextValue = await prompter.confirm({
        message: `${label}${helpSuffix}`,
        initialValue: typeof currentValue === "boolean" ? currentValue : false,
      });
      if (nextValue === currentValue) {
        return;
      }
    } else {
      const isArray = schemaProp?.type === "array";
      const numberType =
        schemaProp?.type === "number" || schemaProp?.type === "integer"
          ? schemaProp.type
          : undefined;
      const currentStr = isArray
        ? Array.isArray(currentValue)
          ? currentValue.join(", ")
          : ""
        : formatCurrentValue(currentValue);
      const input = await prompter.text({
        message: `${label}${isArray ? t("wizard.plugins.arrayPromptSuffix") : ""}${helpSuffix}`,
        initialValue: currentStr,
        placeholder: hint.placeholder
          ? terminalText`${hint.placeholder}`
          : isArray
            ? t("wizard.plugins.arrayPlaceholder")
            : undefined,
        validate: numberType
          ? (value) => {
              const trimmed = value.trim();
              if (!trimmed) {
                return undefined;
              }
              const parsed = parseJsonNumberInput(trimmed);
              return parsed !== undefined && (numberType === "number" || Number.isInteger(parsed))
                ? undefined
                : t(
                    numberType === "integer"
                      ? "wizard.plugins.invalidInteger"
                      : "wizard.plugins.invalidNumber",
                  );
            }
          : undefined,
      });
      const trimmed = input.trim();
      if (trimmed === currentStr) {
        return;
      }
      nextValue = trimmed
        ? isArray
          ? normalizeStringEntries(trimmed.split(","))
          : trimmed
        : undefined;
      if (trimmed && numberType) {
        nextValue = JSON.parse(trimmed);
      }
    }
    answers.set(key, { pathSegments, value: nextValue });
  };

  for (const key of Object.keys(plugin.uiHints)) {
    await ask(key);
  }

  const applyAnswers = (values: ReadonlyMap<string, Answer>): OpenClawConfig => {
    const settings = structuredClone(existing);
    for (const key of Object.keys(plugin.uiHints)) {
      const answer = values.get(key);
      if (answer) {
        setPathCreateStrict(settings, answer.pathSegments, structuredClone(answer.value));
      }
    }
    return {
      ...config,
      plugins: {
        ...config.plugins,
        entries: {
          ...config.plugins?.entries,
          [plugin.id]: { ...config.plugins?.entries?.[plugin.id], config: settings },
        },
      },
    };
  };

  const env = createConfigRuntimeEnv(config, process.env);
  const resolveTyped = ({ pathSegments, value }: Answer): Answer => {
    const saved = getPath(existing, pathSegments.map(String));
    const resolve = (item: unknown) =>
      Array.isArray(saved) && saved.includes(item)
        ? item
        : resolveConfigEnvVars(item, env, { onMissing: () => {} });
    return { pathSegments, value: Array.isArray(value) ? value.map(resolve) : resolve(value) };
  };

  const findErrors = (tried: Iterable<[string, Answer]>) => {
    const typed = [...answers].map(([key, answer]) => [key, resolveTyped(answer)] as const);
    const written = JSON.stringify(applyAnswers(new Map([...tried, ...typed])));
    const result = resolvePluginConfigEnablement({
      config: JSON.parse(written),
      pluginId: plugin.id,
      manifest: plugin.manifest,
    });
    return result.mode === "invalid" ? result.errors : [];
  };

  const findNeeded = () => {
    const errors = findErrors([]);
    const settings = getExistingPluginConfig(applyAnswers(answers), plugin.id);
    const questions = [...skipped];
    const curable = errors.every(({ valuePath = [] }) =>
      questions.some(([, { pathSegments }]) =>
        valuePath.every((part, index) => part === String(pathSegments[index])),
      ),
    );
    const named = questions.find(
      ([, { pathSegments }]) =>
        isListGap(settings, pathSegments) ||
        errors.some(({ valuePath }) => isDeepStrictEqual(valuePath, pathSegments.map(String))),
    );
    if ((named && curable) || !errors.length) {
      return named?.[0];
    }
    return questions.find((_, index) => !findErrors(questions.slice(0, index + 1)).length)?.[0];
  };

  for (let key = findNeeded(); key; key = findNeeded()) {
    skipped.delete(key);
    await prompter.note(t("wizard.plugins.needed"), terminalText`${plugin.name}`);
    await ask(key, true);
  }
  if (!answers.size) {
    return config;
  }
  return applyAnswers(findErrors([]).length ? new Map([...skipped, ...answers]) : answers);
}

export async function setupPluginConfig(params: {
  config: OpenClawConfig;
  prompter: WizardPrompter;
  workspaceDir?: string;
}): Promise<OpenClawConfig> {
  const manifestPlugins = await listEnabledConfigurableManifestPlugins(params);

  const unconfigured = discoverConfigurablePlugins(manifestPlugins).filter((plugin) => {
    const existing = getExistingPluginConfig(params.config, plugin.id);
    return Object.keys(plugin.uiHints).some((key) => {
      const { pathSegments, schemaProp } = resolvePluginField(key, existing, plugin.jsonSchema);
      return !hasSavedValue(getPath(existing, pathSegments.map(String)), schemaProp);
    });
  });

  if (unconfigured.length === 0) {
    return params.config;
  }

  const selected = await params.prompter.multiselect({
    message: t("wizard.plugins.configureSelectOnboard"),
    options: [
      {
        value: "__skip__",
        label: t("common.skipForNow"),
        hint: t("wizard.plugins.skipConfigHint"),
      },
      ...unconfigured.map((p) => ({
        value: p.id,
        label: terminalText`${p.name}`,
        hint: t("wizard.plugins.fieldsCount", {
          count: Object.keys(p.uiHints).length,
          plural: Object.keys(p.uiHints).length === 1 ? "" : "s",
        }),
      })),
    ],
  });

  let config = params.config;
  for (const pluginId of selected.filter((value) => value !== "__skip__")) {
    const plugin = unconfigured.find((p) => p.id === pluginId);
    if (!plugin) {
      continue;
    }
    await params.prompter.note(
      t("wizard.plugins.configurePlugin", { plugin: terminalText`${plugin.name}` }),
      t("wizard.plugins.configureFieldsTitle"),
    );
    config = await promptPluginFields({
      plugin,
      config,
      prompter: params.prompter,
    });
  }

  return config;
}

export async function configurePluginConfig(params: {
  config: OpenClawConfig;
  prompter: WizardPrompter;
  workspaceDir?: string;
}): Promise<OpenClawConfig> {
  const manifestPlugins = await listEnabledConfigurableManifestPlugins(params);

  const configurable = discoverConfigurablePlugins(manifestPlugins);

  if (configurable.length === 0) {
    await params.prompter.note(
      t("wizard.plugins.configureEmpty"),
      t("wizard.plugins.configureEmptyTitle"),
    );
    return params.config;
  }

  const selected = await params.prompter.select({
    message: t("wizard.plugins.configureSelect"),
    options: [
      ...configurable.map((p) => {
        const existing = getExistingPluginConfig(params.config, p.id);
        const configuredCount = Object.keys(p.uiHints).filter((k) => {
          const { pathSegments, schemaProp } = resolvePluginField(k, existing, p.jsonSchema);
          return hasSavedValue(getPath(existing, pathSegments.map(String)), schemaProp);
        }).length;
        const totalCount = Object.keys(p.uiHints).length;
        return {
          value: p.id,
          label: terminalText`${p.name}`,
          hint: t("wizard.plugins.configuredCount", {
            configured: configuredCount,
            total: totalCount,
          }),
        };
      }),
      { value: "__skip__", label: t("common.back"), hint: t("wizard.plugins.configureBackHint") },
    ],
    searchable: true,
  });

  if (selected === "__skip__") {
    return params.config;
  }

  const plugin = configurable.find((p) => p.id === selected);
  if (!plugin) {
    return params.config;
  }

  return promptPluginFields({
    plugin,
    config: params.config,
    prompter: params.prompter,
    showConfigured: true,
  });
}
