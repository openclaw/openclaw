import { createMemo } from "solid-js";
import { ModelSetupWizard, type WizardViewProps } from "../pages/model-setup/wizard-view-solid.tsx";
import "../styles/model-setup.css";
import type { WizardLoginState } from "./wizard-login-state.tsx";

export { createWizardLogin, type WizardLoginState } from "./wizard-login-state.tsx";

export function WizardLogin(props: {
  controller: WizardLoginState;
  busy?: boolean;
  options?: Parameters<WizardLoginState["viewProps"]>[0];
  browserSignIn?: boolean;
  signInIcon?: WizardViewProps["signInIcon"];
}) {
  const view = createMemo(() => props.controller.viewProps(props.options));
  return (
    <div onModal-cancel={(event: Event) => event.preventDefault()}>
      <ModelSetupWizard
        {...view()}
        busy={props.busy}
        browserSignIn={props.browserSignIn}
        signInIcon={props.signInIcon}
      />
    </div>
  );
}
