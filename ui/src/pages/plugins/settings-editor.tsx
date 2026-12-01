import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { resolveStructuredDraftInitialValue } from "../../components/config-form-structured-draft.ts";
import { ConfigStructuredDraft } from "../../components/config-form-structured-draft.tsx";
import {
  flattenConfigLeafFields,
  type ConfigLeafField,
} from "../../components/config-form.leaf-fields.ts";
import { ConfigMapField } from "../../components/config-form.node.collection-map.tsx";
import { resolveConfigObjectFields } from "../../components/config-form.node.collection.ts";
import type { ConfigNodeRenderParams } from "../../components/config-form.node.shared.ts";
import { ConfigNode, renderNode } from "../../components/config-form.node.tsx";
import { matchesNodeSearch, resolveConfigMapSearch } from "../../components/config-form.search.ts";
import {
  configFieldId,
  hintForPath,
  pathKey,
  schemaType,
} from "../../components/config-form.shared.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import {
  SettingsEmpty,
  SettingsLoadingSkeleton,
  SettingsRow,
} from "../../components/solid/settings-ui.tsx";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { resolveScrollBehavior } from "../../lib/scroll-behavior.ts";
import type { JSX as SolidJSX } from "../../types/solid-elements.d.ts";
import "./custom-elements.ts";
import { PluginCredentialEditor, type PluginCredentialEditorProps } from "./credential-editor.tsx";
import "./settings-editor.css";
import { renderPluginDetailBreadcrumb } from "./detail-shell.tsx";
import { pluginEntryValue, type PluginSettingsEditorModel } from "./settings-model.ts";
import { PluginSettingsReadStatus } from "./settings-read-status.tsx";

registerPluginManagementEnglish();
export type PluginSettingsField = ConfigLeafField & {
  /** Inspected host grants supply effective state without becoming configured defaults. */
  effectiveValue?: unknown;
};

export function pluginSettingsNodeOptions(model: PluginSettingsEditorModel) {
  return {
    hints: model.configHints,
    unsupported: new Set(model.configUnsupportedPaths),
    disabled: !model.connected || !model.canEditConfig || model.configBusy,
    compact: true,
    commitOnBlur: true,
    maskSensitive: true,
    rawAvailable: false,
    secretFields: model.configSecretFields,
    onPatch: model.onConfigPatch,
    onRemove: model.onConfigRemove,
  };
}

export type PluginSettingsEditorProps = {
  model?: PluginSettingsEditorModel;
  onConnectProvider?: () => void;
  permissions?: { fields: PluginSettingsField[]; loading?: boolean; known?: boolean };
  onAskSetting?: (field: PluginSettingsField) => void;
  resolveCredential?: (field: PluginSettingsField) => PluginCredentialEditorProps | undefined;
};

