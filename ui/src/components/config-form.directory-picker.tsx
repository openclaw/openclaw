import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { registerSettingsEnglish } from "../i18n/locales/en-settings.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import {
  createDirectorySearch,
  formatDirectoryEntry,
  type ConfigDirectoryEntry,
  type ConfigDirectoryEntryKind,
  type ConfigDirectoryLookup,
  type DirectorySearchState,
} from "./config-form.directory-picker.ts";
import {
  FieldRow,
  resolveConfigFieldPresentation,
  type ConfigNodeRenderParams,
} from "./config-form.node.shared.tsx";
import { configFieldId } from "./config-form.shared.ts";

registerEnglishCatalog(registerSettingsEnglish);

/**
 * Text input with a debounced directory typeahead. Picking writes the stable id; manual id
 * entry always works, and a failed lookup only adds a notice without blocking the field.
 */
export function DirectoryPickerControl(props: {
  value: string;
  ariaLabel: string;
  disabled: boolean;
  kind: ConfigDirectoryEntryKind;
  directory: ConfigDirectoryLookup;
  placeholder?: string;
  describedBy?: string;
  listId: string;
  /** Returns false when the value was rejected; the input shows the stored value again. */
  onSubmitValue: (next: string) => boolean;
}): JSX.Element {
  let input: HTMLInputElement | undefined;
  const [search, setSearch] = createSignal<DirectorySearchState>({
    query: "",
    status: "idle",
    options: [],
  });
  const [open, setOpen] = createSignal(false);
  const [resolved, setResolved] = createSignal<ConfigDirectoryEntry | null>(null);
  const lookup = createDirectorySearch({
    directory: props.directory,
    kind: props.kind,
    onState: setSearch,
  });
  onCleanup(() => lookup.stop());
  let resolveRequest = 0;
  const resolveLabel = (id: string) => {
    const request = ++resolveRequest;
    if (!id) {
      setResolved(null);
      return;
    }
    props.directory.search(props.kind, id).then(
      (entries) => {
        if (request === resolveRequest) {
          setResolved(entries.find((entry) => entry.id === id && entry.label) ?? null);
        }
      },
      () => {
        if (request === resolveRequest) {
          setResolved(null);
        }
      },
    );
  };
  resolveLabel(props.value);
  const submit = (next: string) => {
    lookup.stop();
    setOpen(false);
    const accepted = props.onSubmitValue(next);
    if (!accepted && input) {
      input.value = props.value;
    }
    resolveLabel(accepted ? next : props.value);
    return accepted;
  };
  const pick = (entry: ConfigDirectoryEntry) => {
    if (submit(entry.id) && input) {
      input.value = entry.id;
      setResolved(entry.label ? entry : null);
    }
  };
  const showMenu = createMemo(() => open() && search().status !== "idle" && !props.disabled);
  return (
    <span class="cfg-directory-picker" style={{ display: "block", position: "relative" }}>
      <input
        ref={(element) => {
          input = element;
          element.value = props.value;
        }}
        type="text"
        class="settings-input"
        autocomplete="off"
        spellcheck={false}
        role="combobox"
        aria-expanded={showMenu() ? "true" : "false"}
        aria-controls={props.listId}
        aria-autocomplete="list"
        aria-label={props.ariaLabel}
        aria-describedby={props.describedBy}
        placeholder={props.placeholder ?? t("configForm.directoryPlaceholder")}
        disabled={props.disabled}
        onInput={(event) => {
          setOpen(true);
          lookup.query(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && showMenu()) {
            event.preventDefault();
            lookup.stop();
            setOpen(false);
          }
        }}
        onChange={(event) => {
          submit(event.currentTarget.value.trim());
        }}
        onBlur={() => {
          // Let a click on a suggestion land before the menu retires.
          setTimeout(() => setOpen(false), 150);
        }}
      />
      <Show when={showMenu()}>
        <div class="cfg-directory-picker__menu" id={props.listId}>
          <Show when={search().status === "loading"}>
            <span class="settings-row__desc" role="status">
              {t("configForm.directorySearching")}
            </span>
          </Show>
          <Show when={search().status === "error"}>
            <span class="settings-row__desc" role="status">
              {t("configForm.directoryLookupFailed")}
            </span>
          </Show>
          <Show when={search().status === "ready"}>
            <Show
              when={search().options.length > 0}
              fallback={
                <span class="settings-row__desc" role="status">
                  {t("configForm.directoryNoMatches")}
                </span>
              }
            >
              <ul role="listbox" aria-label={t("configForm.directorySuggestions")}>
                <For each={search().options}>
                  {(entry) => (
                    <li role="option" aria-selected="false">
                      <button
                        type="button"
                        class="cfg-directory-picker__option"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => pick(entry)}
                      >
                        {formatDirectoryEntry(entry)}
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        </div>
      </Show>
      <Show when={!showMenu() && resolved()?.label && props.value}>
        <span class="settings-row__desc cfg-directory-picker__resolved">{resolved()!.label}</span>
      </Show>
    </span>
  );
}

export function DirectoryPickerField(props: {
  params: ConfigNodeRenderParams;
  kind: ConfigDirectoryEntryKind;
  directory: ConfigDirectoryLookup;
}): JSX.Element {
  const field = createMemo(() => resolveConfigFieldPresentation(props.params));
  const storedValue = createMemo(() => {
    const value = props.params.value;
    return typeof value === "string" || typeof value === "number" ? String(value) : "";
  });
  return (
    <FieldRow
      {...field()}
      control={
        <DirectoryPickerControl
          value={storedValue()}
          ariaLabel={field().label}
          disabled={props.params.disabled}
          kind={props.kind}
          directory={props.directory}
          describedBy={field().helpId}
          listId={configFieldId(props.params.path, "directory-options")}
          onSubmitValue={(next) =>
            props.params.onPatch(
              props.params.path,
              next === "" && !props.params.isRequired ? undefined : next,
            ) !== false
          }
        />
      }
    />
  );
}
