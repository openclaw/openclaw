import { asNullableRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { For, Show, createMemo, createSignal, createUniqueId } from "solid-js";
import { GENERATED_BUNDLED_CHANNEL_IDS } from "../../../src/channels/bundled-channel-ids.generated.ts";
import { copyWithPathPatch } from "../lib/config-form-utils.ts";
import { configSettingId, configSettingTitleId } from "../lib/config-setting-id.ts";
import { getLocale, t } from "../lib/reactive/i18n.ts";
import {
  ConfigCollectionDraft,
  createCollectionDraftSource,
  type ConfigCollectionDraftHandle,
  type ConfigFormCollectionDraftCommit,
  type ConfigFormCollectionDraftProps,
} from "./config-form-collection-draft.tsx";
import { arrayItemSchema, objectPropertyKeys } from "./config-form.array-items.ts";
import {
  arrayConstraintCandidates,
  arrayInputConstraints,
  canApplyArrayCandidate,
  configValuesEqual,
  defaultValue,
  isSupportedConfigValueValid,
  MAX_AUTO_ARRAY_DEFAULT_ITEMS,
  NO_SAFE_DEFAULT,
} from "./config-form.constraints.ts";
import { configLabelInContext } from "./config-form.label-context.ts";
import { ConfigMapField } from "./config-form.node.collection-map.tsx";
import { collectLiftedHelp, resolveConfigObjectFields } from "./config-form.node.collection.ts";
import {
  configChildRenderOptions,
  createCollectionFocus,
  getSensitiveRenderState,
  CollectionRemoveButton,
  ConfigFieldHelp,
  configRowCopy,
  FieldRow,
  schemaDefaultValueText,
  type CollectionRowFocus,
  type ConfigNodeRenderer,
  type ConfigNodeRenderParams,
} from "./config-form.node.shared.tsx";
import {
  hasConfigSearchCriteria as hasSearchCriteria,
  matchesNodeSelf,
  resolveConfigFieldMeta as resolveFieldMeta,
} from "./config-form.search.ts";
import { configFieldId, schemaType, type JsonSchema } from "./config-form.shared.ts";
import { Icon } from "./solid/icon.tsx";

const UNSET_ARRAY_SOURCE_IDENTITY = Symbol("unset-array-source");

/** One rendered array owns row DOM identity, including unchanged cloned snapshots. */
class ConfigFormArrayIdentity {
  private readonly identities = new WeakMap<unknown[], readonly symbol[]>();
  private previous: unknown[] = [];

  read(value: unknown[]): readonly symbol[] {
    const existing = this.identities.get(value);
    if (existing?.length === value.length) {
      this.previous = value;
      return existing;
    }
    const previousKeys = this.identities.get(this.previous) ?? [];
    // Reserve unchanged positions so a new equal value cannot steal a survivor's key.
    const remaining = new Set(
      this.previous.flatMap((entry, index) =>
        configValuesEqual(entry, value[index]) ? [] : [index],
      ),
    );
    const keys = value.map((entry, index) => {
      const match = configValuesEqual(entry, this.previous[index])
        ? index
        : [...remaining].find((candidate) => configValuesEqual(entry, this.previous[candidate]));
      if (match === undefined) {
        return Symbol("array-row");
      }
      remaining.delete(match);
      return previousKeys[match]!;
    });
    this.identities.set(value, keys);
    this.previous = value;
    return keys;
  }

  patch(
    value: unknown[],
    keys: readonly symbol[],
    onPatch: (value: unknown[]) => boolean | void,
  ): boolean {
    // Publish tokens before a synchronous render; rejected candidates must not
    // replace the original array's ownership, even when its values are equal.
    const previous = this.previous;
    this.identities.set(value, keys);
    const accepted = onPatch(value) !== false;
    if (!accepted) {
      this.identities.delete(value);
      this.previous = previous;
    }
    return accepted;
  }
}

type CollectionProps = {
  params: ConfigNodeRenderParams;
  renderNode: ConfigNodeRenderer;
};

export function ConfigObject(props: CollectionProps): JSX.Element {
  const object = createMemo(() => resolveConfigObjectFields(props.params), { lazy: true });
  // Search and an explicit reveal open groups; ordinary nested groups start closed.
  const initiallyOpen = createMemo(
    () =>
      hasSearchCriteria(props.params.searchCriteria) ||
      (props.params.path.length <= 2 && props.params.collapseObjects === false),
  );
  // Keep editors after first opening so closing a disclosure preserves drafts and focus targets.
  const [hasOpened, setHasOpened] = createSignal(false);
  const meta = createMemo(
    () => {
      getLocale();
      return resolveFieldMeta(props.params.path, props.params.schema, props.params.hints);
    },
    { lazy: true },
  );
  const helpContext = createMemo(() => [
    ...(props.params.helpContext ?? []),
    ...collectLiftedHelp(props.params.schema, props.params.path, props.params.hints),
  ]);
  const copy = createMemo(() =>
    configRowCopy({ label: meta().label, help: meta().help, context: helpContext() }),
  );
  const fields = () => (
    <>
      <For each={object().fields} keyed={(field) => String(field.path.at(-1))}>
        {(field) => <>{props.renderNode(field)}</>}
      </For>
      <Show when={object().additional}>
        {(additional) => <ConfigMapField params={additional()} renderNode={props.renderNode} />}
      </Show>
    </>
  );

  const labeled = () => props.params.path.length !== 1 && props.params.showLabel !== false;
  const onlyMap = () =>
    labeled() && objectPropertyKeys(props.params.schema).length === 0 ? object().additional : null;
  // Top-level objects, label-less contexts and in-place objects emit sibling settings rows.
  return (
    <Show when={labeled() && !props.params.inlineObject} fallback={fields()}>
      <Show
        when={!onlyMap()}
        fallback={
          <ConfigMapField
            params={onlyMap()!}
            renderNode={props.renderNode}
            heading={{ label: meta().label, help: meta().help }}
          />
        }
      >
        <details
          class={["cfg-object cfg-block", { "cfg-object--quiet": props.params.collapseObjects }]}
          open={initiallyOpen()}
          onToggle={(event) => {
            if (event.currentTarget.open) {
              setHasOpened(true);
            }
          }}
        >
          <summary
            id={configSettingId(props.params.path)}
            data-settings-info={configSettingId(props.params.path) ? undefined : ""}
            class="settings-row settings-row--nav cfg-object__summary"
          >
            <div class="settings-row__text">
              <span class="settings-row__title" id={configSettingTitleId(props.params.path)}>
                {configLabelInContext(meta().label, props.params.contextLabel)}
                <Show when={copy().hasHelp}>
                  <ConfigFieldHelp
                    path={props.params.path}
                    label={meta().label}
                    help={meta().help}
                    context={helpContext()}
                  />
                </Show>
              </span>
              <Show when={copy().summary}>
                <span class="settings-row__desc config-field__summary">{copy().summary}</span>
              </Show>
            </div>
            <div class="settings-row__control">
              {props.params.summarizeObject?.(props.params.path, props.params.value)}
              <span class="settings-row__chevron cfg-object__chevron">
                <Icon name="chevronRight" />
              </span>
            </div>
          </summary>
          <Show when={initiallyOpen() || hasOpened()}>
            <div class="settings-subrows cfg-subrows">{fields()}</div>
          </Show>
        </details>
      </Show>
    </Show>
  );
}

function resolveArrayContent(
  params: ConfigNodeRenderParams,
  rows: ConfigFormArrayIdentity,
  editEntry: (expected: unknown[], dispatch: () => boolean) => boolean,
) {
  const { schema, value, path, hints, disabled, onPatch, searchCriteria } = params;
  const showLabel = params.showLabel ?? true;
  const showHeaderMeta = params.showHeaderMeta ?? showLabel;
  const { label, help } = resolveFieldMeta(path, schema, hints);
  const selfMatched =
    searchCriteria && hasSearchCriteria(searchCriteria)
      ? matchesNodeSelf({ schema, path, hints, criteria: searchCriteria })
      : false;
  const childSearchCriteria = selfMatched ? undefined : searchCriteria;

  const tupleItems = Array.isArray(schema.items) ? schema.items : undefined;
  const itemsSchema = Array.isArray(schema.items) ? (schema.items[0] ?? {}) : schema.items;
  if (!itemsSchema) {
    return undefined;
  }

  const inherited = value === undefined && Array.isArray(schema.default);
  const arraySource = Array.isArray(value)
    ? value
    : Array.isArray(schema.default)
      ? schema.default
      : undefined;
  const arrayValue = arraySource ?? [];
  const arraySourceIdentity = arraySource ?? UNSET_ARRAY_SOURCE_IDENTITY;
  const defaultText = getSensitiveRenderState({ ...params, value: arrayValue }).isRedacted
    ? undefined
    : schemaDefaultValueText(schema);
  const rowIdentities = rows.read(arrayValue);
  const patch = (nextValue: unknown[], identities: readonly symbol[]) =>
    rows.patch(nextValue, identities, (next) => onPatch(path, next));
  const {
    minItems: minimumItems,
    maxItems: maximumItems,
    uniqueItems,
  } = arrayInputConstraints(schema);
  const itemSchemaAt = (index: number): JsonSchema =>
    arrayItemSchema(schema, index) ?? (tupleItems ? {} : itemsSchema);
  const requiredAppendCount = Math.max(1, minimumItems - arrayValue.length);
  const autoAppendCount =
    requiredAppendCount > MAX_AUTO_ARRAY_DEFAULT_ITEMS ? 1 : requiredAppendCount;
  const generatedItems: unknown[] = [];
  for (let offset = 0; offset < autoAppendCount; offset += 1) {
    const generatedDefault = defaultValue(itemSchemaAt(arrayValue.length + offset));
    if (generatedDefault === NO_SAFE_DEFAULT) {
      generatedItems.length = 0;
      break;
    }
    generatedItems.push(generatedDefault);
  }
  const generatedCandidate =
    generatedItems.length === autoAppendCount ? [...arrayValue, ...generatedItems] : undefined;
  const autoCandidate =
    generatedCandidate !== undefined &&
    !uniqueItems &&
    (maximumItems === undefined || generatedCandidate.length <= maximumItems) &&
    (generatedCandidate.length < minimumItems ||
      isSupportedConfigValueValid(schema, generatedCandidate))
      ? generatedCandidate
      : undefined;

  const currentValueValid = isSupportedConfigValueValid(schema, arrayValue);
  const constrainedCandidate = arrayConstraintCandidates(schema).find(
    (candidate) =>
      isSupportedConfigValueValid(schema, candidate) &&
      (value === undefined ||
        !currentValueValid ||
        (candidate.length > arrayValue.length &&
          arrayValue.every((entry, index) => configValuesEqual(entry, candidate[index])))),
  );
  const atomicCandidate =
    constrainedCandidate ??
    (value === undefined &&
    params.isRequired &&
    maximumItems === 0 &&
    isSupportedConfigValueValid(schema, [])
      ? []
      : undefined);
  const canAppend = maximumItems === undefined || arrayValue.length < maximumItems;
  const requiresDraft = atomicCandidate === undefined && autoCandidate === undefined;
  const nextItemSchema = itemSchemaAt(arrayValue.length);
  const draftId = configFieldId(path, "array-draft");
  const draftProps: ConfigFormCollectionDraftProps = {
    schema: nextItemSchema,
    label,
    disabled: disabled || !canAppend,
    identity: JSON.stringify(path.filter((segment) => typeof segment === "string")),
    sourceIdentity: arraySourceIdentity,
    existingValues: uniqueItems ? arrayValue : undefined,
    validateValue: (candidate) => {
      const nextValue = [...arrayValue, candidate];
      return (
        (maximumItems === undefined || nextValue.length <= maximumItems) &&
        (nextValue.length < minimumItems || isSupportedConfigValueValid(schema, nextValue))
      );
    },
  };
  const patchArrayItem = (childPath: Array<string | number>, childValue: unknown) => {
    if (
      childPath.length <= path.length ||
      !path.every((segment, index) => segment === childPath[index])
    ) {
      return false;
    }
    const relativePath = childPath.slice(path.length);
    const itemIndex = relativePath[0];
    if (typeof itemIndex !== "number" || itemIndex < 0 || itemIndex >= arrayValue.length) {
      return false;
    }
    const nextValue = [...arrayValue];
    const itemPath = relativePath.slice(1);
    if (itemPath.length === 0) {
      if (childValue === undefined) {
        return false;
      }
      nextValue[itemIndex] = childValue;
    } else {
      const nextItem = copyWithPathPatch(arrayValue[itemIndex], itemPath, childValue);
      if (!nextItem.ok) {
        return false;
      }
      nextValue[itemIndex] = nextItem.value;
    }
    if (canApplyArrayCandidate(schema, arrayValue, nextValue, true)) {
      return editEntry(nextValue, () => patch(nextValue, rowIdentities));
    }
    return false;
  };

  return {
    arrayValue,
    inherited,
    label,
    help,
    showLabel,
    showHeaderMeta,
    childSearchCriteria,
    defaultText,
    copy: configRowCopy({ label, help, context: params.helpContext, defaultValue: defaultText }),
    rowIdentities,
    patch,
    minimumItems,
    itemSchemaAt,
    atomicCandidate,
    canAppend,
    draftId,
    draftProps,
    patchArrayItem,
    commitDraft(draft: ConfigFormCollectionDraftCommit) {
      const nextValue = [...arrayValue, draft.value];
      // ConfigCollectionDraft validated the item and complete append candidate synchronously.
      return patch(nextValue, [...rowIdentities, Symbol("array-row")]);
    },
    add(openDraft: () => void) {
      if (atomicCandidate) {
        if (onPatch(path, atomicCandidate) === false) {
          openDraft();
        }
      } else if (requiresDraft) {
        openDraft();
      } else if (autoCandidate) {
        const appended = Array.from({ length: autoCandidate.length - arrayValue.length }, () =>
          Symbol("array-row"),
        );
        if (!patch(autoCandidate, [...rowIdentities, ...appended])) {
          openDraft();
        }
      }
    },
  };
}

type ArrayContent = NonNullable<ReturnType<typeof resolveArrayContent>>;

function bindingRowLabel(value: unknown): string {
  const binding = asNullableRecord(value);
  const channelId = readStringField(asNullableRecord(binding?.match), "channel")
    ?.trim()
    .toLowerCase();
  const type = readStringField(binding, "type");
  const kind = t(type === "acp" ? "configForm.bindingAcp" : "configForm.bindingRoute");
  const channel = GENERATED_BUNDLED_CHANNEL_IDS.find(
    (entry) =>
      entry.channelId === channelId ||
      (channelId !== undefined && entry.aliases?.includes(channelId)),
  )?.label;
  return channel ? t("configForm.bindingChannel", { channel, kind }) : kind;
}

function ConfigArrayRow(
  props: CollectionProps & {
    content: ArrayContent;
    item: unknown;
    index: number;
    focus: CollectionRowFocus;
  },
): JSX.Element {
  const nextValue = createMemo(() => props.content.arrayValue.toSpliced(props.index, 1));
  const canRemove = createMemo(() =>
    canApplyArrayCandidate(props.params.schema, props.content.arrayValue, nextValue(), false),
  );
  const bindingLabel = createMemo(() => {
    if (props.params.path.length !== 1 || props.params.path[0] !== "bindings") {
      return undefined;
    }
    getLocale();
    const label = bindingRowLabel(props.item);
    const duplicate = props.content.arrayValue.some(
      (item, index) => index !== props.index && bindingRowLabel(item) === label,
    );
    return duplicate
      ? t("configForm.bindingDuplicate", { label, row: String(props.index + 1) })
      : label;
  });
  const bindingLabelId = createUniqueId();
  const node = createMemo(() => {
    const schema = props.content.itemSchemaAt(props.index);
    return {
      ...configChildRenderOptions(props.params),
      schema: props.content.inherited ? { ...schema, default: props.item } : schema,
      value: props.content.inherited ? undefined : props.item,
      path: [...props.params.path, props.index],
      isRequired: true,
      sourceIdentity: props.content.inherited ? undefined : props.item,
      controlIdentity: props.content.arrayValue,
      searchCriteria: props.content.childSearchCriteria,
      showLabel: false,
      contextLabel: props.content.label,
      ariaLabelledBy: bindingLabel() === undefined ? undefined : bindingLabelId,
      // Edits materialize the complete effective array through its parent owner.
      onPatch: props.content.patchArrayItem,
    } satisfies ConfigNodeRenderParams;
  });
  const isObjectItem = () => schemaType(node().schema) === "object";
  const remove = () =>
    canRemove() &&
    props.content.patch(nextValue(), props.content.rowIdentities.toSpliced(props.index, 1));
  const removeLabel = () => {
    const label = bindingLabel();
    return label === undefined
      ? t("configForm.removeItem")
      : t("configForm.removeEntryKey", { key: label });
  };
  const removeControl = () => (
    <CollectionRemoveButton
      focus={props.focus}
      label={removeLabel()}
      disabled={
        props.params.disabled ||
        props.content.arrayValue.length <= props.content.minimumItems ||
        !canRemove()
      }
      remove={remove}
    />
  );
  const controls = () => (
    <>
      <div class="cfg-array__value">{props.renderNode(node)}</div>
      {removeControl()}
    </>
  );
  return (
    <Show
      when={props.params.compact || !isObjectItem()}
      fallback={
        <>
          <div class="settings-row cfg-collection-row" data-settings-info>
            <div class="settings-row__text">
              <span class="settings-row__title">#{props.index + 1}</span>
            </div>
            <div class="settings-row__control">{removeControl()}</div>
          </div>
          {props.renderNode(node)}
        </>
      }
    >
      <div
        class={[
          "cfg-array__item",
          {
            "cfg-array__item--row": !props.params.compact,
            "cfg-binding-row": bindingLabel() !== undefined,
          },
        ]}
      >
        <Show when={bindingLabel() !== undefined} fallback={controls()}>
          <div class="cfg-array__value cfg-collection-draft__controls">
            <span class="settings-row__title cfg-binding-row__identity" id={bindingLabelId}>
              {bindingLabel()}
            </span>
            <div class="settings-row cfg-array__item--row cfg-collection-row">{controls()}</div>
          </div>
        </Show>
      </div>
    </Show>
  );
}

export function ConfigArray(props: CollectionProps): JSX.Element {
  let draft!: ConfigCollectionDraftHandle;
  const openDraft = () => draft.openDraft();
  // Only string segments identify a nested array; a moved parent row retains its editors.
  const rows = createMemo(() =>
    JSON.stringify(props.params.path.filter((segment) => typeof segment === "string")),
  );
  const identity = createMemo(() => {
    rows();
    return new ConfigFormArrayIdentity();
  });
  const content = createMemo(() => {
    getLocale();
    return resolveArrayContent(props.params, identity(), (expected, dispatch) =>
      draftSource.editEntry(expected, dispatch),
    );
  });
  const draftSource = createCollectionDraftSource(() => content()?.draftProps.sourceIdentity);
  const entries = createMemo(
    () =>
      content()?.arrayValue.map((item, index) => ({
        item,
        identity: content()!.rowIdentities[index],
      })) ?? [],
  );
  const focus = createCollectionFocus(() => entries().map((entry) => entry.identity));
  return (
    <Show
      when={content()}
      fallback={
        <FieldRow
          label={resolveFieldMeta(props.params.path, props.params.schema, props.params.hints).label}
          path={props.params.path}
          showLabel={true}
          control={undefined}
          unsupported={t("configForm.unsupportedArray")}
          onOpenRaw={props.params.onOpenRaw}
        />
      }
    >
      {(current) => (
        <div class="cfg-block cfg-array">
          <div
            id={current().showLabel ? configSettingId(props.params.path) : undefined}
            data-settings-info={
              current().showLabel && configSettingId(props.params.path) ? undefined : ""
            }
            class="settings-row cfg-collection-row"
          >
            <div class="settings-row__text">
              <Show when={current().showLabel}>
                <span class="settings-row__title" id={configSettingTitleId(props.params.path)}>
                  {configLabelInContext(current().label, props.params.contextLabel)}
                  <Show when={current().showHeaderMeta && current().copy.hasHelp}>
                    <ConfigFieldHelp
                      path={props.params.path}
                      label={current().label}
                      help={current().help}
                      context={props.params.helpContext}
                      defaultValue={current().defaultText}
                    />
                  </Show>
                </span>
              </Show>
              <Show
                when={
                  current().showHeaderMeta &&
                  (current().copy.summary || (!current().showLabel && current().copy.hasHelp))
                }
              >
                <span
                  class={
                    current().showLabel
                      ? "settings-row__desc config-field__summary"
                      : "settings-row__desc"
                  }
                >
                  {current().copy.summary}
                  <Show when={!current().showLabel && current().copy.hasHelp}>
                    <ConfigFieldHelp
                      path={props.params.path}
                      label={current().label}
                      help={current().help}
                      defaultValue={current().defaultText}
                    />
                  </Show>
                </span>
              </Show>
            </div>
            <div class="settings-row__control">
              <button
                ref={focus.addRef}
                type="button"
                class={props.params.compact ? "btn btn--sm btn--icon" : "btn btn--sm"}
                aria-label={t("configForm.add")}
                aria-controls={current().draftId}
                disabled={
                  props.params.disabled ||
                  (!current().canAppend && current().atomicCandidate === undefined)
                }
                onClick={() => current().add(openDraft)}
              >
                <Show when={props.params.compact} fallback={t("configForm.add")}>
                  <Icon name="plus" />
                </Show>
              </button>
            </div>
          </div>
          <ConfigCollectionDraft
            {...current().draftProps}
            sourceIdentity={draftSource.draftSource()}
            id={current().draftId}
            ref={(handle) => (draft = handle)}
            onCommit={(value) => current().commitDraft(value)}
          />
          <Show when={entries().length > 0}>
            <div class="settings-subrows">
              <For each={entries()} keyed={(entry) => entry.identity}>
                {(entry, index) => (
                  <ConfigArrayRow
                    params={props.params}
                    renderNode={props.renderNode}
                    content={current()}
                    item={entry().item}
                    index={index()}
                    focus={focus.row(() => entry().identity)}
                  />
                )}
              </For>
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
}
