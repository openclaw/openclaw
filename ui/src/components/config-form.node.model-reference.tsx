import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, onSettled, Show } from "solid-js";
import type { ApplicationContext } from "../app/context.ts";
import { registerModelControlsEnglish } from "../i18n/locales/en-model-controls.ts";
import { registerSettingsEnglish } from "../i18n/locales/en-settings.ts";
import { ModelCatalogReader } from "../lib/model-catalog-reader.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { getLocale, registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import {
  isModelReferenceNode,
  modelReferenceOptions,
  modelReferenceValue,
  savedModelReference,
} from "./config-form.model-reference.ts";
import { ConfigObject } from "./config-form.node.collection.tsx";
import {
  resolveConfigFieldPresentation,
  type ConfigNodeRenderParams,
  type ConfigNodeRenderer,
} from "./config-form.node.shared.ts";
import { FieldRow } from "./config-form.node.shared.tsx";
import { ModelPicker } from "./solid/model-picker.tsx";

registerEnglishCatalog(registerModelControlsEnglish);
registerEnglishCatalog(registerSettingsEnglish);

export function ConfigObjectOrModelReference(props: {
  params: ConfigNodeRenderParams;
  renderNode: ConfigNodeRenderer;
}): JSX.Element {
  const app = useOptionalApplication();
  const modelReference = createMemo(() =>
    app !== undefined &&
    isModelReferenceNode(props.params.schema, props.params.path, props.params.hints)
      ? app
      : undefined,
  );
  return (
    <Show
      when={modelReference()}
      fallback={<ConfigObject params={props.params} renderNode={props.renderNode} />}
    >
      {(active) => <ModelReferenceNode params={props.params} app={active()} />}
    </Show>
  );
}

function ModelReferenceNode(props: {
  params: ConfigNodeRenderParams;
  app: ApplicationContext;
}): JSX.Element {
  const field = createMemo(() => {
    getLocale();
    return resolveConfigFieldPresentation(props.params);
  });
  const saved = createMemo(() => savedModelReference(props.params.value));

  const [catalogRevision, setCatalogRevision] = createSignal(0);
  const reader = new ModelCatalogReader(() => setCatalogRevision((revision) => revision + 1));
  onSettled(() => {
    const sync = () => {
      if (reader.bind(props.app.gateway, {})) {
        void reader.read();
      }
    };
    sync();
    const stopGateway = props.app.gateway.subscribe(sync);
    return () => {
      stopGateway();
      reader.clear();
    };
  });
  const rows = createMemo(() => {
    catalogRevision();
    return reader.snapshot.models;
  });
  const options = createMemo(() => modelReferenceOptions(rows(), saved()));

  return (
    <FieldRow
      {...field()}
      control={
        <ModelPicker
          label={t("talkPage.model.title")}
          value={modelReferenceValue(saved())}
          options={options()}
          disabled={props.params.disabled}
          groupByProvider
          searchPlaceholder={t("chat.modelControls.searchModels")}
          onChange={(value) => {
            const reference = parseProviderModelRef(value);
            if (reference) {
              props.params.onPatch(props.params.path, reference);
            }
          }}
        />
      }
    />
  );
}
