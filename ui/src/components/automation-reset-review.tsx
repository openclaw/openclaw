import { For, Show } from "solid-js";
import type { ApplicationGateway } from "../app/gateway.ts";
import { registerOpenClawIdDialogsEnglish } from "../i18n/locales/en-openclaw-id-dialogs.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { automationRecovery, canRestoreAutomation } from "../lib/cron/reset-recovery.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { createSharedOwnerProjection } from "../lib/reactive/shared-owner-projection.ts";
import { showConfirmDialog } from "./confirm-dialog.ts";
import { InlineAlert } from "./solid/inline-alert.tsx";
import "./automation-reset-review.css";

registerEnglishCatalog(registerOpenClawIdDialogsEnglish);
registerEnglishCatalog(registerSidebarAttentionEnglish);

const projectRecovery = createSharedOwnerProjection(
  (owner: ReturnType<typeof automationRecovery>) => owner.state,
);

export function hasPausedAutomations(gateway: ApplicationGateway) {
  const state = projectRecovery(automationRecovery(gateway)).read();
  return !state.loaded || state.jobs.length > 0 || Boolean(state.error) || state.busy;
}

export function AutomationResetReview(props: { gateway: ApplicationGateway }) {
  const owner = () => automationRecovery(props.gateway);
  const state = () => projectRecovery(owner()).read();
  const count = () => state().jobs.length;
  const canRestore = () => state().jobs.some(canRestoreAutomation);
  const restoreLabel = () =>
    t(
      state().jobs.some((job) => job.blocked)
        ? "openclawId.automationsRestoreEligible"
        : "openclawId.automationsRestore",
    );
  const restore = () => {
    const confirmLabel = restoreLabel();
    return owner().restore((signal) =>
      showConfirmDialog({
        title: t("openclawId.automationsConfirm"),
        message: t("openclawId.automationsExplain"),
        confirmLabel,
        signal,
      }),
    );
  };
  return (
    <Show when={count() > 0 || state().error || state().result}>
      <section
        class="automation-reset-review"
        data-test-id="automation-reset-review"
        aria-label={t("attention.resetReview")}
      >
        <Show when={state().result}>
          {(result) => (
            <InlineAlert
              tone={result().skipped.length ? "warning" : "success"}
              data-test-id="automation-reset-result"
              onDismiss={() => owner().dismissResult()}
            >
              {t("openclawId.automationsResult", {
                enabled: String(result().enabled),
                disabled: String(result().disabled),
                skipped: String(result().skipped.length),
              })}
              <Show when={result().skipped.length > 0}>
                <ul>
                  <For each={result().skipped}>
                    {(job) => (
                      <li>
                        <strong>{job.name}</strong> —{" "}
                        {t(`openclawId.automationsSkipped.${job.reason}`)}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </InlineAlert>
          )}
        </Show>
        <Show when={state().error}>
          <InlineAlert
            tone="danger"
            action={
              state().error === "load" ? (
                <button type="button" class="btn btn--sm" onClick={() => void owner().refresh()}>
                  {t("common.retry")}
                </button>
              ) : undefined
            }
          >
            {t(
              state().error === "load"
                ? "openclawId.automationsLoadError"
                : "openclawId.automationsRestoreError",
            )}
          </InlineAlert>
        </Show>
        <Show when={count() > 0}>
          <InlineAlert
            tone="warning"
            role="note"
            title={t(count() === 1 ? "attention.resetPausedOne" : "attention.resetPaused", {
              count: String(count()),
            })}
          >
            <Show when={canRestore()}>{t("openclawId.automationsExplain")}</Show>
            <ul data-test-id="automation-reset-jobs">
              <For each={state().jobs} keyed={(job) => job.id}>
                {(job) => (
                  <li>
                    <strong>{job().name}</strong> —{" "}
                    {t(
                      job().recreate
                        ? "openclawId.automationRecreate"
                        : job().blocked === "unknown"
                          ? "openclawId.automationUnverified"
                          : job().blocked === "admin"
                            ? "openclawId.automationAdminRequired"
                            : job().wasEnabled
                              ? "openclawId.automationWasOn"
                              : "openclawId.automationWasOff",
                    )}
                  </li>
                )}
              </For>
            </ul>
            <div class="row">
              <Show
                when={
                  state().error !== "load" && state().jobs.some((job) => job.blocked === "unknown")
                }
              >
                <button
                  type="button"
                  class="btn btn--sm"
                  data-test-id="automation-reset-retry"
                  aria-label={t("openclawId.automationsRetryVerification")}
                  disabled={state().busy}
                  onClick={() => void owner().refresh()}
                >
                  {t("common.retry")}
                </button>
              </Show>
              <Show when={canRestore()}>
                <button
                  type="button"
                  class="btn primary"
                  data-test-id="automation-reset-restore"
                  disabled={state().busy || state().error === "load"}
                  onClick={() => void restore()}
                >
                  {restoreLabel()}
                </button>
              </Show>
            </div>
          </InlineAlert>
        </Show>
      </section>
    </Show>
  );
}
