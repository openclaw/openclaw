export const CONTROL_UI_BOOT_COLORS = [
  "bg",
  "bg-content",
  "card",
  "text",
  "text-strong",
  "muted",
  "border",
  "bg-elevated",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "accent",
  "accent-foreground",
];

export const CONTROL_UI_THEME_BOOT = `(() => {
  const script = document.currentScript;
  const root = document.documentElement;
  if (script.src) script.remove();
  try {
    const key = script.themeKey || "openclaw.control.settings.v1:" +
      location.origin.replace("http", "ws") + script.dataset.base;
    const saved = script.settings || JSON.parse(localStorage.getItem(key));
    if (!saved) return;
    let palette = saved.customTheme;
    if (saved.theme !== "custom") {
      if (!saved.theme?.includes("/")) return;
      const raw = localStorage.getItem(key + ":palette");
      if (!raw || raw.length > 65536) return;
      palette = JSON.parse(raw);
      if (palette.theme !== saved.theme) return;
      if (saved.theme.startsWith("user/")) {
        const config = JSON.parse(root.dataset.openclawBootstrapConfig || "null");
        const profile = config?.preferences?.profileId;
        if (palette.profileId !== profile) return;
        if (profile && key !== "openclaw.control.settings.v1:" + location.origin.replace("http", "ws") + script.dataset.base) return;
      }
    }
    let mode = palette?.fixedMode || (root.classList.contains("openclaw-native-ios") ? "system" : saved.themeMode);
    if (mode !== "light" && mode !== "dark") {
      mode = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    }
    if (!palette) return;
    const style = document.createElement("style");
    style.id = "openclaw-custom-theme";
    style.dataset.bootScope = key;
    if (palette.profileId) style.dataset.bootProfile = palette.profileId;
    if (palette.fixedMode) style.dataset.fixedMode = mode;
    document.head.append(style);
    const sheet = style.sheet;
    for (const name of palette.fixedMode ? [mode] : ["dark", "light"]) {
      const colors = palette[name];
      if (!colors || !CSS.supports("color", colors.bg) || !CSS.supports("color", colors.text)) {
        style.remove();
        return;
      }
      const rule = sheet.cssRules[sheet.insertRule(":root[data-theme-mode=" + name + "]{}")];
      for (const token of ${JSON.stringify(CONTROL_UI_BOOT_COLORS)}) {
        const value = colors[token];
        if (value && CSS.supports("color", value)) rule.style.setProperty("--" + token, value);
      }
      rule.style.colorScheme = name;
    }
    root.dataset.themeId = saved.theme;
    root.dataset.theme = mode === "light" ? "custom-light" : "custom";
    root.dataset.themeMode = root.dataset.themeResolved = mode;
  } catch {}
})();`;
