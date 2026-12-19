// @vitest-environment node
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createThemePaletteFixture } from "../../../test/helpers/theme-fixture.ts";
import { inlineControlUiDocumentTheme } from "../../config/control-ui-document-theme.ts";
import { normalizeThemePalette } from "./theme-palette.ts";
import { parseThemeSelection, resolveTheme, type ThemeName } from "./theme.ts";

let themeHtml: string;
beforeAll(async () => {
  themeHtml = await inlineControlUiDocumentTheme(
    await readFile(new URL("../../index.html", import.meta.url), "utf8"),
  );
});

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
  ["openknot", "openknot", "openknot-light"],
  ["clawdash", "dash", "dash-light"],
  ["native-ios", "dark", "light"],
])("keeps %s first-paint names and palette URLs in both modes", async (theme, dark, light) => {
  const html = themeHtml.replace(
    '<html lang="en">',
    '<html lang="en" data-openclaw-control-ui-build-id="test-build">',
  );
  for (const [mode, resolved] of [
    ["dark", dark],
    ["light", light],
  ]) {
    let segmenterInitializations = 0;
    const page = new JSDOM(html, {
      url: "https://gateway.example/",
      runScripts: "dangerously",
      beforeParse(window) {
        Reflect.set(
          window.Intl,
          "Segmenter",
          new Proxy(Intl.Segmenter, {
            construct(target, args) {
              segmenterInitializations += 1;
              return Reflect.construct(target, args);
            },
          }),
        );
        if (theme === "native-ios") {
          Reflect.set(window, "__OPENCLAW_NATIVE_EMBED__", {
            platform: "ios",
            formFactor: "phone",
          });
          Reflect.set(window, "matchMedia", () => ({ matches: mode === "light" }));
        }
        window.localStorage.setItem(
          "openclaw.control.settings.v1",
          JSON.stringify({
            theme: theme === "native-ios" ? "rose" : theme,
            themeMode: theme === "native-ios" ? (mode === "light" ? "dark" : "light") : mode,
          }),
        );
      },
    });
    try {
      const root = page.window.document.documentElement;
      expect(root.dataset.theme).toBe(resolved);
      expect(root.dataset.themeMode).toBe(mode);
      expect(root.dataset.themeResolved).toBe(mode);
      expect(segmenterInitializations).toBe(0);
      const palettes = [
        ...root.querySelectorAll<HTMLLinkElement>('link[id^="openclaw-theme-palette-"]'),
      ];
      const palette =
        theme === "native-ios"
          ? theme
          : dark === "openknot"
            ? "knot"
            : dark === "dark"
              ? null
              : dark;
      expect(palettes.map((link) => new URL(link.href).pathname)).toEqual(
        palette ? [`/themes/${palette}.css`] : [],
      );
      for (const link of palettes) {
        expect(link.getAttribute("blocking")).toBe("render");
        expect(new URL(link.href).searchParams.get("v")).toBe("test-build");
      }
    } finally {
      page.window.close();
    }
  }
});

const scope = "wss://gateway.example";
const settingsKey = `openclaw.control.settings.v1:${scope}`;
const tokens = normalizeThemePalette(
  "light",
  createThemePaletteFixture({ background: "#ffeecc" }),
  undefined,
);
const localCustom = {
  sourceUrl: "https://tweakcn.com/editor/theme/local-custom",
  themeId: "local-custom",
  label: "Local custom",
  importedAt: "2026-12-01T00:00:00.000Z",
  light: tokens,
  dark: tokens,
};

