import { createMemo, createSignal, onSettled, Show } from "solid-js";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";
import { projectGateway } from "../../lib/reactive/application.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { AutomaticSetupCard } from "./automatic-setup-card.tsx";
import { AutomaticModelSetup } from "./automatic-setup.ts";
import { createModelSetup, type ModelSetupPageProps } from "./model-setup-owner.ts";
import { ModelSetupView } from "./view.tsx";

export function ModelSetupPageBody(props: ModelSetupPageProps & { host: HTMLElement }) {
  const setup = createModelSetup(props, useApplication());
  const current = createMemo(setup.view);
  return (
    <ModelSetupView {...current()} wizardBusy={setup.wizardSaving()} revision={setup.revision} />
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

/** First-run additions on the Models page: recovery, detected models and local discovery. */
export function FirstRunModelSetup(props: Omit<ModelSetupPageProps, "routeData">) {
  const context = useApplication();
  const gateway = projectGateway(context.gateway);
  const [started, setStarted] = createSignal<{
    client: typeof context.gateway.snapshot.client;
  } | null>(null);
  const active = () => {
    const snapshot = gateway.read().snapshot;
    const owner = started();
    return owner &&
      owner.client === snapshot.client &&
      canCallGatewayMethod(snapshot, "openclaw.setup.auto", "operator.admin")
      ? owner
      : null;
  };
  return (
    <>
      <ModelSetupPage {...props} routeData={{ firstRun: true }} />
      <Show
        when={canCallGatewayMethod(
          gateway.read().snapshot,
          "openclaw.setup.auto",
          "operator.admin",
        )}
      >
        <Show
          keyed
          when={active()}
          fallback={
            <button
              type="button"
              class="btn"
              onClick={() => setStarted({ client: context.gateway.snapshot.client })}
            >
              {t("custodian.autoSetup.title")}
            </button>
          }
        >
          {(_owner) => {
            const [revision, setRevision] = createSignal(0);
            const setup = new AutomaticModelSetup(() => setRevision((previous) => previous + 1));
            onSettled(() => {
              setup.start(context);
              return () => setup.dispose();
            });
            return (
              <AutomaticSetupCard
                owner={setup}
                revision={revision}
                onDismiss={() => setStarted(null)}
              />
            );
          }}
        </Show>
      </Show>
    </>
  );
}
