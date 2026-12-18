// @vitest-environment node
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  createThemeDefinitionFixture,
  createThemePaletteFixture,
} from "../../../test/helpers/theme-fixture.ts";
import { inlineControlUiDocumentTheme } from "../../config/control-ui-document-theme.ts";
import { normalizeControlUiBuildInfo } from "../build-info-normalizers.ts";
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
])("keeps %s first-paint names and palette URLs in both modes", async (theme, dark, light) => {
  const html = themeHtml;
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
        theme === "claw" ? [] : [`/themes/${theme}.css`],
      );
    } finally {
      page.window.close();
    }
  }
});

const palette = createThemePaletteFixture({ background: "#221133" });
const definition = createThemeDefinitionFixture({ dark: palette, light: palette });
const selectedTheme = {
  theme: {
    id: "user/violet",
    name: "Violet",
    description: "Synthetic violet",
    source: "user",
    modes: ["light", "dark"],
  },
  current: { id: "user/violet", mode: "light", scope: "profile", overrides: { id: "user/violet" } },
  definition,
};
const scope = "wss://gateway.example";
const settingsKey = `openclaw.control.settings.v1:${scope}`;
const profileScope = `${scope}:profile:viewer`;
const localCustom = {
  themeId: "violet",
  label: "Violet",
  sourceUrl: "https://example.test/violet",
  importedAt: "2026-01-01",
  light: normalizeThemePalette("light", palette, undefined),
  dark: normalizeThemePalette("dark", palette, undefined),
};

