/**
 * Scribes other plugins supply. A plugin registers a Gateway method whose name ends in
 * `.knowledgeScribes.v1`; the Scribes page finds it in `plugins.uiDescriptors`, asks it with
 * `{ version: 1 }` and shows, starts and schedules each scribe it answers with like a built-in
 * one. Knowledge keeps the prompt's frame (access check, status line, failure rule), the
 * automation and its saved run message; the plugin supplies the words, settings and skill.
 */
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { setSuppliedScribes, type ScribeDefinition } from "./scribes-catalog.js";

/** The end of every Gateway method name that supplies scribes. */
export const SCRIBES_METHOD_SUFFIX = ".knowledgeScribes.v1";

/** One choice of a supplied setting: its dialog label and the words its settings line uses. */
type SuppliedChoice = { value: string; label: string; words: string };

/** A supplied scribe's setting: one choice of a few, shown as `<line>: <words>.` in its prompt. */
export type SuppliedSetting = {
  id: string;
  label: string;
  line: string;
  choices: readonly SuppliedChoice[];
  default: string;
};

/** What a scribe another plugin supplies says and offers, as Knowledge read it. */
export type SuppliedScribe = {
  plugin: { id: string; name: string };
  blurb: string;
  purpose: string;
  work: string;
  counts: string;
  /** Cron expression of its ongoing runs, in a form the Scribes page words itself. */
  schedule?: string;
  settings: readonly SuppliedSetting[];
  /** Settings lines only scheduled runs carry, such as how much one run takes on. */
  scheduledLines: readonly string[];
  /** Wording earlier versions of the plugin generated, so their unedited run messages upgrade. */
  earlier: readonly { work?: string; counts?: string; scheduledLines?: readonly string[] }[];
};

const ID = /^[a-z][a-z0-9-]{0,47}$/;
// Hourly at a minute, daily, weekly on one day, or weekdays at one or more hours.
const CRON = /^\d{1,2} (\* \* \* \*|\d{1,2} \* \* (\*|[0-7])|\d{1,2}(,\d{1,2})* \* \* 1-5)$/;
const MAX_SETTINGS = 4;
const MAX_CHOICES = 6;
const MAX_COMBINATIONS = 64;
const MAX_LINES = 4;
const MAX_EARLIER = 10;

// Trimmed single-line text up to `max` characters; undefined otherwise.
function line(value: unknown, max = 200) {
  return typeof value === "string" && value.trim() && value.length <= max && !value.includes("\n")
    ? value.trim()
    : undefined;
}
// Trimmed text up to `max` characters, which may span lines; undefined otherwise.
const text = (value: unknown, max = 2000) =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : undefined;

function lines(value: unknown) {
  if (value === undefined) {
    return [];
  }
  const parsed =
    Array.isArray(value) && value.length <= MAX_LINES ? value.map((v) => line(v, 400)) : [];
  return parsed.length === (value as unknown[]).length && parsed.every(Boolean)
    ? (parsed as string[])
    : undefined;
}

function setting(value: unknown): SuppliedSetting | undefined {
  if (!isRecord(value) || !Array.isArray(value.choices)) {
    return undefined;
  }
  const choices = value.choices.map((choice) =>
    isRecord(choice) && line(choice.value, 48) && line(choice.label, 80) && line(choice.words, 300)
      ? {
          value: line(choice.value, 48)!,
          label: line(choice.label, 80)!,
          words: line(choice.words, 300)!,
        }
      : undefined,
  );
  const id = typeof value.id === "string" && ID.test(value.id) ? value.id : undefined;
  const label = line(value.label, 80);
  const settingsLine = line(value.line, 80);
  if (
    !id ||
    !label ||
    !settingsLine ||
    choices.length < 2 ||
    choices.length > MAX_CHOICES ||
    !choices.every(Boolean) ||
    new Set(choices.map((choice) => choice!.value)).size !== choices.length
  ) {
    return undefined;
  }
  const valid = choices as SuppliedChoice[];
  const fallback = valid[0]!.value;
  const chosen = value.default === undefined ? fallback : line(value.default, 48);
  if (!chosen || !valid.some((choice) => choice.value === chosen)) {
    return undefined;
  }
  return { id, label, line: settingsLine, choices: valid, default: chosen };
}

/**
 * One scribe of a plugin's answer, or undefined when any field breaks the contract: a scribe
 * Knowledge can't read fully is left out rather than shown in part.
 */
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
  const modes = Array.isArray(value.modes)
    ? (["ongoing", "once"] as const).filter((mode) => (value.modes as unknown[]).includes(mode))
    : [];
  const schedule =
    typeof value.schedule === "string" && CRON.test(value.schedule.trim())
      ? value.schedule.trim()
      : undefined;
  const rawSettings = value.settings === undefined ? [] : value.settings;
  const settings = Array.isArray(rawSettings) ? rawSettings.map(setting) : [undefined];
  const scheduledLines = lines(value.scheduledLines);
  const rawEarlier = value.earlier === undefined ? [] : value.earlier;
  const earlier = Array.isArray(rawEarlier)
    ? rawEarlier.map((entry) => {
        if (!isRecord(entry)) {
          return undefined;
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
        return Object.values(parsed).every((part) => part !== undefined) ? parsed : undefined;
      })
    : [undefined];
  const combinations = settings.reduce((total, entry) => total * (entry?.choices.length ?? 1), 1);
  if (
    !id ||
    !title ||
    !skill ||
    !blurb ||
    !purpose ||
    !work ||
    !counts ||
    !modes.length ||
    modes.length !== (value.modes as unknown[]).length ||
    (modes.includes("ongoing") && !schedule) ||
    settings.length > MAX_SETTINGS ||
    !settings.every(Boolean) ||
    new Set(settings.map((entry) => entry!.id)).size !== settings.length ||
    combinations > MAX_COMBINATIONS ||
    !scheduledLines ||
    earlier.length > MAX_EARLIER ||
    !earlier.every(Boolean)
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
      settings: settings as SuppliedSetting[],
      scheduledLines,
      earlier: earlier as SuppliedScribe["earlier"],
    },
  };
}

/** The scribes one method answered with; none when the answer is not a version 1 answer. */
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

/**
 * Ask every enabled plugin that supplies scribes, and record their scribes for the page. The
 * first answer with an id wins; built-in ids are never replaced. A plugin that does not answer
 * supplies nothing this time, so its saved automations read as unavailable. When the method
 * list itself can't be read, the scribes found last stay.
 */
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