type FieldProps = Pick<PluginSettingsEditorProps, "onAskSetting" | "resolveCredential"> & {
  field: PluginSettingsField;
};
function PluginSettingsRow(props: FieldProps) {
  const effective = () =>
    props.field.value === undefined
      ? (props.field.effectiveValue ?? props.field.schema.default)
      : props.field.value;
  const isBoolean = () =>
    !hintForPath(props.field.path, props.field.hints)?.placeholder &&
    schemaType(props.field.schema) === "boolean" &&
    !props.field.schema.enum &&
    !props.field.schema.anyOf &&
    !props.field.schema.oneOf;
  const descriptionId = () => configFieldId(props.field.path, "plugin-help");
  const controlParams = createMemo(() => ({
    ...props.field,
    value: props.field.value === undefined ? props.field.effectiveValue : props.field.value,
    descriptionId: props.field.help ? descriptionId() : undefined,
  }));
  const canReset = () =>
    !props.field.disabled &&
    props.field.value !== undefined &&
    (!props.field.isRequired || props.field.schema.default !== undefined);
  const resetField = () => {
    if (!canReset()) {
      return;
    }
    props.field.onPatch(
      props.field.path,
      props.field.isRequired ? structuredClone(props.field.schema.default) : undefined,
    );
  };
  const credential = createMemo(() => props.resolveCredential?.(controlParams()));
  return (
    <div
      class="plugin-editor__row"
      data-setting={props.field.path.slice(props.field.path[3] === "config" ? 4 : 3).join(".")}
      onClick={(event: MouseEvent) => {
        if (!isBoolean() || props.field.disabled || getSelection()?.toString()) {
          return;
        }
        const target = event.target;
        if (
          !(target instanceof Element) ||
          target.closest(
            "button,a,input,select,textarea,label,summary,[contenteditable],.plugin-editor__menu,.config-field-help,.settings-row__desc-action,.config-field__override,openclaw-tooltip,[role='dialog']",
          )
        ) {
          return;
        }
        props.field.onPatch(props.field.path, !effective());
      }}
    >
      <div class="plugin-editor__menu">
        <Menu
          id={configFieldId(props.field.path, "actions")}
          placement="bottom-start"
          label={t("pluginsPage.editor.actions", { name: props.field.label })}
          triggerClass="oc-icon-button oc-icon-button--28"
          trigger={<Icon name="moreHorizontal" />}
          items={[
            {
              id: "reset",
              label: t("pluginsPage.editor.reset"),
              disabled: !canReset(),
            },
            ...(props.onAskSetting ? [{ id: "ask", label: t("pluginsPage.editor.ask") }] : []),
          ]}
          onSelect={(item) => {
            if (item.id === "reset") {
              resetField();
            } else if (item.id === "ask") {
              props.onAskSetting?.({ ...props.field, value: effective() });
            }
          }}
        />
      </div>
      <div class="plugin-editor__copy">
        <span class="plugin-editor__title">{props.field.label}</span>
        {props.field.help ? <p id={descriptionId()}>{props.field.help}</p> : null}
        <Show when={canReset() && !credential()}>
          <div class="settings-row__desc config-field__override">
            <button
              type="button"
              class="settings-row__desc-action"
              aria-label={t("configForm.resetField", { field: props.field.label })}
              onClick={(event) => {
                event.stopPropagation();
                resetField();
              }}
            >
              {t("pluginsPage.editor.reset")}
            </button>
          </div>
        </Show>
      </div>
      <div class="plugin-editor__control">
        {credential() ? (
          <PluginCredentialEditor
            field={credential()!.field}
            descriptor={credential()!.descriptor}
            context={credential()!.context}
          />
        ) : (
          <ConfigNode
            params={{
              ...controlParams(),
              showLabel: false,
              hints: {
                ...props.field.hints,
                [pathKey(props.field.path)]: {
                  ...hintForPath(props.field.path, props.field.hints),
                  label: props.field.label,
                },
              },
            }}
          />
        )}
      </div>
    </div>
  );
}

function PluginSettingsFields(
  props: Pick<PluginSettingsEditorProps, "onAskSetting" | "resolveCredential"> & {
    fields: PluginSettingsField[];
    loading?: boolean;
  },
) {
  return (
    <Show
      when={!props.loading || props.fields.length}
      fallback={<SettingsLoadingSkeleton rows={3} carapace />}
    >
      <For each={props.fields} keyed={(field) => JSON.stringify(field.path)}>
        {(field) => (
          <PluginSettingsRow
            field={field()}
            onAskSetting={props.onAskSetting}
            resolveCredential={props.resolveCredential}
          />
        )}
      </For>
    </Show>
  );
}

function EditorSection(props: {
  title: string;
  id?: string;
  children: SolidJSX.Element;
  ref?: (element: HTMLElement) => void;
}) {
  let section!: HTMLElement;
  onSettled(() => {
    props.ref?.(section);
  });
  return (
    <section
      class="plugin-editor__section"
      ref={(element) => (section = element)}
      id={props.id}
      tabindex={props.id === undefined ? undefined : -1}
    >
      {props.title ? <h2>{props.title}</h2> : null}
      <div class="plugin-editor__group">{props.children}</div>
    </section>
  );
}

