import { Portal } from "@solidjs/web";
import { Show } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { createWizardLogin, WizardLogin } from "../../../components/wizard-login-controller.tsx";
import { t } from "../../../lib/reactive/i18n.ts";

export type ClaudeSignInTarget = {
  client: GatewayBrowserClient;
  agentId: string;
  retry?: () => void;
};

export function ClaudeSignInButton(props: { readTarget: () => ClaudeSignInTarget | undefined }) {
  let target: ClaudeSignInTarget | undefined;
  const login = createWizardLogin({
    getClient: () => target?.client ?? null,
    getAgentId: () => target?.agentId ?? null,
    onClose: () => login.runner.close(),
    requestFailedMessage: () => t("chat.recovery.claudeLaunchFailed"),
    sessionExpiredMessage: () => t("modelProviders.login.sessionExpired"),
  });
  function start() {
    if (login.runner.state.phase !== "idle") {
      return;
    }
    target = props.readTarget();
    if (!target) {
      return;
    }
    login.runner.prepareSignIn("oauth", "Claude Code", "anthropic");
    void login.runner.start("anthropic/anthropic-cli", "models.authLogin");
  }
  return (
    <>
      <button
        type="button"
        class="btn btn--sm primary chat-run-failure__action"
        disabled={login.state().phase !== "idle"}
        onClick={start}
      >
        {t("chat.recovery.claudeSignIn")}
      </button>
      <Show when={login.state().phase !== "idle"}>
        <Portal>
          <WizardLogin
            controller={login}
            browserSignIn
            busy={login.cancelling}
            options={{
              externalCodeInput: true,
              doneMessage: t("chat.recovery.claudeSignedIn"),
              doneDescription: t("chat.recovery.claudeNotResent"),
              doneAction: target?.retry
                ? {
                    label: t("chat.recovery.tryAgain"),
                    onClick: () => {
                      if (login.runner.state.phase !== "done") {
                        return;
                      }
                      login.runner.close();
                      target?.retry?.();
                    },
                  }
                : undefined,
            }}
          />
        </Portal>
      </Show>
    </>
  );
}
