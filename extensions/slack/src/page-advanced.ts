import { selectedAccount, type SlackPageState } from "./page-data.js";
import { button, el, errorMessage, note, panel, setNote } from "./page-dom.js";

type ConfigSnapshot = { hash?: string; config?: Record<string, unknown> };
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Merge patch from `before` to `after`: removed keys become null; arrays are replaced whole. */
function diff(before: Json, after: Json, path: string, arrays: string[]): Json {
  const patch: Json = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const childPath = `${path}.${key}`;
    if (!(key in after)) {
      patch[key] = null;
    } else if (isObject(before[key]) && isObject(after[key])) {
      const child = diff(before[key], after[key], childPath, arrays);
      if (Object.keys(child).length) {
        patch[key] = child;
      }
    } else if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) {
      if (Array.isArray(after[key])) {
        arrays.push(childPath);
      }
      patch[key] = after[key];
    }
  }
  return patch;
}

function at(config: Record<string, unknown> | undefined, path: readonly string[]): unknown {
  let value: unknown = config;
  for (const key of path) {
    value =
      value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  }
  return value;
}

/**
 * Every Slack setting as JSON. Secrets arrive redacted and the config owner
 * restores them on save, so an untouched placeholder keeps the stored value.
 */
export function renderAdvanced(state: SlackPageState): HTMLElement {
  const root = el("div", undefined, "slack-section");
  const account = selectedAccount(state);
  if (!account) {
    return root;
  }
  const editor = el("textarea", undefined, "slack-input slack-code slack-editor");
  editor.spellcheck = false;
  editor.rows = 24;
  editor.value = "Loading…";
  editor.disabled = true;
  const message = note("");
  let hash: string | undefined;
  let original = "";
  let originalValue: Json = {};
  const save = button("Save", () => void submit(), "slack-button slack-button--primary");
  const reset = button("Reset", () => {
    editor.value = original;
    setNote(message, "");
  });
  save.disabled = true;

  const load = async () => {
    const snapshot = await state.host.request<ConfigSnapshot>("config.get", {});
    hash = snapshot.hash;
    const value = at(snapshot.config, account.configPath);
    originalValue = isObject(value) ? value : {};
    original = JSON.stringify(originalValue, null, 2);
    editor.value = original;
    editor.disabled = false;
    save.disabled = false;
  };
  const submit = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(editor.value);
    } catch (error) {
      setNote(message, `That isn't valid JSON: ${errorMessage(error)}`, "danger");
      return;
    }
    if (!isObject(parsed)) {
      setNote(message, "The Slack settings must be a JSON object.", "danger");
      return;
    }
    const arrays: string[] = [];
    const changes = diff(originalValue, parsed, account.configPath.join("."), arrays);
    if (!Object.keys(changes).length) {
      setNote(message, "Nothing changed.");
      return;
    }
    let patch: unknown = changes;
    for (const key of account.configPath.toReversed()) {
      patch = { [key]: patch };
    }
    save.disabled = true;
    setNote(message, "Saving…");
    try {
      await state.host.request("config.patch", {
        raw: JSON.stringify(patch),
        ...(hash ? { baseHash: hash } : {}),
        ...(arrays.length ? { replacePaths: arrays } : {}),
        note: "Slack settings JSON from the Slack page",
      });
      await state.reload();
    } catch (error) {
      save.disabled = false;
      setNote(message, `Could not save: ${errorMessage(error)}`, "danger");
    }
  };
  void load().catch((error) =>
    setNote(message, `Could not load config: ${errorMessage(error)}`, "danger"),
  );

  const actions = el("div", undefined, "slack-actions");
  actions.append(message, reset, save);
  root.append(
    panel(
      "All Slack settings",
      `Edit ${account.configPath.join(".")} directly. Secrets show as redacted placeholders; leave them as they are to keep the saved values. The Gateway validates the result before applying it.`,
      editor,
      actions,
    ),
  );
  return root;
}
