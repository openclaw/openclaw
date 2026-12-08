import type { JSX } from "@solidjs/web";
import { For, Show, createMemo, createSignal } from "solid-js";
import { containsRedactedSentinel, copyWithPathPatch } from "../lib/config-form-utils.ts";
import { configSettingId, configSettingTitleId } from "../lib/config-setting-id.ts";
import { t } from "../lib/reactive/i18n.ts";
import { liveValue } from "../lib/reactive/live-value.ts";
import { createProgressiveList } from "../lib/reactive/progressive-list.ts";
import {
  ConfigCollectionDraft,
  createCollectionDraftSource,
  type ConfigCollectionDraftHandle,
  type ConfigFormCollectionDraftProps,
} from "./config-form-collection-draft.tsx";
import { defaultValue, NO_SAFE_DEFAULT } from "./config-form.constraints.ts";
import { configLabelInContext } from "./config-form.label-context.ts";
import {
  configChildRenderOptions,
  createCollectionFocus,
  getSensitiveRenderState,
  isAnySchema,
  jsonValue,
  CollectionRemoveButton,
  ConfigFieldHelp,
  configRowCopy,
  FieldRow,
  JsonTextareaControl,
  type CollectionRowFocus,
  type ConfigNodeRenderer,
  type ConfigNodeRenderParams,
} from "./config-form.node.shared.tsx";
import { resolveConfigMapSearch } from "./config-form.search.ts";
import { configFieldId } from "./config-form.shared.ts";

type MapParams = ConfigNodeRenderParams & {
  value: Record<string, unknown>;
  reservedKeys: Set<string>;
  validateKey: (key: string) => boolean;
};

/** A map that is all its object holds is that setting: the object's own copy heads the row. */
type MapHeading = { label: string; help?: string };

type MapProps = {
  params: MapParams;
  renderNode: ConfigNodeRenderer;
};

function resolveMapContent(params: MapParams) {
  const anySchema = isAnySchema(params.schema);
  const entryDefault = anySchema ? {} : defaultValue(params.schema);
  const draftId = configFieldId(params.path, "map-draft");
  const draftProps: ConfigFormCollectionDraftProps = {
    schema: params.schema,
    label: t("configForm.customEntries"),
    disabled: params.disabled,
    identity: JSON.stringify(params.path.filter((segment) => typeof segment === "string")),
    sourceIdentity: params.sourceIdentity ?? params.value,
    existingKeys: [...new Set([...Object.keys(params.value), ...params.reservedKeys])],
    validateKey: params.validateKey,
  };
  return { anySchema, entryDefault, draftId, draftProps, ...resolveConfigMapSearch(params) };
}

