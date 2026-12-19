// @vitest-environment node
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import { createMediaQueryList } from "../test-helpers/media-query.ts";
import { parseThemeSelection, resolveTheme, type ThemeName } from "./theme.ts";

describe("resolveTheme", () => {
  it.each([
    ["claw", "dark", "light"],
    ["knot", "openknot", "openknot-light"],
    ["dash", "dash", "dash-light"],
  ] satisfies [ThemeName, string, string][])(
    "resolves %s in both explicit modes",
    (theme, dark, light) => {
      expect(resolveTheme(theme, "dark")).toBe(dark);
      expect(resolveTheme(theme, "light")).toBe(light);
    },
  );

  it("uses system preference when mode is system", () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    expect(resolveTheme("knot", "system")).toBe("openknot-light");
    vi.unstubAllGlobals();
  });
});

describe("parseThemeSelection", () => {
  it("falls back to defaults for unknown stored values", () => {
    expect(parseThemeSelection("fieldmanual", "invalid-mode")).toEqual({
      theme: "claw",
      mode: "system",
    });
    expect(parseThemeSelection("dash", "light")).toEqual({
      theme: "dash",
      mode: "light",
    });
  });
});

it.each([
  ["claw", "dark", "light"],
  ["knot", "openknot", "openknot-light"],
  ["dash", "dash", "dash-light"],
  ["absolutely", "absolutely", "absolutely-light"],
  ["tide", "tide", "tide-light"],
  ["beacon", "beacon", "beacon-light"],
  ["phosphor", "phosphor", "phosphor-light"],
  ["crt", "crt", "crt-light"],
  ["manuscript", "manuscript", "manuscript-light"],
  ["rose", "rose", "rose-light"],
  ["miami", "miami", "miami-light"],
  ["fieldmanual", "dark", "light"],
])("keeps %s first-paint names and palette URLs in both modes", async (theme, dark, light) => {
  const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
  for (const [mode, resolved] of [
    ["dark", dark],
    ["light", light],
  ]) {
    const page = new JSDOM(html, {
      url: "https://gateway.example/",
      runScripts: "dangerously",
      beforeParse(window) {
        window.localStorage.setItem(
          "openclaw.control.settings.v1:wss://gateway.example",
          JSON.stringify({ theme, themeMode: mode }),
        );
      },
    });
    try {
      const root = page.window.document.documentElement;
      expect(root.dataset.theme).toBe(resolved);
      expect(root.dataset.themeMode).toBe(mode);
      expect(root.dataset.themeResolved).toBe(mode);
      const palettes = [
        ...root.querySelectorAll<HTMLLinkElement>('link[id^="openclaw-theme-palette-"]'),
      ];
      expect(palettes.map((link) => new URL(link.href).pathname)).toEqual(
        dark === "dark" ? [] : [`/themes/${theme}.css`],
      );
    } finally {
      page.window.close();
    }
  }
});

const pageScope = "wss://gateway.example.test/control";
const otherScope = "wss://other.example.test/remote";
const palette = {
  theme: "user/ink",
  resolvedMode: "light",
  light: { "--bg": "#ffeecc", "--text": "#112233" },
  dark: { "--bg": "#112233", "--text": "#ffeecc" },
  colors: { "--bg": "#ffeecc", "--text": "#112233", "--accent": "#abcdef" },
};

async function bootPage(options: {
  attributes?: string;
  devGateway?: string;
  hash?: string;
  native?: boolean;
  selectedGateway?: string;
  settings?: object;
  legacySettings?: object;
  cached?: object | string;
  mediaQuery?: MediaQueryList;
}) {
  const html = await readFile(new URL("../../index.html", import.meta.url), "utf8");
  return new JSDOM(
    html
      .replace(
        "/* control-ui-theme-presentation */",
        'bootPresentationAsset = ["assets/theme-presentation-fixture.js", "sha256-' +
          "A".repeat(43) +
          '="];',
      )
      .replace(
        '<html lang="en">',
        `<html lang="en" data-openclaw-control-ui-base-path="/control" ${options.attributes ?? ""}>`,
      )
      .replace(
        "<head>",
        options.devGateway === undefined
          ? "<head>"
          : `<head><meta name="openclaw-dev-gateway" content="${options.devGateway}">`,
      ),
    {
      url: "https://gateway.example.test/control/" + (options.hash ?? ""),
      runScripts: "dangerously",
      beforeParse(window) {
        window.matchMedia = (media) => options.mediaQuery ?? createMediaQueryList(media, true);
        Reflect.set(window, "CSS", {
          supports(_property: string, value: string) {
            const style = window.document.createElement("span").style;
            style.color = value;
            return Boolean(style.color);
          },
        });
        if (options.native) {
          Reflect.set(window, "__OPENCLAW_NATIVE_EMBED__", {
            platform: "ios",
            formFactor: "phone",
          });
        }
        window.localStorage.setItem(
          "openclaw.control.settings.v1:" + otherScope,
          JSON.stringify({ gatewayUrl: otherScope, theme: "rose", themeMode: "dark" }),
        );
        window.localStorage.setItem(
          "openclaw.control.currentGateway.v1:" + pageScope,
          options.selectedGateway ?? otherScope,
        );
        if (options.settings) {
          window.localStorage.setItem(
            "openclaw.control.settings.v1:" + pageScope,
            JSON.stringify({ gatewayUrl: pageScope, ...options.settings }),
          );
        }
        if (options.legacySettings) {
          window.localStorage.setItem(
            "openclaw.control.settings.v1",
            JSON.stringify(options.legacySettings),
          );
        }
        if (options.cached) {
          window.localStorage.setItem(
            "openclaw.control.settings.v1:" + pageScope + ":palette",
            typeof options.cached === "string" ? options.cached : JSON.stringify(options.cached),
          );
        }
      },
    },
  );
}

