// This classic script runs before the app bundle, including on the standalone reader.
(function () {
  const root = document.documentElement;
  const script = document.currentScript;
  const key = script.themeKey;
  script.remove();
  if (!key) return;
  try {
    const settings = JSON.parse(localStorage.getItem(key));
    const theme = settings.theme;
    let palette = settings.customTheme;
    let mode = root.dataset.themeMode;
    if (theme !== "custom") {
      const raw = localStorage.getItem(key + ":palette");
      if (!raw || new Blob([raw]).size > 65536) return;
      palette = JSON.parse(raw);
      if (palette.theme !== theme) return;
      mode = palette.fixedMode ?? mode;
    }
    if (mode !== "light" && mode !== "dark") return;
    const colors = palette?.[mode];
    if (!colors) return;

    // The app replaces this sheet when the live palette is available.
    const style = document.createElement("style");
    style.id = "openclaw-custom-theme";
    document.head.appendChild(style);
    const name = mode === "light" ? "custom-light" : "custom";
    const sheet = style.sheet;
    const rule = sheet.cssRules[sheet.insertRule(`:root[data-theme="${name}"]{}`)];
    for (const [property, value] of Object.entries(colors)) {
      const token = property.startsWith("--") ? property.slice(2) : property;
      if (
        !token.startsWith("font-") &&
        token !== "mono" &&
        typeof value === "string" &&
        value.length <= 240 &&
        CSS.supports("color", value)
      ) {
        rule.style.setProperty("--" + token, value);
      }
    }
    if (!rule.style.getPropertyValue("--bg") || !rule.style.getPropertyValue("--text")) {
      style.remove();
      return;
    }
    root.dataset.themeId = theme;
    root.dataset.theme = name;
    root.dataset.themeMode = root.dataset.themeResolved = mode;
  } catch {
    // Storage may be unavailable. Keep the inline fallback until the app starts.
  }
})();