function ConfigMapRow(
  props: MapProps & {
    entry: [string, unknown];
    anySchema: boolean;
    focus: CollectionRowFocus;
  },
): JSX.Element {
  const key = createMemo(() => props.entry[0]);
  const entryValue = () => props.entry[1];
  const valuePath = createMemo(() => [...props.params.path, key()]);
  const errorId = createMemo(() => configFieldId(valuePath(), "key-error"));
  const [renameError, setRenameError] = createSignal("");
  const keyValue = liveValue<HTMLInputElement>(() => key());
  const sensitiveState = createMemo(
    () =>
      getSensitiveRenderState({
        path: valuePath(),
        value: entryValue(),
        hints: props.params.hints,
        revealSensitive: props.params.revealSensitive ?? false,
        isSensitivePathRevealed: props.params.isSensitivePathRevealed,
      }),
    { lazy: true },
  );
  const node = createMemo(
    () =>
      ({
        ...configChildRenderOptions(props.params),
        schema: props.params.schema,
        value: entryValue(),
        path: valuePath(),
        isRequired: true,
        sourceIdentity: entryValue(),
        controlIdentity: props.params.value,
        searchCriteria: props.params.searchCriteria,
        showLabel: false,
        contextLabel: props.params.contextLabel,
        onPatch: props.params.onPatch,
      }) satisfies ConfigNodeRenderParams,
    { lazy: true },
  );
  return (
    <>
      <div
        id={configSettingId(valuePath())}
        data-settings-info={configSettingId(valuePath()) ? undefined : ""}
        class="settings-row cfg-collection-row"
      >
        <div class="settings-row__text">
          <input
            type="text"
            class="settings-input"
            placeholder={t("configForm.key")}
            aria-label={`${t("configForm.key")}: ${key()}`}
            ref={keyValue}
            aria-describedby={renameError() ? errorId() : undefined}
            disabled={props.params.disabled}
            onInput={() => setRenameError("")}
            onChange={(event) => {
              setRenameError("");
              const target = event.currentTarget;
              const nextKey = target.value.trim();
              if (nextKey === key()) {
                target.value = key();
                return;
              }
              // A new key must never carry a server-redacted credential sentinel.
              const error =
                Object.hasOwn(props.params.value, nextKey) || props.params.reservedKeys.has(nextKey)
                  ? t("configForm.renameDuplicateKey")
                  : !nextKey || !props.params.validateKey(nextKey)
                    ? t("configForm.renameInvalidKey")
                    : containsRedactedSentinel(props.params.value[key()])
                      ? t("configForm.renameRedactedBlocked")
                      : "";
              if (error) {
                target.value = key();
                // The restored key is valid; describe the rejected action, not an invalid field.
                setRenameError(t("configForm.renameRejected", { reason: error }));
                return;
              }
              const staticNextValue = {
                ...props.params.value,
                [nextKey]: props.params.value[key()],
              };
              delete staticNextValue[key()];
              const commit = () =>
                props.params.onPatch(props.params.path, staticNextValue) !== false;
              const accepted =
                props.params.secretFields?.remapChildren?.(
                  props.params.path,
                  new Map(
                    Object.keys(props.params.value).map((current) => [
                      current,
                      current === key() ? nextKey : current,
                    ]),
                  ),
                  commit,
                ) ?? commit();
              if (!accepted) {
                target.value = key();
                setRenameError(
                  t("configForm.renameRejected", { reason: t("configForm.renameChangeRejected") }),
                );
              }
            }}
          />
          <span id={errorId()} class="cfg-field__error" role="alert" hidden={!renameError()}>
            {renameError()}
          </span>
        </div>
        <div class="settings-row__control">
          <CollectionRemoveButton
            focus={props.focus}
            label={t("configForm.removeEntryKey", { key: key() })}
            disabled={props.params.disabled}
            remove={() => {
              const nextValue = { ...props.params.value };
              delete nextValue[key()];
              const commit = () => props.params.onPatch(props.params.path, nextValue) !== false;
              return (
                props.params.secretFields?.remapChildren?.(
                  props.params.path,
                  new Map(Object.keys(nextValue).map((current) => [current, current])),
                  commit,
                ) ?? commit()
              );
            }}
          />
        </div>
      </div>
      <Show when={props.anySchema} fallback={props.renderNode(node)}>
        <FieldRow
          label={key()}
          showLabel={false}
          stacked={true}
          control={
            <JsonTextareaControl
              schema={props.params.schema}
              path={valuePath()}
              ariaLabel={`${key()}: ${t("configForm.jsonValue")}`}
              sourceValue={entryValue()}
              fallback={jsonValue(entryValue())}
              rows={2}
              sensitiveState={sensitiveState()}
              disabled={props.params.disabled}
              isRequired={true}
              onToggleSensitivePath={props.params.onToggleSensitivePath}
              hints={props.params.hints}
              secretFields={props.params.secretFields}
              onPatch={props.params.onPatch}
            />
          }
        />
      </Show>
    </>
  );
}

