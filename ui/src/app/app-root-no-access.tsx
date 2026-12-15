import type { JSX } from "@solidjs/web";
import { onSettled } from "solid-js";
import { registerLoginEnglish } from "../i18n/locales/en-login.ts";
import { t } from "../lib/reactive/i18n.ts";
import { finishBootFrame } from "./boot-composer.ts";

registerLoginEnglish();

export function NoAccess(props: { onOpenGatewaySettings: () => void }): JSX.Element {
  onSettled(() => finishBootFrame());
  return (
    <main class="connect-splash" role="alert">
      <div class="stack">
        <span class="connect-splash__status">{t("login.noAccess")}</span>
        <button class="btn btn--ghost" type="button" onClick={() => props.onOpenGatewaySettings()}>
          {t("login.gatewaySettings")}
        </button>
      </div>
    </main>
  );
}
