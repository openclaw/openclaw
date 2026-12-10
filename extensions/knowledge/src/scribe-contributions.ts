import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  PLUGIN_ID,
  SCRIBE_NAME,
  type ScribeDefinition,
  type SuppliedChoice,
  type SuppliedSetting,
} from "./scribes-catalog.js";

const CRON =
  /^[0-5]?\d (\* \* \* \*|([01]?\d|2[0-3]) \* \* (\*|[0-7])|([01]?\d|2[0-3])(,([01]?\d|2[0-3]))* \* \* 1-5)$/;
const MAX_SETTINGS = 4;
const MAX_CHOICES = 6;
const MAX_COMBINATIONS = 64;
const MAX_TOOLS = 16;
const TOOL = /^[a-z][a-z0-9_:.-]{0,63}$/;
const isTool = (value: unknown): value is string => typeof value === "string" && TOOL.test(value);

const name = (value: unknown) =>
  typeof value === "string" && SCRIBE_NAME.test(value) && !(value in Object.prototype)
    ? value
    : undefined;
function line(value: unknown, max = 200) {
  return typeof value === "string" && value.trim() && value.length <= max && !value.includes("\n")
    ? value.trim()
    : undefined;
}
const text = (value: unknown, max = 2000) =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;

function setting(value: unknown): SuppliedSetting | undefined {
  if (!isRecord(value) || !Array.isArray(value.choices)) {
    return undefined;
  }
  const choices = value.choices.flatMap((choice): SuppliedChoice[] => {
    const parsed = isRecord(choice) && {
      value: line(choice.value, 48),
      label: line(choice.label, 80),
      words: line(choice.words, 300),
    };
    return parsed && parsed.value && parsed.label && parsed.words
      ? [{ value: parsed.value, label: parsed.label, words: parsed.words }]
      : [];
  });
  const id = name(value.id);
  const label = line(value.label, 80);
  const settingsLine = line(value.line, 80);
  if (
    !id ||
    !label ||
    !settingsLine ||
    choices.length !== value.choices.length ||
    choices.length < 2 ||
    choices.length > MAX_CHOICES ||
    new Set(choices.map((choice) => choice.value)).size !== choices.length ||
    new Set(choices.map((choice) => choice.words)).size !== choices.length
  ) {
    return undefined;
  }
  const chosen = value.default === undefined ? choices[0]!.value : line(value.default, 48);
  if (!chosen || !choices.some((choice) => choice.value === chosen)) {
    return undefined;
  }
  return { id, label, line: settingsLine, choices, default: chosen };
}

export function parseScribeRecipe(recipe: unknown): ScribeDefinition | undefined {
  if (
    !isRecord(recipe) ||
    recipe.version !== 1 ||
    !isRecord(recipe.spec) ||
    typeof recipe.pluginId !== "string" ||
    !PLUGIN_ID.test(recipe.pluginId) ||
    recipe.pluginId in Object.prototype
  ) {
    return undefined;
  }
  const value = recipe.spec;
  const plugin = line(recipe.pluginName, 80);
  const id = name(recipe.id);
  const title = line(value.title, 60);
  const skill = name(value.skill);
  const blurb = text(value.blurb, 400);
  const work = text(value.work);
  const counts = line(value.counts, 400);
  const schedule =
    typeof value.schedule === "string" && CRON.test(value.schedule.trim())
      ? value.schedule.trim()
      : undefined;
  const settingsList: unknown[] | undefined =
    value.settings === undefined ? [] : Array.isArray(value.settings) ? value.settings : undefined;
  const settings = settingsList?.flatMap((entry) => setting(entry) ?? []) ?? [];
  const tools =
    value.tools === undefined
      ? []
      : Array.isArray(value.tools) && value.tools.length <= MAX_TOOLS && value.tools.every(isTool)
        ? value.tools
        : undefined;
  if (
    !plugin ||
    !id ||
    !title ||
    !skill ||
    !blurb ||
    !work ||
    !counts ||
    !schedule ||
    !settingsList ||
    !tools ||
    settings.length !== settingsList.length ||
    settings.length > MAX_SETTINGS ||
    new Set(settings.map((entry) => entry.id)).size !== settings.length ||
    settings.reduce((total, entry) => total * entry.choices.length, 1) > MAX_COMBINATIONS
  ) {
    return undefined;
  }
  return {
    id: `${recipe.pluginId}:${id}`,
    title,
    skill,
    icon: "box",
    tone: "teal",
    modes: ["ongoing"],
    supplied: {
      plugin,
      blurb,
      work,
      counts,
      schedule,
      settings,
      tools: [...new Set(["knowledge", recipe.pluginId, "skills_read", ...tools])],
    },
  };
}

export async function discoverScribes(
  host: Pick<ControlUiHost, "request">,
): Promise<ScribeDefinition[]> {
  const answer = await host
    .request<{ recipes?: unknown }>("plugins.recipes", { kind: "knowledge.scribe" })
    .catch(() => undefined);
  return (Array.isArray(answer?.recipes) ? answer.recipes : []).flatMap(
    (recipe) => parseScribeRecipe(recipe) ?? [],
  );
}