it.each([undefined, "wss://remote.example.test/control"])(
  "uses the app's development gateway and palette path before first paint: %s",
  async (target) => {
    vi.stubEnv("OPENCLAW_UI_DEV_GATEWAY_URL", target ?? "");
    const { default: createConfig } = await import("../../vite.config.ts");
    try {
      const config = createConfig({
        command: "serve",
        buildInfo: normalizeControlUiBuildInfo(undefined),
      });
      const plugin = config.plugins?.find(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          "name" in entry &&
          entry.name === "control-ui-document-theme",
      );
      if (
        !plugin ||
        typeof plugin !== "object" ||
        !("transformIndexHtml" in plugin) ||
        typeof plugin.transformIndexHtml !== "object"
      ) {
        throw new Error("The development document theme transform is missing");
      }
      const html = await plugin.transformIndexHtml.handler(
        await readFile(new URL("../../index.html", import.meta.url), "utf8"),
        { path: "/settings/appearance", filename: "ui/index.html" },
      );
      if (typeof html !== "string") {
        throw new Error("The development document theme transform did not return HTML");
      }
      const page = new JSDOM(html, {
        url: "http://localhost:5173/settings/appearance",
        runScripts: "dangerously",
        beforeParse(window) {
          window.localStorage.setItem(
            `openclaw.control.settings.v1:${target ?? "ws://localhost:18789"}`,
            JSON.stringify({ theme: "rose", themeMode: "light" }),
          );
        },
      });
      try {
        expect(page.window.document.documentElement.dataset.theme).toBe("rose-light");
        const paletteLink = page.window.document.getElementById("openclaw-theme-palette-rose");
        expect(paletteLink?.getAttribute("href")).toBe(
          target
            ? `/__openclaw_dev_gateway__/${encodeURIComponent(target)}/control/themes/rose.css`
            : "/themes/rose.css",
        );
      } finally {
        page.window.close();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each([
  { name: "profile dynamic theme", local: { theme: "claw" }, expected: "custom-light" },
  {
    name: "page-bound approval with another gateway selected",
    local: { theme: "claw" },
    pathname: "/approve/synthetic-request",
    otherGateway: true,
    expected: "custom-light",
  },
  {
    name: "pending selection",
    local: { theme: "claw" },
    pending: { theme: "rose" },
    expected: "rose-light",
  },
  { name: "pending reset", local: { theme: "rose" }, pending: { theme: null }, expected: "light" },
  {
    name: "retained local selection",
    local: { theme: "claw" },
    retained: { theme: { state: "pending", value: "rose" } },
    expected: "rose-light",
  },
  {
    name: "superseded retained selection",
    local: { theme: "rose" },
    retained: { theme: { state: "confirmed", value: "rose" } },
    previous: { theme: "knot" },
    expected: "custom-light",
  },
  {
    name: "unsent dynamic selection",
    local: { theme: "user/unsent" },
    pending: { theme: "user/unsent" },
    expected: "light",
  },
])(
  "uses shared reconciliation before first paint: $name",
  ({ local, pending, retained, previous, pathname, otherGateway, expected }) => {
    const config = {
      basePath: "",
      preferences: {
        profileId: "viewer",
        entries: { "ui.theme": "user/violet", "ui.themeMode": "light" },
        theme: selectedTheme,
      },
    };
    const html = themeHtml.replace(
      '<html lang="en">',
      `<html lang="en" data-openclaw-bootstrap-config='${JSON.stringify(config)}'>`,
    );
    const page = new JSDOM(html, {
      url: `https://gateway.example${pathname ?? "/"}`,
      runScripts: "dangerously",
      beforeParse(window) {
        window.matchMedia = () => ({ matches: false }) as MediaQueryList;
        window.localStorage.setItem(settingsKey, JSON.stringify({ ...local, themeMode: "dark" }));
        if (otherGateway) {
          window.localStorage.setItem(
            `openclaw.control.currentGateway.v1:${scope}`,
            "wss://other.example",
          );
          window.localStorage.setItem(
            "openclaw.control.settings.v1:wss://other.example",
            JSON.stringify({ theme: "rose", themeMode: "dark" }),
          );
        }
        if (pending) {
          window.localStorage.setItem(
            `openclaw.control.serverPrefs.pending.v1:${profileScope}`,
            JSON.stringify(pending),
          );
        }
        if (retained) {
          window.localStorage.setItem(
            `openclaw.control.serverPrefs.retained-local.v1:${profileScope}`,
            JSON.stringify(retained),
          );
        }
        if (previous) {
          window.localStorage.setItem(
            `openclaw.control.serverPrefs.v1:${profileScope}`,
            JSON.stringify(previous),
          );
        }
      },
    });
    try {
      expect(page.window.document.documentElement.dataset.theme).toBe(expected);
      if (expected === "custom-light") {
        expect(page.window.document.getElementById("openclaw-custom-theme")?.textContent).toContain(
          "--bg: #221133;",
        );
      }
      expect(JSON.parse(page.window.localStorage.getItem(settingsKey)!)).toMatchObject(local);
    } finally {
      page.window.close();
    }
  },
);

it("uses the selected gateway storage key and persisted custom palette, not insertion order", () => {
  const page = new JSDOM(themeHtml, {
    url: "https://gateway.example/",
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
      "--bg: #221133;",
    );
  } finally {
    page.window.close();
  }
});

it.each(["bearer", "selected-gateway", "native", "native-password", "native-port"])(
  "does not adopt document profile preferences for %s",
  (kind) => {
    const config = {
      basePath: "",
      preferences: {
        profileId: "viewer",
        entries: { "ui.theme": "user/violet", "ui.themeMode": "light" },
        theme: selectedTheme,
      },
    };
    const html = themeHtml.replace(
      '<html lang="en">',
      `<html lang="en" data-openclaw-bootstrap-config='${JSON.stringify(config)}'>`,
    );
    const page = new JSDOM(html, {
      url: "https://gateway.example/",
      runScripts: "dangerously",
      beforeParse(window) {
        window.localStorage.setItem(
          settingsKey,
          JSON.stringify({ theme: "rose", themeMode: "dark" }),
        );
        if (kind === "bearer") {
          window.sessionStorage.setItem(`openclaw.control.token.v1:${scope}`, "synthetic-bearer");
        }
        if (kind === "selected-gateway") {
          window.localStorage.setItem(
            `openclaw.control.currentGateway.v1:${scope}`,
            "wss://other.example",
          );
          window.localStorage.setItem(
            "openclaw.control.settings.v1:wss://other.example",
            JSON.stringify({ theme: "rose", themeMode: "dark" }),
          );
        }
        if (kind === "native" || kind === "native-password") {
          Reflect.set(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__", {
            gatewayUrl: scope,
            token: null,
            ...(kind === "native-password"
              ? { password: "synthetic-password" }
              : {
                  client: {
                    id: "openclaw-ios",
                    mode: "ui",
                    platform: "iOS",
                    deviceFamily: "phone",
                    scopes: ["operator.read"],
                  },
                }),
          });
        }
        if (kind === "native-port") {
          window.location.hash = `nativeControlAuth=${encodeURIComponent(scope)}`;
        }
      },
    });
    try {
      expect(page.window.document.documentElement.dataset.theme).toBe("rose");
    } finally {
      page.window.close();
    }
  },
);

it.each([
  "settings",
  "serverPrefs",
  "serverPrefs.pending",
  "serverPrefs.retained-local",
  "native-same-target",
  "native-ios",
])("keeps document-start identity and selection through storage reads: %s", (kind) => {
  const config = {
    basePath: "",
    preferences: {
      profileId: "viewer",
      entries: { "ui.theme": "user/violet", "ui.themeMode": "light" },
      theme: selectedTheme,
    },
  };
  const page = new JSDOM(
    themeHtml.replace(
      '<html lang="en">',
      `<html lang="en" data-openclaw-bootstrap-config='${JSON.stringify(config)}'>`,
    ),
    {
      url: "https://gateway.example/",
      runScripts: "dangerously",
      beforeParse(window) {
        window.matchMedia = () => ({ matches: true }) as MediaQueryList;
        window.localStorage.setItem(
          settingsKey,
          JSON.stringify({ theme: "rose", themeMode: "dark" }),
        );
        if (kind === "native-same-target") {
          window.sessionStorage.setItem(
            `openclaw.control.token.v1:${scope}`,
            "stale-browser-token",
          );
          Reflect.set(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__", {
            gatewayUrl: scope,
            token: null,
          });
        }
        if (kind === "native-ios") {
          Reflect.set(window, "__OPENCLAW_NATIVE_EMBED__", {
            platform: "ios",
            formFactor: "phone",
          });
        }
        const getItem = window.localStorage.getItem.bind(window.localStorage);
        const getSessionItem = window.sessionStorage.getItem.bind(window.sessionStorage);
        Object.defineProperty(Object.getPrototypeOf(window.localStorage), "getItem", {
          value(this: Storage, key: string) {
            if (
              this === window.localStorage &&
              (kind === "native-ios" || key.startsWith(`openclaw.control.${kind}.v1:`))
            ) {
              throw new Error("Storage unavailable");
            }
            return this === window.sessionStorage ? getSessionItem(key) : getItem(key);
          },
        });
      },
    },
  );
  try {
    expect(page.window.document.documentElement.dataset.theme).toBe(
      kind === "native-ios" ? "light" : "custom-light",
    );
    if (kind !== "native-ios") {
      expect(page.window.document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        "--bg: #221133;",
      );
    } else {
      expect(
        page.window.document.getElementById("openclaw-theme-palette-native-ios"),
      ).not.toBeNull();
    }
  } finally {
    page.window.close();
  }
});

it.each([
  "paired",
  "wrong-credential",
  "expired",
  "wrong-selection",
  "unsafe-palette",
  "other-profile",
  "document",
  "removed",
])("restores only an eligible paired-browser palette before first paint: %s", (kind) => {
  const projected = kind === "other-profile" || kind === "document" || kind === "removed";
  const html = projected
    ? themeHtml.replace(
        '<html lang="en">',
        `<html lang="en" data-openclaw-bootstrap-config='${JSON.stringify({
          basePath: "",
          preferences: {
            profileId: kind === "other-profile" ? "another-viewer" : "viewer",
            entries: { "ui.theme": "user/violet", "ui.themeMode": "light" },
            ...(kind === "document" ? { theme: selectedTheme } : {}),
          },
        })}'>`,
      )
    : themeHtml;
  const page = new JSDOM(html, {
    url: "https://gateway.example/settings/appearance",
    runScripts: "dangerously",
    beforeParse(window) {
      Reflect.set(window, "TextEncoder", TextEncoder);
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
        "openclaw.device.auth.v1:wss://gateway.example",
        JSON.stringify({
          version: 1,
          deviceId: "00",
          tokens: {
            operator: {
              token: kind === "wrong-credential" ? "changed-token" : "test-token",
              role: "operator",
              scopes: ["operator.read"],
              updatedAtMs: 1,
            },
          },
        }),
      );
      window.localStorage.setItem(
        "openclaw.control.bootRecord.v1:wss://gateway.example",
        JSON.stringify(
          makeBootRecord("wss://gateway.example", {
            authMethod: "device-token",
            profileId: "viewer",
            savedAt: kind === "expired" ? 0 : Date.now(),
            theme: {
              id: "user/violet",
              palette: {
                light: {
                  ...localCustom.light,
                  bg: kind === "unsafe-palette" ? "url(https://example.test/private)" : "#ffeecc",
                },
                dark: localCustom.dark,
              },
            },
          }),
        ),
      );
    },
  });
  try {
    const expected = kind === "paired" || kind === "document" ? "custom-light" : "light";
    expect(page.window.document.documentElement.dataset.theme).toBe(expected);
    if (expected === "custom-light") {
      expect(page.window.document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        kind === "document" ? "--bg: #221133;" : "--bg: #ffeecc;",
      );
    }
    expect(JSON.parse(page.window.localStorage.getItem(settingsKey)!).customTheme).toEqual(
      localCustom,
    );
  } finally {
    page.window.close();
  }
});
