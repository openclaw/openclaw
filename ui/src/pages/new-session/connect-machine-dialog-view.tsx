import { createSignal, Errored, lazy, Loading, Show } from "solid-js";
import { ShellComponentBoundary } from "../../app/app-shell-component-boundary.tsx";
import { DialogHeader } from "../../components/solid/dialog-header.tsx";
import { LazyViewError } from "../../components/solid/lazy-view-error.tsx";
import { t } from "../../lib/reactive/i18n.ts";
import type { ConnectMachineSetupState } from "./connect-machine-dialog.ts";

const ModalDialog = lazy(() => import("../../components/modal-dialog.tsx"), {
  export: "ModalDialog",
});

const Content = lazy(() => import("./connect-machine-dialog-content.tsx"), {
  export: "ConnectMachineDialogContent",
});

export function ConnectMachineDialog(props: ReturnType<ConnectMachineSetupState["view"]>) {
  const [contentMounted, setContentMounted] = createSignal(false);
  const mountContent = () => {
    setContentMounted(true);
    return () => setContentMounted(false);
  };
  const description = () =>
    contentMounted() && props.setup?.command?.trim()
      ? t("newSession.connectMachineDescription")
      : undefined;
  return (
    <Show when={props.open}>
      <ShellComponentBoundary
        label={t("newSession.connectMachineTitle")}
        onClose={props.onClose}
        showLoading
      >
        <ModalDialog
          class="connect-machine-dialog"
          label={t("newSession.connectMachineTitle")}
          description={description()}
          onModal-cancel={() => props.onClose()}
        >
          <section class="oc-dialog">
            <DialogHeader
              title={t("newSession.connectMachineTitle")}
              description={description() ? <p>{description()}</p> : undefined}
              onClose={() => props.onClose()}
            />
            <Errored
              fallback={(error, reset) => (
                <div class="oc-dialog__body connect-machine-dialog__body">
                  <LazyViewError error={error()} onRetry={() => reset()} inline />
                </div>
              )}
            >
              <Loading
                fallback={
                  <div class="oc-dialog__body connect-machine-dialog__body">
                    <p class="connect-machine-dialog__status" role="status">
                      {t("newSession.connectMachineGenerating")}
                    </p>
                  </div>
                }
              >
                <Content {...props} onContentMount={mountContent} />
              </Loading>
            </Errored>
          </section>
        </ModalDialog>
      </ShellComponentBoundary>
    </Show>
  );
}
