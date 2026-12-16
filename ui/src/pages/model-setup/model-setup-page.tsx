import { createMemo, Show } from "solid-js";
import { useApplication } from "../../lib/reactive/context.ts";
import { createModelSetup, type ModelSetupPageProps } from "./model-setup-owner.ts";
import { FirstRunSummary, ModelSetupView } from "./view.tsx";

export function ModelSetupPageBody(props: ModelSetupPageProps & { host: HTMLElement }) {
  const setup = createModelSetup(props, useApplication());
  const current = createMemo(setup.view);
  const Summary = () => <FirstRunSummary {...current()} />;
  const Dialogs = () => (
    <ModelSetupView
      {...current()}
      discoveryOpen={false}
      showSummary={false}
      wizardBusy={setup.wizardSaving()}
      revision={setup.revision}
    />
  );
  const DefaultView = () => (
    <>
      {props.renderCatalog?.(current)}
      <ModelSetupView
        {...current()}
        discoveryOpen={!props.renderCatalog && current().discoveryOpen}
        showSummary={!props.renderCatalog}
        wizardBusy={setup.wizardSaving()}
        revision={setup.revision}
      />
    </>
  );
  return (
    <Show when={props.renderContent} fallback={<DefaultView />}>
      {(render) => <>{render()(current, Summary, Dialogs)}</>}
    </Show>
  );
}

export function ModelSetupPage(props: ModelSetupPageProps) {
  let host!: HTMLElement;
  return (
    <openclaw-model-setup-page ref={(element) => (host = element)}>
      <ModelSetupPageBody {...props} host={host} />
    </openclaw-model-setup-page>
  );
}

export function FirstRunModelSetup(props: Omit<ModelSetupPageProps, "routeData">) {
  return <ModelSetupPage {...props} routeData={{ firstRun: true }} />;
}
