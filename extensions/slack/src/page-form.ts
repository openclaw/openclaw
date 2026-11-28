import { patchSlackConfig, type SlackAdminAccount, type SlackPageState } from "./page-data.js";
import { button, el, errorMessage, note, setNote } from "./page-dom.js";

/** One editable config value, relative to the account's config path. */
export type FormControl = {
  path: readonly string[];
  initial: unknown;
  /** `undefined` removes the key so the inherited or default value applies again. */
  read: () => unknown;
};

export function readSetting(settings: Record<string, unknown>, path: readonly string[]): unknown {
  let value: unknown = settings;
  for (const key of path) {
    value =
      value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  }
  return value;
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/**
 * Wrap sections in a form that tracks unsaved edits and writes only changed values.
 * The config owner validates the patch; its error text is shown as written.
 */
export function settingsForm(
  state: SlackPageState,
  account: SlackAdminAccount,
  content: Node[],
  controls: () => readonly FormControl[],
  label: string,
) {
  const form = el("div", undefined, "slack-form");
  const bar = el("div", undefined, "slack-savebar");
  const message = note("");
  const discard = button("Discard", () => void state.reload());
  const save = button("Save changes", () => void submit(), "slack-button slack-button--primary");
  bar.append(message, discard, save);
  bar.hidden = true;
  form.append(...content, bar);

  const changes = () => controls().filter((control) => !same(control.read(), control.initial));
  const refresh = () => {
    const count = changes().length;
    bar.hidden = count === 0;
    if (count) {
      setNote(message, `${count} unsaved change${count === 1 ? "" : "s"}`);
    }
  };
  form.addEventListener("input", refresh);
  form.addEventListener("change", refresh);

  const submit = async () => {
    const pending = changes();
    if (!pending.length) {
      return;
    }
    const patch: Record<string, unknown> = {};
    for (const control of pending) {
      let target = patch;
      for (const key of control.path.slice(0, -1)) {
        target = (target[key] ??= {}) as Record<string, unknown>;
      }
      target[control.path.at(-1)!] = control.read() ?? null;
    }
    save.disabled = true;
    discard.disabled = true;
    setNote(message, "Saving…");
    try {
      await patchSlackConfig(
        state.host,
        account.configPath,
        patch,
        `Slack ${label} from the Slack page`,
      );
      await state.reload();
    } catch (error) {
      save.disabled = false;
      discard.disabled = false;
      setNote(message, `Could not save: ${errorMessage(error)}`, "danger");
    }
  };
  return { node: form, refresh };
}
