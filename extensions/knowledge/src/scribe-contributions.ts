import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  setSuppliedScribes,
  type ScribeDefinition,
  type SuppliedChoice,
  type SuppliedScribe,
  type SuppliedSetting,
} from "./scribes-catalog.js";

export const SCRIBES_METHOD_SUFFIX = ".knowledgeScribes.v1";

const ID = /^[a-z][a-z0-9-]{0,47}$/;
const CRON =
  /^[1-5]?\d (\* \* \* \*|(1?\d|2[0-3]) \* \* (\*|[0-7])|(1?\d|2[0-3])(,(1?\d|2[0-3]))* \* \* 1-5)$/;
const MAX_SETTINGS = 4;
const MAX_CHOICES = 6;
const MAX_COMBINATIONS = 64;
const MAX_LINES = 4;
const MAX_EARLIER = 10;

function line(value: unknown, max = 200) {
  return typeof value === "string" && value.trim() && value.length <= max && !value.includes("\n")
    ? value.trim()
    : undefined;
}
const text = (value: unknown, max = 2000) =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;

function lines(value: unknown) {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_LINES) {
    return undefined;
  }
  const parsed = value.flatMap((v) => line(v, 400) ?? []);
  return parsed.length === value.length ? parsed : undefined;
}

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
  const id = typeof value.id === "string" && ID.test(value.id) ? value.id : undefined;
  const label = line(value.label, 80);
  const settingsLine = line(value.line, 80);
  if (
    !id ||
    !label ||
    !settingsLine ||
    choices.length !== value.choices.length ||
    choices.length < 2 ||
    choices.length > MAX_CHOICES ||
    new Set(choices.map((choice) => choice.value)).size !== choices.length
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
  plugin: SuppliedScribe["plugin"],
): ScribeDefinition | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = typeof value.id === "string" && ID.test(value.id) ? value.id : undefined;
  const title = line(value.title, 60);
  const skill = typeof value.skill === "string" && ID.test(value.skill) ? value.skill : undefined;
  const blurb = text(value.blurb, 400);
  const purpose = text(value.purpose);
  const work = text(value.work);
  const counts = line(value.counts, 400);
  const rawModes: unknown[] = Array.isArray(value.modes) ? value.modes : [];
  const modes = (["ongoing", "once"] as const).filter((mode) => rawModes.includes(mode));
  const schedule =
    typeof value.schedule === "string" && CRON.test(value.schedule.trim())
      ? value.schedule.trim()
      : undefined;
  const rawSettings: unknown = value.settings ?? [];
  const settingsList: unknown[] = Array.isArray(rawSettings) ? rawSettings : [undefined];
  const settings = settingsList.flatMap((entry) => setting(entry) ?? []);
  const scheduledLines = lines(value.scheduledLines);
  const rawEarlier: unknown = value.earlier ?? [];
  const earlierList: unknown[] = Array.isArray(rawEarlier) ? rawEarlier : [undefined];
  const earlier = earlierList.flatMap((entry) => {
    if (!isRecord(entry)) {
      return [];
    }
    const parsed: { work?: string; counts?: string; scheduledLines?: string[] } = {};
    if (entry.work !== undefined) {
      parsed.work = text(entry.work);
    }
    if (entry.counts !== undefined) {
      parsed.counts = line(entry.counts, 400);
    }
    if (entry.scheduledLines !== undefined) {
      parsed.scheduledLines = lines(entry.scheduledLines);
    }
    return Object.values(parsed).every((part) => part !== undefined) ? [parsed] : [];
  });
  const combinations = settings.reduce((total, entry) => total * entry.choices.length, 1);
  if (
    !id ||
    !title ||
    !skill ||
    !blurb ||
    !purpose ||
    !work ||
    !counts ||
    !modes.length ||
    modes.length !== rawModes.length ||
    (modes.includes("ongoing") && !schedule) ||
    settings.length !== settingsList.length ||
    settings.length > MAX_SETTINGS ||
    new Set(settings.map((entry) => entry.id)).size !== settings.length ||
    combinations > MAX_COMBINATIONS ||
    !scheduledLines ||
    earlier.length !== earlierList.length ||
    earlier.length > MAX_EARLIER
  ) {
    return undefined;
  }
  return {
    id,
    title,
    skill,
    icon: "box",
    tone: "teal",
    modes,
    supplied: {
      plugin,
      blurb,
      purpose,
      work,
      counts,
      ...(schedule && { schedule }),
      settings,
      scheduledLines,
      earlier,
    },
  };
}

export function parseScribesAnswer(answer: unknown): ScribeDefinition[] {
  if (!isRecord(answer) || answer.version !== 1 || !Array.isArray(answer.scribes)) {
    return [];
  }
  const plugin = isRecord(answer.plugin) ? answer.plugin : {};
  const id = typeof plugin.id === "string" && plugin.id.trim() ? plugin.id.trim() : undefined;
  const name = line(plugin.name, 80);
  if (!id || !name) {
    return [];
  }
  return answer.scribes.flatMap((entry) => parseSuppliedScribe(entry, { id, name }) ?? []);
}

export async function discoverScribes(host: Pick<ControlUiHost, "request">) {
  const descriptors = await host
    .request<{ methods?: unknown }>("plugins.uiDescriptors", {})
    .catch(() => undefined);
  if (!descriptors || !Array.isArray(descriptors.methods)) {
    return;
  }
  const methods = descriptors.methods.filter(
    (method): method is string =>
      typeof method === "string" && method.endsWith(SCRIBES_METHOD_SUFFIX),
  );
  const answers = await Promise.all(
    methods.map((method) =>
      host
        .request(method, { version: 1 })
        .then(parseScribesAnswer)
        .catch(() => []),
    ),
  );
  const ids = new Set<string>();
  setSuppliedScribes(answers.flat().filter((scribe) => !ids.has(scribe.id) && ids.add(scribe.id)));
}
