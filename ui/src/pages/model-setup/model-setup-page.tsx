import { createMemo, Show } from "solid-js";
import { ComputerControl } from "../../components/computer-control.tsx";
import { useApplication } from "../../lib/reactive/context.ts";
import { createModelSetup, type ModelSetupPageProps } from "./model-setup-owner.ts";
import { ModelSetupView } from "./view.tsx";

export function ModelSetupPageBody(props: ModelSetupPageProps & { host: HTMLElement }) {
  const setup = createModelSetup(props, useApplication());
  const current = createMemo(setup.view);
  return (
    <Show
      when={setup.computerHandoff()}
      keyed
      fallback={
        <ModelSetupView
          {...current()}
          wizardBusy={setup.wizardSaving()}
          revision={setup.revision}
        />
      }
    >
      {(next) => <ComputerControl onContinue={next} />}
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
