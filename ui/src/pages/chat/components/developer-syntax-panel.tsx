import { createSignal, For, onSettled, Show } from "solid-js";
import {
  builtinDeveloperProfiles,
  type DeveloperProfile,
} from "../../../../../src/shared/dictation-developer.ts";
import { loadSettings, patchSettings } from "../../../app/settings.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import {
  experimentalDictationReview,
  ExperimentalDictationReviewPanel,
} from "../../../plugins/experimental-dictation-review.tsx";
import { ComposerDeveloperSyntax } from "../composer-developer-syntax.ts";
import { captureDeveloperDictationTarget } from "../composer-developer-target.ts";
import type { ChatComposerState } from "./chat-composer-types.ts";

function profileLabel(profile: DeveloperProfile) {
  if (!builtinDeveloperProfiles.includes(profile)) {
    return profile.name;
  }
  switch (profile.language) {
    case "plain-code":
      return t("chat.dictation.developer.plainCodeProfile");
    case "json":
      return t("chat.dictation.developer.jsonProfile");
    case "typescript":
      return t("chat.dictation.developer.typescriptProfile");
    case "python":
      return t("chat.dictation.developer.pythonProfile");
  }
  return profile.name;
}

type DeveloperSyntaxPanelProps = { readOwner: () => ComposerDeveloperSyntax | null };

export function DeveloperSyntaxContent(
  props: DeveloperSyntaxPanelProps & { state: ChatComposerState; settings?: true },
) {
  onSettled(() => {
    const state = props.state;
    if (!state.developerSyntax) {
      // The lazy presenter must be mounted before it can install the pane owner.
      state.developerSyntax = new ComposerDeveloperSyntax({
        readSettings: () => loadSettings().developerDictation,
        saveSettings: (value) => patchSettings({ developerDictation: value }),
        captureTarget: () => {
          const composer = state.developerSyntaxHost?.readProps();
          return composer ? captureDeveloperDictationTarget(composer, state) : undefined;
        },
        reviewPlugin: experimentalDictationReview,
        cancelCapture: () => state.dictation?.cancel(),
        copy: (text) => navigator.clipboard.writeText(text),
      });
      state.setDeveloperSyntax(state.developerSyntax);
    }
  });
  return (
    <Show when={props.readOwner()}>
      <Show
        when={props.settings}
        fallback={<ExperimentalDictationReviewPanel readOwner={props.readOwner} />}
      >
        <DeveloperSyntaxSettings readOwner={props.readOwner} />
      </Show>
    </Show>
  );
}

function DeveloperSyntaxSettings(props: DeveloperSyntaxPanelProps) {
  const [exportText, setExportText] = createSignal("");
  const owner = () => props.readOwner();
  return (
    <>
      <fieldset
        style={{ display: "grid", gap: "8px", "min-width": "0" }}
        disabled={owner()?.invalidSettings}
      >
        <label class="field checkbox">
          <input
            type="checkbox"
            checked={owner()?.settings.enabled ?? false}
            onChange={(event) => owner()?.configure({ enabled: event.currentTarget.checked })}
          />
          {t("chat.dictation.developer.enable")}
        </label>
        <label class="field">
          {t("chat.dictation.developer.mode")}
          <select
            value={owner()?.settings.mode ?? "prose"}
            onChange={(event) => {
              const mode = event.currentTarget.value;
              if (mode === "prose" || mode === "literal" || mode === "developer") {
                owner()?.configure({ mode });
              }
            }}
          >
            <option value="prose">{t("chat.dictation.developer.prose")}</option>
            <option value="literal">{t("chat.dictation.developer.literal")}</option>
            <option value="developer">{t("chat.dictation.developer.developer")}</option>
          </select>
        </label>
        <label class="field">
          {t("chat.dictation.developer.locale")}
          <select
            value={owner()?.settings.locale ?? ""}
            onChange={(event) => owner()?.configure({ locale: event.currentTarget.value })}
          >
            <option value="">{t("chat.dictation.developer.chooseLocale")}</option>
            <Show when={owner()?.settings.locale && owner()?.settings.locale !== "en-US"}>
              <option value={owner()?.settings.locale}>{owner()?.settings.locale}</option>
            </Show>
            <option value="en-US">{t("chat.dictation.developer.english")}</option>
          </select>
        </label>
        <label class="field">
          {t("chat.dictation.developer.profile")}
          <select
            value={owner()?.settings.profileId ?? "en-us-plain-code"}
            onChange={(event) => owner()?.configure({ profileId: event.currentTarget.value })}
          >
            <Show
              when={
                owner()?.settings.profileId &&
                !owner()?.profiles.some(({ id }) => id === owner()?.settings.profileId)
              }
            >
              <option value={owner()?.settings.profileId} disabled>
                {owner()?.settings.profileId}
              </option>
            </Show>
            <For each={owner()?.profiles ?? []}>
              {(profile) => <option value={profile.id}>{profileLabel(profile)}</option>}
            </For>
          </select>
        </label>
        <p>{t("chat.dictation.developer.grammar")}</p>
      </fieldset>
      <button
        class="btn btn--sm"
        type="button"
        onClick={() => setExportText(owner()?.exportProfile() ?? "")}
      >
        {t("chat.dictation.developer.export")}
      </button>
      <Show when={exportText()}>
        <label class="field">
          {t("chat.dictation.developer.exportLabel")}
          <textarea readonly rows="5" dir="ltr" value={exportText()} />
        </label>
      </Show>
      <Show when={owner()?.invalidSettings}>
        <p role="status">{t("chat.dictation.developer.invalidSettings")}</p>
        <button class="btn btn--sm" type="button" onClick={() => owner()?.useProseFallback()}>
          {t("chat.dictation.developer.useProseFallback")}
        </button>
      </Show>
    </>
  );
}