it.each([
  "saved",
  "wrong-selection",
  "unsafe-palette",
  "expired",
  "single-mode",
  "focus",
  "legacy-terminal",
  "empty-gateway",
  "same-gateway",
  "different-gateway",
  "bootstrap-token",
])("restores valid saved palettes with builtin launch rules: %s", (kind) => {
  const page = new JSDOM(themeHtml, {
    url:
      "https://gateway.example" +
      (kind === "focus"
        ? "/focus/terminal"
        : kind === "legacy-terminal"
          ? "/?view=terminal"
          : "/settings/appearance" +
            (kind === "empty-gateway"
              ? "?gatewayUrl=%20"
              : kind === "same-gateway"
                ? "#gatewayUrl=wss://gateway.example"
                : kind === "different-gateway"
                  ? "#gatewayUrl=wss://other.example"
                  : kind === "bootstrap-token"
                    ? "#bootstrapToken=synthetic-bootstrap"
                    : "")),
    runScripts: "dangerously",
    beforeParse(window) {
      Reflect.set(window, "TextEncoder", TextEncoder);
      window.localStorage.setItem(
        settingsKey,
        JSON.stringify({
          theme: kind === "wrong-selection" ? "user/other" : "user/violet",
          themeMode: "light",
          customTheme: localCustom,
          appliedTheme: {
            id: "user/violet",
            savedAt: Date.now() - (kind === "expired" ? 31 * 24 * 60 * 60 * 1000 : 0),
            profileId: "viewer",
            mode: kind === "single-mode" ? "dark" : undefined,
            palette: {
              light: {
                ...tokens,
                bg: kind === "unsafe-palette" ? "url(https://example.test/private)" : "#ffeecc",
              },
              dark: tokens,
            },
          },
        }),
      );
    },
  });
  try {
    const eligible = !["wrong-selection", "unsafe-palette", "expired"].includes(kind);
    expect(page.window.document.documentElement.dataset.theme).toBe(
      eligible ? (kind === "single-mode" ? "custom" : "custom-light") : "light",
    );
    const style = page.window.document.getElementById("openclaw-custom-theme");
    if (eligible) {
      expect(style?.textContent).toContain("--bg: #ffeecc;");
    } else {
      expect(style).toBeNull();
    }
    expect(JSON.parse(page.window.localStorage.getItem(settingsKey)!).customTheme).toEqual(
      localCustom,
    );
  } finally {
    page.window.close();
  }
});

it.each(["page", "remembered", "native", "native-port", "remote", "approval", "native-missing"])(
  "uses the active Gateway's first-paint appearance: %s",
  (kind) => {
    const other = "wss://destination.example.test";
    const pageBound = kind === "page" || kind === "remote" || kind === "approval";
    const html =
      kind === "remote"
        ? themeHtml.replace(
            '<html lang="en">',
            '<html lang="en" data-openclaw-remote-ingress="true">',
          )
        : themeHtml;
    const page = new JSDOM(html, {
      url:
        "https://gateway.example" +
        (kind === "approval" ? "/approve/synthetic-request" : "/settings/appearance") +
        (kind === "native-port" ? "#nativeControlAuth=" + encodeURIComponent(other) : ""),
      runScripts: "dangerously",
      beforeParse(window) {
        const save = (gatewayUrl: string, bg: string) =>
          window.localStorage.setItem(
            "openclaw.control.settings.v1:" + gatewayUrl,
            JSON.stringify({
              gatewayUrl,
              theme: "custom",
              themeMode: "light",
              customTheme: { ...localCustom, light: { ...tokens, bg }, dark: { ...tokens, bg } },
            }),
          );
        if (kind === "page") save(other, "#ddeeff");
        save(scope, "#ffeecc");
        if (kind !== "page" && kind !== "native-missing") save(other, "#ddeeff");
        if (kind !== "page") {
          window.localStorage.setItem(
            "openclaw.control.currentGateway.v1:" + scope,
            kind === "remembered" || pageBound ? other : scope,
          );
        }
        if (kind === "native" || kind === "native-missing") {
          Reflect.set(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__", {
            gatewayUrl: other,
            token: null,
          });
        }
      },
    });
    try {
      const style = page.window.document.getElementById("openclaw-custom-theme");
      expect(page.window.document.documentElement.dataset.theme).toBe(
        kind === "native-missing" ? "light" : "custom-light",
      );
      if (kind === "native-missing") {
        expect(style).toBeNull();
      } else {
        expect(style?.textContent).toContain(pageBound ? "--bg: #ffeecc;" : "--bg: #ddeeff;");
      }
    } finally {
      page.window.close();
    }
  },
);