export function ConfigMapField(props: MapProps & { heading?: MapHeading }): JSX.Element {
  let draft!: ConfigCollectionDraftHandle;
  const content = createMemo(() => resolveMapContent(props.params));
  const visible = createProgressiveList(() => content().visibleEntries, {
    initial: 2,
    batch: 5,
    enabled: () => props.params.progressive === true,
  });
  const draftSource = createCollectionDraftSource(
    () => props.params.sourceIdentity ?? props.params.value,
  );
  const patchChild: MapParams["onPatch"] = (path, value) => {
    const root = props.params.path;
    const dispatch = () => props.params.onPatch(path, value);
    if (path.length > root.length && root.every((segment, index) => path[index] === segment)) {
      const next = copyWithPathPatch(
        props.params.value,
        path.slice(root.length),
        value,
        "copy-set",
      );
      if (next.ok) {
        return draftSource.editEntry(next.value, dispatch);
      }
    }
    return dispatch();
  };
  const focus = createCollectionFocus(() => content().visibleEntries.map(([key]) => key));
  return (
    <Show when={content().visible}>
      <div class="cfg-block cfg-map" aria-busy={visible.pending() ? "true" : undefined}>
        <div
          id={props.heading ? configSettingId(props.params.path) : undefined}
          // Without a heading the entries continue the setting their section names.
          data-settings-info={props.heading && configSettingId(props.params.path) ? undefined : ""}
          class="settings-row cfg-collection-row"
        >
          <Show
            when={props.heading}
            fallback={
              <Show when={props.params.showLabel !== false || props.params.reservedKeys.size > 0}>
                <div class="settings-row__text">
                  <span class="settings-row__title">{t("configForm.customEntries")}</span>
                </div>
              </Show>
            }
          >
            {(heading) => {
              const copy = createMemo(() =>
                configRowCopy({
                  label: heading().label,
                  help: heading().help,
                  context: props.params.helpContext,
                }),
              );
              return (
                <div class="settings-row__text">
                  <span class="settings-row__title" id={configSettingTitleId(props.params.path)}>
                    {configLabelInContext(heading().label, props.params.contextLabel)}
                    <Show when={copy().hasHelp}>
                      <ConfigFieldHelp
                        path={props.params.path}
                        label={heading().label}
                        help={heading().help}
                        context={props.params.helpContext}
                      />
                    </Show>
                  </span>
                  <Show when={copy().summary}>
                    <span class="settings-row__desc config-field__summary">{copy().summary}</span>
                  </Show>
                </div>
              );
            }}
          </Show>
          <div class="settings-row__control">
            <button
              ref={focus.addRef}
              type="button"
              class="btn btn--sm"
              aria-controls={content().draftId}
              disabled={props.params.disabled}
              onClick={() => {
                if (content().entryDefault === NO_SAFE_DEFAULT) {
                  draft.openDraft();
                  return;
                }
                const nextValue = { ...props.params.value };
                let index = 1;
                let key = `custom-${index}`;
                while (Object.hasOwn(nextValue, key) || props.params.reservedKeys.has(key)) {
                  index += 1;
                  key = `custom-${index}`;
                }
                nextValue[key] = content().entryDefault;
                if (props.params.onPatch(props.params.path, nextValue) === false) {
                  draft.openDraft();
                }
              }}
            >
              {t("configForm.add")}
            </button>
          </div>
        </div>
        <ConfigCollectionDraft
          {...content().draftProps}
          sourceIdentity={draftSource.draftSource()}
          id={content().draftId}
          ref={(handle) => (draft = handle)}
          onCommit={({ key, value }) =>
            Boolean(
              key &&
              props.params.onPatch(props.params.path, {
                ...props.params.value,
                [key]: value,
              }) !== false,
            )
          }
        />
        <Show when={content().visibleEntries.length > 0}>
          <div class="settings-subrows cfg-subrows">
            <For each={visible.items()} keyed={(entry) => entry[0]}>
              {(entry) => (
                <ConfigMapRow
                  params={{ ...props.params, onPatch: patchChild }}
                  renderNode={props.renderNode}
                  entry={entry()}
                  anySchema={content().anySchema}
                  focus={focus.row(() => entry()[0])}
                />
              )}
            </For>
          </div>
        </Show>
      </div>
    </Show>
  );
}