type GroupsProps = Pick<PluginSettingsEditorProps, "onAskSetting" | "resolveCredential"> & {
  params: ConfigNodeRenderParams;
  permissions: PluginSettingsEditorProps["permissions"];
  permissionsKnown: boolean;
  query: string;
};
function PluginSettingsGroups(props: GroupsProps) {
  const sectionElements = new Map<string, HTMLElement>();
  const object = createMemo(() =>
    schemaType(props.params.schema) !== "object" ||
    props.params.schema.anyOf ||
    props.params.schema.oneOf ||
    props.params.schema.enum ||
    props.params.unsupported.has(pathKey(props.params.path))
      ? { fields: [props.params], additional: undefined }
      : resolveConfigObjectFields(props.params),
  );
  const groups = createMemo(() =>
    (hintForPath(props.params.path, props.params.hints)?.groups ?? []).toSorted(
      (a, b) => (a.order ?? 0) - (b.order ?? 0),
    ),
  );
  const query = () => props.query.trim().toLocaleLowerCase().normalize("NFC");
  const fields = createMemo(() =>
    object()
      .fields.flatMap((field) => flattenConfigLeafFields(field, String(field.path.at(-1))))
      .filter(
        (field) =>
          !query() ||
          matchesNodeSearch({ ...field, criteria: { text: query(), tags: [] } }) ||
          [
            field.path.slice(4).join("."),
            field.label,
            field.help,
            groups().find((group) => group.properties.includes(field.property))?.title,
          ]
            .join(" ")
            .toLocaleLowerCase()
            .normalize("NFC")
            .includes(query()),
      ),
  );
  const sections = createMemo(() => [
    ...groups().map((group) => ({
      id: group.id,
      title: group.title,
      fields: group.properties.flatMap((key) => fields().filter((field) => field.property === key)),
    })),
    {
      id: "__ungrouped",
      title: groups().length ? t("pluginsPage.editor.other") : "",
      fields: fields().filter(
        (field) => !groups().some((group) => group.properties.includes(field.property)),
      ),
    },
  ]);
  const additional = createMemo(() => {
    const params = object().additional;
    if (!params) {
      return undefined;
    }
    const node = { ...params, searchCriteria: query() ? { text: query(), tags: [] } : undefined };
    return resolveConfigMapSearch(node).visible ? node : undefined;
  });
  const sectionId = (id: string) => configFieldId([...props.params.path, id], "section");
  const links = createMemo(() => {
    const result = sections().filter((section) => section.fields.length && section.title);
    if (props.permissions) {
      result.push({ id: "__permissions", title: t("pluginsPage.editor.permissions"), fields: [] });
    }
    return result;
  });
  return (
    <div class="plugin-editor__layout">
      {groups().length ? (
        <nav class="plugin-editor__nav" aria-label={t("pluginsPage.editor.navigation")}>
          <For each={links()} keyed={(section) => section.id}>
            {(section) => (
              <a
                href={`#${sectionId(section().id)}`}
                onClick={(event: MouseEvent) => {
                  event.preventDefault();
                  const target = sectionElements.get(section().id);
                  target?.scrollIntoView({ block: "start", behavior: resolveScrollBehavior() });
                  target?.focus({ preventScroll: true });
                }}
              >
                {section().title}
              </a>
            )}
          </For>
        </nav>
      ) : null}
      <div class="plugin-editor__sections">
        <For each={sections()} keyed={(section) => section.id}>
          {(section) => (
            <Show when={section().fields.length}>
              <EditorSection
                title={section().title}
                id={sectionId(section().id)}
                ref={(element) => sectionElements.set(section().id, element)}
              >
                <PluginSettingsFields
                  fields={section().fields}
                  onAskSetting={props.onAskSetting}
                  resolveCredential={props.resolveCredential}
                />
              </EditorSection>
            </Show>
          )}
        </For>
        {additional() ? (
          <EditorSection title="">
            <ConfigMapField params={additional()!} renderNode={renderNode} />
          </EditorSection>
        ) : null}
        {props.permissions ? (
          <EditorSection
            title={t("pluginsPage.editor.permissions")}
            id={sectionId("__permissions")}
            ref={(element) => sectionElements.set("__permissions", element)}
          >
            <PluginSettingsFields
              {...props.permissions!}
              onAskSetting={props.onAskSetting}
              resolveCredential={props.resolveCredential}
            />
          </EditorSection>
        ) : null}
        {!fields().length && !additional() && !props.permissions && props.permissionsKnown ? (
          <SettingsEmpty
            message={t(query() ? "pluginsPage.editor.noMatches" : "pluginsPage.editor.empty")}
          />
        ) : null}
      </div>
    </div>
  );
}

