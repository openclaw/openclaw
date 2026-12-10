import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  PLUGIN_ID,
  SCRIBE_NAME,
  type ScribeDefinition,
  type SuppliedChoice,
  type SuppliedSetting,
} from "./scribes-catalog.js";

export const SCRIBES_METHOD_SUFFIX = ".knowledgeScribes.v1";

const CRON =
  /^[0-5]?\d (\* \* \* \*|([01]?\d|2[0-3]) \* \* (\*|[0-7])|([01]?\d|2[0-3])(,([01]?\d|2[0-3]))* \* \* 1-5)$/;
const MAX_SETTINGS = 4;
const MAX_CHOICES = 6;
const MAX_COMBINATIONS = 64;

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

export function parseSuppliedScribe(
  value: unknown,
  contributor: string,
  plugin: string,
): ScribeDefinition | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = name(value.id);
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
  if (
    !id ||
    !title ||
    !skill ||
    !blurb ||
    !work ||
    !counts ||
    !schedule ||
    !settingsList ||
    settings.length !== settingsList.length ||
    settings.length > MAX_SETTINGS ||
    new Set(settings.map((entry) => entry.id)).size !== settings.length ||
    settings.reduce((total, entry) => total * entry.choices.length, 1) > MAX_COMBINATIONS
  ) {
    return undefined;
  }
  return {
    id: `${contributor}:${id}`,
    title,
    skill,
    icon: "box",
    tone: "teal",
    modes: ["ongoing"],
    supplied: { plugin, blurb, work, counts, schedule, settings },
  };
}

export function parseScribesAnswer(answer: unknown, contributor: string): ScribeDefinition[] {
  if (!isRecord(answer) || answer.version !== 1 || !Array.isArray(answer.scribes)) {
    return [];
  }
  const plugin = line(isRecord(answer.plugin) ? answer.plugin.name : undefined, 80);
  return plugin
    ? answer.scribes.flatMap((entry) => parseSuppliedScribe(entry, contributor, plugin) ?? [])
    : [];
}

export async function discoverScribes(
  host: Pick<ControlUiHost, "request">,
): Promise<ScribeDefinition[]> {
  const owners = async () => {
    const descriptors = await host
      .request<{ methodOwners?: unknown }>("plugins.uiDescriptors", { methodOwners: true })
      .catch(() => undefined);
    return isRecord(descriptors?.methodOwners) ? descriptors.methodOwners : {};
  };
  const answers = await Promise.all(
    Object.entries(await owners()).flatMap(([method, owner]) => {
      const contributor =
        method.endsWith(SCRIBES_METHOD_SUFFIX) &&
        typeof owner === "string" &&
        PLUGIN_ID.test(owner) &&
        !(owner in Object.prototype)
          ? owner
          : undefined;
      return contributor
        ? [
            host
              .request(method, { version: 1 })
              .then((answer) => ({
                method,
                contributor,
                scribes: parseScribesAnswer(answer, contributor),
              }))
              .catch(() => ({ method, contributor, scribes: [] })),
          ]
        : [];
    }),
  );
  const current = answers.length > 0 ? await owners() : {};
  const ids = new Set<string>();
  return answers
    .flatMap(({ method, contributor, scribes }) => (current[method] === contributor ? scribes : []))
    .filter((scribe) => !ids.has(scribe.id) && ids.add(scribe.id));
}
