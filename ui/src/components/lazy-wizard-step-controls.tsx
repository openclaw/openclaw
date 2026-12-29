import type { JSX } from "@solidjs/web";
import { type ComponentProps, Errored, lazy, Loading, onSettled } from "solid-js";
import {
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../app/stale-chunk-reload.ts";
import { registerModelSetupEnglish } from "../i18n/locales/en-model-setup.ts";
import { formatUiError } from "../lib/format-error.ts";
import { t } from "../lib/reactive/i18n.ts";
import { InlineAlert } from "./solid/inline-alert.tsx";

registerModelSetupEnglish();

const WizardStepControls = lazy(() => import("./wizard-step-controls.tsx"), {
  export: "WizardStepControls",
});

const ModelSetupSignIn = lazy(() => import("./wizard-sign-in.tsx"), {
  export: "ModelSetupSignIn",
});

const WizardProgress = lazy(() => import("./wizard-sign-in.tsx"), { export: "WizardProgress" });

export function LazyWizardProgress(props: ComponentProps<typeof WizardProgress>) {
  return (
    <WizardBoundary pending={props.message}>
      <WizardProgress {...props} />
    </WizardBoundary>
  );
}

function WizardBoundary(props: { children: JSX.Element; pending?: string }) {
  return (
    <Errored
      fallback={(error, retry) => {
        let active = true;
        onSettled(() => () => {
          active = false;
        });
        return (
          <InlineAlert
            tone="danger"
            role="alert"
            action={
              <button
                type="button"
                class="btn"
                onClick={() =>
                  isStaleChunkImportError(error())
                    ? void retryStaleChunkReloadWhenReachable({
                        canReload: () => active,
                      })
                    : retry()
                }
              >
                {t(isStaleChunkImportError(error()) ? "common.reload" : "common.retry")}
              </button>
            }
          >
            {isStaleChunkImportError(error())
              ? t("modelSetup.wizard.controlsLoadFailed")
              : formatUiError(error())}
          </InlineAlert>
        );
      }}
    >
      <Loading
        fallback={
          <div role="status" aria-busy="true">
            {props.pending ?? t("common.loading")}
          </div>
        }
      >
        {props.children}
      </Loading>
    </Errored>
  );
}

export function LazyWizardStepControls(props: ComponentProps<typeof WizardStepControls>) {
  return (
    <WizardBoundary>
      <WizardStepControls {...props} />
    </WizardBoundary>
  );
}

export function LazyModelSetupSignIn(props: ComponentProps<typeof ModelSetupSignIn>) {
  return (
    <WizardBoundary>
      <ModelSetupSignIn {...props} />
    </WizardBoundary>
  );
}
