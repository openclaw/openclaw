import { createMemo, For, onSettled, Show } from "solid-js";
import { SettingsRow, SettingsSegmented } from "../../components/solid/settings-ui.tsx";
import { registerChatDictationEnglish } from "../../i18n/locales/en-chat-dictation.ts";
import {
  dictationLanguage,
  dictationPackLanguages,
  dictationPacks,
} from "../../lib/dictation/dictation-packs.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { showToast } from "../../lib/toast.ts";

registerEnglishCatalog(registerChatDictationEnglish);

type DictationEngine = "device" | "gateway";

export function DictationEngineSettings(props: {
  engine: DictationEngine;
  onChange: (engine: DictationEngine) => void;
}) {
  const packs = projectOwner(dictationPacks, (owner) => owner);
  const language = createMemo(() => dictationLanguage());
  const listed = createMemo(() => {
    const current = language().pack;
    return [...new Set([...(current ? [current] : []), ...packs.read().downloaded()])];
  });
  onSettled(() => void dictationPacks.refresh());
  return (
    <Show when={dictationPacks.supported}>
      <SettingsRow
        setting="local.dictationEngine"
        title={t("configView.chatPrefs.dictationEngine")}
        description={
          language().pack
            ? undefined
            : t("chat.dictation.packUnavailable", { language: language().name })
        }
        stackedOnNarrow={true}
        control={
          <SettingsSegmented
            value={props.engine}
            ariaLabel={t("configView.chatPrefs.dictationEngine")}
            options={[
              { value: "device", label: t("configView.chatPrefs.dictationEngineDevice") },
              { value: "gateway", label: t("configView.chatPrefs.dictationEngineGateway") },
            ]}
            onChange={(engine) => props.onChange(engine)}
          />
        }
      />
      <For each={listed()}>
        {(id) => {
          const name = () => dictationPackLanguages(id);
          const percent = () => packs.read().percent(id);
          const stored = () => packs.read().downloaded().includes(id);
          const failure = () =>
            packs.read().failure(id) ?? (packs.read().interrupted(id) ? "stopped" : undefined);
          const status = () => {
            const progress = percent();
            if (progress !== undefined) {
              return t("chat.dictation.packDownloading", { percent: String(progress) });
            }
            const size = packs.read().size(id);
            if (stored()) {
              return t("chat.dictation.packDownloaded", { size });
            }
            const reason = failure();
            return reason
              ? t(`chat.dictation.packFailure.${reason}`)
              : t("chat.dictation.packMissing", { size });
          };
          const downloadable = () => !stored() && percent() === undefined;
          const removable = () => !downloadable() || failure() !== undefined;
          const button = (action: () => string, onClick: () => void) => (
            <button
              type="button"
              class="btn btn--sm"
              aria-label={`${action()}: ${name()}`}
              onClick={onClick}
            >
              {action()}
            </button>
          );
          return (
            <SettingsRow
              info={true}
              nested={true}
              title={name()}
              description={status()}
              control={
                <>
                  <Show when={downloadable()}>
                    {button(
                      () => t("chat.dictation.packDownload"),
                      () => void dictationPacks.download(id),
                    )}
                  </Show>
                  <Show when={removable()}>
                    {button(
                      () => t("chat.dictation.packRemove"),
                      () => {
                        dictationPacks.remove(id).catch((error: unknown) => {
                          showToast({ severity: "error", message: formatUiError(error) });
                        });
                      },
                    )}
                  </Show>
                </>
              }
            />
          );
        }}
      </For>
    </Show>
  );
}