it("uses the selected Gateway in app and reader documents while preserving bound destinations", async () => {
  for (const [options, expected] of [
    [{}, "rose"],
    [{ devGateway: "" }, "rose"],
    [{ devGateway: pageScope }, "custom-light"],
    [{ hash: "#nativeControlAuth=" + encodeURIComponent(pageScope + "/?route=1") }, "custom-light"],
    [{ attributes: "data-openclaw-public-reader" }, "rose"],
    [{ attributes: 'data-openclaw-remote-ingress="true"' }, "custom-light"],
  ] as const) {
    const page = await bootPage({
      ...options,
      settings: { theme: "user/ink", themeMode: "light" },
      cached: palette,
    });
    try {
      const root = page.window.document.documentElement;
      expect(root.dataset.theme).toBe(expected);
      if (expected === "custom-light") {
        expect(page.window.getComputedStyle(root).getPropertyValue("--accent")).toBe("#abcdef");
        expect(root.querySelector('script[src*="theme-presentation-"]')).toBeNull();
      }
      const pending = root.querySelector("link[id^=openclaw-theme-palette-]");
      if (pending) {
        page.window["__OPENCLAW_THEME_CACHE__"]?.clear();
        root.dataset.theme = "light";
        pending.dispatchEvent(new page.window.Event("load"));
        expect(root.dataset.theme).toBe("light");
      }
    } finally {
      page.window.close();
    }
  }
});

it("uses the correct colour mode without borrowing another theme or unsafe CSS", async () => {
  for (const [themeMode, cached, expected] of [
    ["dark", palette, "#112233"],
    ["system", { ...palette, fixedMode: "dark" }, "#112233"],
    ["light", { ...palette, theme: "user/other" }, ""],
    ["light", { ...palette, padding: "é".repeat(33000) }, ""],
    [
      "light",
      {
        ...palette,
        colors: {
          ...palette.colors,
          "--bad": "url(https://example.test/pixel)",
          "--escape": "#fff;}body{display:none",
        },
      },
      "#ffeecc",
    ],
  ] as const) {
    const page = await bootPage({
      attributes: "data-openclaw-public-reader",
      selectedGateway: pageScope,
      settings: { theme: "user/ink", themeMode },
      cached,
    });
    try {
      const css = page.window.document.getElementById("openclaw-cached-palette")?.textContent ?? "";
      if (expected) {
        expect(css).toContain("--bg:" + expected + ";");
      } else {
        expect(css).toBe("");
      }
      expect(css).not.toMatch(/--bad|--escape/);
    } finally {
      page.window.close();
    }
  }
});

it.each(["", "#nativeControlAuth=" + encodeURIComponent(pageScope)])(
  "uses system defaults for an unsaved destination, not legacy settings (%s)",
  async (hash) => {
    const page = await bootPage({
      hash,
      selectedGateway: hash ? otherScope : "",
      legacySettings: { theme: "rose", themeMode: "dark" },
    });
    try {
      expect(page.window.document.documentElement.dataset.theme).toBe("light");
    } finally {
      page.window.close();
    }
  },
);

it("keeps native iOS on Claw/system instead of the cached palette", async () => {
  const page = await bootPage({
    native: true,
    settings: { theme: "user/ink", themeMode: "dark" },
    cached: palette,
  });
  try {
    expect(page.window.document.documentElement.dataset.theme).toBe("light");
    expect(page.window.document.getElementById("openclaw-cached-palette")).toBeNull();
    expect(page.window.document.getElementById("openclaw-theme-palette-native-ios")).not.toBeNull();
  } finally {
    page.window.close();
  }
});

it("updates cached standalone system appearance", async () => {
  const mediaQuery = createMediaQueryList("(prefers-color-scheme: light)", false);
  const page = await bootPage({
    attributes: "data-openclaw-public-reader",
    selectedGateway: pageScope,
    settings: { theme: "user/ink", themeMode: "system" },
    cached: palette,
    mediaQuery,
  });
  try {
    const root = page.window.document.documentElement;
    expect(root.dataset.theme).toBe("custom");
    const pending = root.querySelector<HTMLScriptElement>('script[src*="theme-presentation-"]');
    expect(pending?.getAttribute("blocking")).toBe("render");
    expect(pending?.integrity).toBe("sha256-" + "A".repeat(43) + "=");
    Object.defineProperty(mediaQuery, "matches", { value: true });
    mediaQuery.onchange?.(
      Object.assign(new page.window.Event("change"), {
        matches: true,
        media: mediaQuery.media,
      }),
    );
    expect(root.dataset.theme).toBe("custom-light");
    pending?.dispatchEvent(new page.window.Event("load"));
    expect(root.querySelector("#openclaw-theme-base-tokens")).toBeNull();
    expect(root.querySelector('script[src*="theme-presentation-"]')).toBeNull();
    expect(page.window.getComputedStyle(root).getPropertyValue("--bg")).toBe("#ffeecc");
  } finally {
    page.window.close();
  }
});