export function PluginSettingsEditor(props: PluginSettingsEditorProps) {
  const pluginId = createMemo(() => props.model?.pluginId);
  const [query, setQuery] = createSignal(() => {
    pluginId();
    return "";
  });
  const params = createMemo<ConfigNodeRenderParams | null>(() =>
    props.model?.configSchema
      ? {
          schema: props.model.configSchema,
          value: pluginEntryValue(props.model.configValue, props.model.pluginId).config,
          path: ["plugins", "entries", props.model.pluginId, "config"],
          ...pluginSettingsNodeOptions(props.model),
        }
      : null,
  );
  const permissionFields = createMemo(
    () =>
      props.permissions?.fields.filter((field) => {
        const search = query().trim().toLocaleLowerCase().normalize("NFC");
        return (
          !search ||
          `${t("pluginsPage.editor.permissions")} ${field.label} ${field.help ?? ""}`
            .toLocaleLowerCase()
            .normalize("NFC")
            .includes(search) ||
          matchesNodeSearch({ ...field, criteria: { text: search, tags: [] } })
        );
      }) ?? [],
  );
  const permissions = createMemo(() => {
    if (!props.permissions) {
      return undefined;
    }
    const loading = Boolean(
      props.permissions.loading && !props.permissions.fields.length && !query().trim(),
    );
    const fields = permissionFields();
    return loading || fields.length ? { fields, loading } : undefined;
  });
  return (
    <openclaw-plugin-settings-editor>
      {props.model ? (
        <section class="plugin-editor">
          <header class="plugin-editor__header">
            {renderPluginDetailBreadcrumb({
              name: t("pluginsPage.detailSettings"),
              backHref: props.model.backHref,
              backLabel:
                props.model.result?.plugins.find((plugin) => plugin.id === props.model!.pluginId)
                  ?.name ?? props.model.pluginId,
              onBack: props.model.onBack,
            })}
          </header>
          <Show when={props.onConnectProvider}>
            {(onConnect) => (
              <EditorSection title={t("pluginsPage.auth.accounts")}>
                <SettingsRow
                  info
                  title={t("routeTitles.modelProviders")}
                  control={
                    <button
                      type="button"
                      class="btn oc-action oc-action-secondary"
                      onClick={() => onConnect()()}
                    >
                      {t("pluginsPage.auth.connect")}
                    </button>
                  }
                  carapace
                />
              </EditorSection>
            )}
          </Show>
          <label class="plugin-editor__search">
            <Icon name="search" />
            <input
              type="search"
              class="settings-input"
              aria-label={t("pluginsPage.editor.search")}
              placeholder={t("pluginsPage.editor.search")}
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
          <PluginSettingsReadStatus
            model={props.model}
            loading={
              props.model.configSchemaLoading ||
              (!props.model.configValue && props.model.configBusy)
            }
            rows={2}
            renderError={(error, retry) => (
              <InlineAlert tone="danger" role="alert">
                {error}
                <button class="btn btn--sm" onClick={() => retry()}>
                  {t("common.retry")}
                </button>
              </InlineAlert>
            )}
          />
          {!props.model.configSchemaLoading && props.model.configValue && params() ? (
            <PluginSettingsDraft
              params={params()!}
              permissions={permissions()}
              permissionsKnown={props.permissions?.known !== false}
              query={query()}
              onAskSetting={props.onAskSetting}
              resolveCredential={props.resolveCredential}
            />
          ) : null}
          {permissions() && !params() ? (
            <EditorSection title={t("pluginsPage.editor.permissions")}>
              <PluginSettingsFields
                {...permissions()!}
                onAskSetting={props.onAskSetting}
                resolveCredential={props.resolveCredential}
              />
            </EditorSection>
          ) : null}
        </section>
      ) : null}
    </openclaw-plugin-settings-editor>
  );
}

function PluginSettingsDraft(props: GroupsProps) {
  const draft = createMemo(() => {
    const initialValue = resolveStructuredDraftInitialValue(props.params);
    if (initialValue === undefined) {
      return undefined;
    }
    const groups = { ...props };
    return {
      identity: JSON.stringify(props.params.path),
      sourceIdentity: props.params.value,
      initialValue,
      params: props.params,
      renderNode: (params: () => ConfigNodeRenderParams) => (
        <openclaw-plugin-settings-groups>
          <PluginSettingsGroups {...groups} params={params()} />
        </openclaw-plugin-settings-groups>
      ),
    };
  });
  return (
    <Show when={draft()} fallback={<PluginSettingsGroups {...props} />}>
      {(value) => <ConfigStructuredDraft {...value()} />}
    </Show>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-plugin-settings-groups": HTMLAttributes<HTMLElement>;
    }
  }
}
