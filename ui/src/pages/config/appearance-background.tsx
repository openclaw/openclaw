import { action, createMemo, createOptimistic, Errored, Loading, onSettled, Show } from "solid-js";
import { SessionBackground } from "../../components/session-background-host.tsx";
import { formatUiError } from "../../lib/format-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { showToast } from "../../lib/toast.ts";
import { createAppearanceBackground } from "./appearance-background-state.ts";
import { AppearanceBackground as AppearanceBackgroundView } from "./view-appearance-background.tsx";

export function AppearanceBackground() {
  let host!: HTMLElement;
  const context = useApplication();
  let preview!: SessionBackground;
  let fileInput: HTMLInputElement | undefined;
  const state = createAppearanceBackground(
    context,
    () => host,
    () => preview,
    () => fileInput,
  );
  const [saving, setSaving] = createOptimistic(false, { equals: false });
  // Clear the previous error slot before its replacement read settles.
  const readScope = createMemo(() => ({
    metadata: state.metadataRead(),
    thumbnail: state.thumbnailRead(),
  }));
  const metadataRead = createMemo(async () => {
    const outcome = await state.metadataRead()?.completion;
    if (outcome) {
      throw outcome.error;
    }
  });
  const thumbnailRead = createMemo(async () => {
    const outcome = await state.thumbnailRead()?.completion;
    if (outcome) {
      throw outcome.error;
    }
  });
  const presentMutation = action(function* (
    completion: Promise<string | null>,
    signal: AbortSignal,
  ) {
    setSaving(true);
    try {
      yield completion;
    } catch (error) {
      if (!signal.aborted) {
        showToast({
          severity: "error",
          message: t("configView.appearance.background.saveFailed"),
          description: formatUiError(error),
          signal,
        });
      }
    }
  });
  function mutate(file?: File) {
    const attempt = file ? state.viewProps().onFile(file) : state.viewProps().onRemoveImage();
    if (attempt) {
      // Publish admission before the action holds its pending frame.
      onSettled(() => {
        void presentMutation(attempt.completion, attempt.presentation.signal).catch(
          () => undefined,
        );
      });
    }
  }
  return (
    <openclaw-appearance-background ref={(element) => (host = element)}>
      <SessionBackground
        class="settings-background-preview"
        data-background-preview-canvas
        ref={(element: SessionBackground) => {
          preview = element;
        }}
        context={context}
        surface="preview"
        presented={state.previewPresented()}
        preferenceOverride={state.previewPreference()}
      />
      <AppearanceBackgroundView
        {...state.viewProps()}
        busy={saving()}
        onFile={mutate}
        onRemoveImage={() => mutate()}
        status={
          !state.viewProps().message ? (
            <Show when={readScope()} keyed>
              {(_reads) => (
                <Errored
                  fallback={(error) => (
                    <p role="alert" class="settings-status settings-status--danger">
                      {formatUiError(error())}
                    </p>
                  )}
                >
                  <Loading fallback={undefined}>
                    {metadataRead()}
                    {thumbnailRead()}
                  </Loading>
                  <Show when={state.viewProps().mutation} keyed>
                    {(mutation) => {
                      const result = createMemo(() => mutation.completion.catch(() => null));
                      return (
                        <Loading
                          fallback={
                            <p role="status" class="settings-status settings-status--muted">
                              {t(`configView.appearance.background.${mutation.kind}`)}
                            </p>
                          }
                        >
                          {result() ? (
                            <p role="status" class="settings-status settings-status--muted">
                              {result()}
                            </p>
                          ) : undefined}
                        </Loading>
                      );
                    }}
                  </Show>
                </Errored>
              )}
            </Show>
          ) : undefined
        }
        fileRef={(element) => {
          fileInput = element;
        }}
      />
    </openclaw-appearance-background>
  );
}
