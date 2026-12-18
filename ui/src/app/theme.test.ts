// @vitest-environment node
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createThemePaletteFixture } from "../../../test/helpers/theme-fixture.ts";
import { inlineControlUiDocumentTheme } from "../../config/control-ui-document-theme.ts";
import { makeBootRecord } from "./bootstrap.test-support.ts";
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
const tokens = normalizeThemePalette("light", createThemePaletteFixture({ background: "#ffeecc" }));
const localCustom = {
  sourceUrl: "https://tweakcn.com/editor/theme/local-custom",
  themeId: "local-custom",
  label: "Local custom",
  importedAt: "2026-12-01T00:00:00.000Z",
  light: tokens,
  dark: tokens,
};

it.each([
  "paired",
  "token-to-device",
  "device-to-token",
  "wrong-token-to-device",
  "wrong-credential",
  "wrong-selection",
  "unsafe-palette",
  "single-mode",
  "focus",
  "legacy-terminal",
  "empty-token",
  "empty-gateway",
  "same-gateway",
])("restores only an eligible paired-browser palette before first paint: %s", (kind) => {
  const page = new JSDOM(themeHtml, {
    url:
      "https://gateway.example" +
      (kind === "focus"
        ? "/focus/terminal"
        : kind === "legacy-terminal"
          ? "/?view=terminal"
          : "/settings/appearance" +
            (kind === "empty-token"
              ? "?token=ignored#token="
              : kind === "empty-gateway"
                ? "?gatewayUrl=%20"
                : kind === "same-gateway"
                  ? "#gatewayUrl=wss://gateway.example"
                  : "")),
    runScripts: "dangerously",
    beforeParse(window) {
      Reflect.set(window, "TextEncoder", TextEncoder);
      if (kind === "empty-token" || kind === "device-to-token") {
        window.sessionStorage.setItem(`openclaw.control.token.v1:${scope}`, "test-token");
      }
      window.localStorage.setItem(
        settingsKey,
        JSON.stringify({
          theme: kind === "wrong-selection" ? "user/other" : "user/violet",
          themeMode: "light",
          customTheme: localCustom,
        }),
      );
      window.localStorage.setItem(
        "openclaw-device-identity-v1",
        JSON.stringify({
          version: 1,
          deviceId: "00",
          publicKey: "AA",
          privateKey: "AA",
          createdAtMs: 1,
        }),
      );
      window.localStorage.setItem(
        `openclaw.device.auth.v1:${scope}`,
        JSON.stringify({
          version: 1,
          deviceId: "00",
          tokens: {
            operator: {
              token:
                kind === "wrong-credential" || kind === "wrong-token-to-device"
                  ? "changed-token"
                  : "test-token",
              role: "operator",
              scopes: ["operator.read"],
              updatedAtMs: 1,
            },
          },
        }),
      );
      window.localStorage.setItem(
        `openclaw.control.bootRecord.v1:${scope}`,
        JSON.stringify(
          makeBootRecord(scope, {
            authMethod:
              kind === "empty-token" || kind.endsWith("token-to-device") ? "token" : "device-token",
            recoveryScope: "account-a",
            themeCredential:
              kind.endsWith("token-to-device") || kind === "device-to-token"
                ? "9d17676d"
                : undefined,
            profileId: "viewer",
            theme: {
              id: "user/violet",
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
        ),
      );
    },
  });
  try {
    const eligible = [
      "paired",
      "token-to-device",
      "device-to-token",
      "single-mode",
      "empty-token",
      "empty-gateway",
      "same-gateway",
    ].includes(kind);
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

it("uses the selected gateway's local custom palette, not storage insertion order", () => {
  const page = new JSDOM(themeHtml, {
    url: "https://gateway.example/settings/appearance",
    runScripts: "dangerously",
    beforeParse(window) {
      window.localStorage.setItem(
        "openclaw.control.settings.v1:wss://other.example",
        JSON.stringify({ theme: "rose", themeMode: "dark" }),
      );
      window.localStorage.setItem(
        settingsKey,
        JSON.stringify({ theme: "custom", themeMode: "light", customTheme: localCustom }),
      );
    },
  });
  try {
    expect(page.window.document.documentElement.dataset.theme).toBe("custom-light");
    expect(page.window.document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #ffeecc;",
    );
  } finally {
    page.window.close();
  }
});
