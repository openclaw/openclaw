import { Show } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";

export function IdentityLoadError(props: { error: string | null; onRetry: () => void }) {
  return (
    <Show when={props.error}>
      {(error) => (
        <div class="settings-row identity-error" role="alert" data-settings-info>
          <span class="settings-row__desc">{error()}</span>
          <div class="settings-row__control">
            <button class="btn btn--sm" onClick={() => props.onRetry()}>
              {t("common.retry")}
            </button>
          </div>
        </div>
      )}
    </Show>
  );
}
