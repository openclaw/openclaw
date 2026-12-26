import type { PluginManifestControlUiSettingsView } from "../../../src/plugins/manifest-types.ts";

type DeclaredSettings = PluginManifestControlUiSettingsView["settings"];

export type PluginSettingId = string & { readonly pluginSettingId: true };

function declaredEntry(settings: DeclaredSettings, id: string) {
  const item = `${id.slice(0, id.lastIndexOf("."))}.*`;
  return Object.hasOwn(settings, id)
    ? settings[id]
    : Object.hasOwn(settings, item)
      ? settings[item]
      : undefined;
}

export function declaredPluginSetting(settings: DeclaredSettings, id: string): PluginSettingId {
  if (!declaredEntry(settings, id)) {
    throw new Error(
      `Setting ID "${id}" is not declared for this Settings view. Declare it in openclaw.plugin.json controlUi.settingsViews[].settings.`,
    );
  }
  // SAFETY: the view's manifest declares this ID, which is what the brand names.
  return id as PluginSettingId;
}
