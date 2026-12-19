import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  ThemesGetResult,
  ThemesListResult,
} from "../../../packages/gateway-protocol/src/schema/themes.ts";
import type { UsersSelfResult } from "../../../packages/gateway-protocol/src/schema/users.ts";
import {
  BUILTIN_THEMES,
  resolveThemeBranding,
  type ThemeDescriptor,
} from "../../../packages/gateway-protocol/src/theme.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  createThemeDefinitionFixture,
  createThemePaletteFixture,
} from "../../../test/helpers/theme-fixture.js";
import { stubImageDecodeFailure } from "../test-helpers/stub-image-decode.ts";
import { createApplicationTheme } from "./bootstrap-theme.ts";
import { initializeControlUiDocumentHead } from "./control-ui-document-head.ts";
import { applyControlUiOperatorSeamColor } from "./control-ui-presentation.ts";
import {
  createGatewayEvent,
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
} from "./gateway-store.test-support.ts";
import { loadSettings, patchSettings, saveSettings, settingsKeyForGateway } from "./settings.ts";
import { currentThemeBranding, setCurrentThemeBranding } from "./theme-branding.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

const descriptor: ThemeDescriptor = {
  id: "space-pack/xenovessel",
  name: "Xenovessel",
  description: "Alien indigo surfaces with lime controls and monospace typography.",
  source: "plugin",
  modes: ["dark"],
  pluginId: "space-pack",
};
const definition = createThemeDefinitionFixture({
  name: descriptor.name,
  description: descriptor.description,
  dark: createThemePaletteFixture({ background: "#111122" }),
});

function selfProfile(id: string): UsersSelfResult {
  return {
    profile: {
      id,
      displayName: null,
      emails: [],
      avatarMime: null,
      hasAvatar: false,
      githubIdentity: null,
      mergedInto: null,
      createdAt: 1,
      updatedAt: 2,
    },
  };
}

function catalog(themeDefinition = definition): ThemesListResult {
  return {
    themes: [...BUILTIN_THEMES, descriptor],
    theme: descriptor,
    definition: themeDefinition,
    current: {
      id: descriptor.id,
      mode: "system",
      scope: "profile",
      overrides: { id: descriptor.id },
    },
  };
}

function builtinCatalog(themes: readonly ThemeDescriptor[] = [descriptor]): ThemesListResult {
  return {
    themes: [...BUILTIN_THEMES, ...themes],
    theme: expectDefined(BUILTIN_THEMES[0], "default built-in theme"),
    current: { id: "claw", mode: "system", scope: "profile", overrides: {} },
  };
}

beforeEach(async (testContext) => {
  stubImageDecodeFailure();
  const existingFontLinks = new Set(document.querySelectorAll('link[id^="openclaw-typeface-"]'));
  testContext.onTestFinished(() => {
    for (const link of document.querySelectorAll('link[id^="openclaw-typeface-"]')) {
      if (!existingFontLinks.has(link)) {
        link.remove();
      }
    }
  });
  localStorage.clear();
  sessionStorage.clear();
  patchSettings({ theme: descriptor.id, themeMode: "light" });
  if (!globalThis.CSS?.supports) {
    vi.stubGlobal("CSS", {
      ...globalThis.CSS,
      supports(_property: string, value?: string) {
        const style = document.createElement("span").style;
        style.color = value ?? "";
        return Boolean(style.color);
      },
    });
  }
  const html = await readFile(path.resolve(here, "../../index.html"), "utf8");
  const script = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/u)?.[1];
  window.eval(expectDefined(script, "inline boot script"));
  const stylesheet = document.createElement("link");
  stylesheet.id = "openclaw-boot-styles";
  document.head.append(stylesheet);
  stylesheet.dispatchEvent(new Event("load"));
  stylesheet.remove();
});
afterEach(() => {
  window["__OPENCLAW_THEME_CACHE__"]?.clear();
  delete window["__OPENCLAW_THEME_CACHE__"];
  localStorage.clear();
  document.getElementById("openclaw-custom-theme")?.remove();
  document.documentElement.removeAttribute("style");
  vi.unstubAllGlobals();
});

it.each([
  ["knot", "dark", "claw", "claw", "claw", true],
  ["knot", "light", "claw", "claw", "claw", true],
  ["crt", "dark", "none", "mark", "dots", false],
  ["crt", "light", "none", "mark", "dots", false],
  ["phosphor", "dark", "none", "mark", "dots", false],
  ["phosphor", "light", "none", "mark", "dots", false],
] as const)(
  "resolves %s branding before loading its %s palette",
  (id, themeMode, mascot, brandIcon, workingIndicator, lobsterdex) => {
    patchSettings({ theme: id, themeMode });
    setCurrentThemeBranding(resolveThemeBranding({ mascot: "none", critters: [] }));
    const { gateway } = createGatewayStoreTestStore();
    const theme = createApplicationTheme(loadSettings(), gateway);
    try {
      expect(theme.branding).toEqual({
        mascot,
        brandName: "OpenClaw",
        brandIcon,
        workingIndicator,
        lobsterdex,
        communityLinks: true,
        workingPhrases: undefined,
        critters: [],
        avatarHat: undefined,
      });
      expect(currentThemeBranding()).toEqual(theme.branding);
      const palette = expectDefined(
        document.getElementById(`openclaw-theme-palette-${id}`),
        "built-in theme palette",
      );
      palette.dispatchEvent(new Event("load"));
      expect(document.documentElement.dataset).toMatchObject({ themeId: id, themeMode });
    } finally {
      theme.dispose();
      document.getElementById(`openclaw-theme-palette-${id}`)?.remove();
    }
  },
);

it("applies routed profile updates and plugin hot reloads, restoring an unavailable selection", async () => {
  const { gateway, current, clients } = createGatewayStoreTestStore();
  const favicon = document.createElement("link");
  favicon.id = "openclaw-favicon-svg";
  favicon.rel = "icon";
  favicon.type = "image/svg+xml";
  favicon.setAttribute("href", "/favicon.svg");
  document.head.append(favicon);
  initializeControlUiDocumentHead();
  const applicationTheme = createApplicationTheme(loadSettings(), gateway);
  expect(document.documentElement.dataset.themeId).toBe("claw");
  gateway.start();
  let response = catalog();
  current().request.mockImplementation(async (method) => {
    if (method === "themes.list") {
      return response;
    }
    if (method === "plugins.uiDescriptors") {
      return { ok: true, generation: 1, descriptors: [], methods: [] };
    }
    throw new Error(`Unexpected request ${method}`);
  });
  current().testOptions.onHello?.({
    ...GATEWAY_STORE_TEST_HELLO,
    snapshot: {
      presence: [{ ts: 0, instanceId: current().instanceId, user: { id: "profile-alias" } }],
    },
  });
  try {
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(descriptor.id));
    expect(document.documentElement.dataset.themeMode).toBe("dark");
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #111122;",
    );
    expect(applicationTheme.catalog?.themes).toContainEqual(descriptor);
    const cacheKey = settingsKeyForGateway(applicationTheme.settings.gatewayUrl) + ":palette";
    expect(JSON.parse(localStorage.getItem(cacheKey) ?? "null")).toMatchObject({
      theme: descriptor.id,
      fixedMode: "dark",
      dark: { "--bg": "#111122" },
      colors: { "--bg": "#111122" },
    });
    expect(applicationTheme.branding.mascot).toBe("claw");

    response = catalog({
      ...definition,
      mascot: "none",
      workingPhrases: ["Building", "Compiling"],
      critters: ["penguin", "fedora"],
      avatarHat: "fedora",
      dark: createThemePaletteFixture({ background: "#221133" }),
    });
    current().testOptions.onEvent?.(
      createGatewayEvent("users.prefs.changed", {
        profileId: "canonical-profile",
        keys: ["ui.theme"],
      }),
    );
    await vi.waitFor(() =>
      expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        "--bg: #221133;",
      ),
    );
    expect(applicationTheme.branding).toEqual({
      ...resolveThemeBranding({ mascot: "none" }),
      mascot: "none",
      workingPhrases: ["Building", "Compiling"],
      critters: ["penguin", "fedora"],
      avatarHat: "fedora",
    });
    expect(document.documentElement.dataset.themeMascot).toBe("none");
    expect(document.documentElement.dataset.themeAvatarHat).toBe("fedora");
    await vi.dynamicImportSettled();
    expect(decodeURIComponent(favicon.href)).toContain("<rect");

    const artwork = {
      icons: {
        compass: { url: "/__openclaw__/plugin-theme-art/space-pack/xenovessel/icon/compass?v=1" },
      },
      hats: {
        beret: { url: "/__openclaw__/plugin-theme-art/space-pack/xenovessel/hat/beret?v=1" },
      },
      critters: {
        ferris: {
          url: "/__openclaw__/plugin-theme-art/space-pack/xenovessel/critter/ferris?v=1",
          crossMs: 5000,
        },
      },
    };
    response = catalog({
      ...definition,
      mascot: "none",
      avatarHat: "beret",
      brandName: "Northstar",
      brandIcon: "compass",
      workingIndicator: "brand",
      lobsterdex: false,
      communityLinks: false,
      critters: ["ferris"],
      workingPhrases: [],
      dark: createThemePaletteFixture({ background: "#332244" }),
    });
    response.theme = { ...descriptor, artwork };
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 1 }));
    await vi.waitFor(() =>
      expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        "--bg: #332244;",
      ),
    );
    expect(applicationTheme.branding.artwork).toEqual(artwork);
    expect(applicationTheme.branding).toMatchObject({
      brandName: "Northstar",
      brandIcon: "compass",
      workingIndicator: "brand",
      lobsterdex: false,
      communityLinks: false,
    });
    expect(currentThemeBranding().artwork).toEqual(artwork);
    expect(currentThemeBranding().avatarHat).toBe("beret");
    expect(currentThemeBranding().critters).toEqual(["ferris"]);

    response = {
      themes: [...BUILTIN_THEMES],
      theme: expectDefined(BUILTIN_THEMES[0], "default built-in theme"),
      current: { ...response.current, id: "claw", requestedId: descriptor.id },
    };
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 2 }));
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe("claw"));
    expect(applicationTheme.settings.theme).toBe(descriptor.id);
    expect(applicationTheme.catalog?.unavailableId).toBe(descriptor.id);
    expect(localStorage.getItem(cacheKey)).toBeNull();
    expect(document.getElementById("openclaw-cached-palette")).toBeNull();
    expect(applicationTheme.branding.mascot).toBe("claw");
    expect(document.documentElement.dataset.themeMascot).toBe("claw");
    expect(document.documentElement.dataset.themeAvatarHat).toBeUndefined();
    await vi.dynamicImportSettled();
    expect(favicon.getAttribute("href")).toBe("/favicon.svg");

    response = catalog();
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 3 }));
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(descriptor.id));
    expect(localStorage.getItem(cacheKey)).not.toBeNull();
    response = builtinCatalog([]);
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 4 }));
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe("claw"));
    expect(applicationTheme.settings.theme).toBe(descriptor.id);
    expect(applicationTheme.catalog?.unavailableId).toBeUndefined();
    expect(localStorage.getItem(cacheKey)).toBeNull();
    response = catalog();
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 5 }));
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(descriptor.id));
    expect(clients).toHaveLength(1);
    expect(current().stopped).toBe(0);
    const origin = applicationTheme.settings.gatewayUrl;
    const original = localStorage.getItem(cacheKey);
    const destination = "wss://destination.example.test";
    const destinationKey = settingsKeyForGateway(destination) + ":palette";
    saveSettings({ ...loadSettings(), gatewayUrl: destination });
    const colors = { "--bg": "#331144", "--text": "#eeeeee" };
    const destinationPalette = JSON.stringify({
      theme: descriptor.id,
      fixedMode: "dark",
      resolvedMode: "dark",
      light: colors,
      dark: colors,
      colors,
      savedAt: Date.now(),
    });
    localStorage.setItem(destinationKey, destinationPalette);
    gateway.connect({ gatewayUrl: destination });
    expect(getComputedStyle(document.documentElement).getPropertyValue("--bg")).toBe("#331144");
    expect(current().request).not.toHaveBeenCalled();
    expect(localStorage.getItem(destinationKey)).toBe(destinationPalette);
    expect(localStorage.getItem(cacheKey)).toBe(original);
    gateway.connect({ gatewayUrl: origin });
  } finally {
    applicationTheme.dispose();
    gateway.stop();
    favicon.remove();
    initializeControlUiDocumentHead();
  }
});

it.each([false, true])(
  "retries a failed selected palette only after an explicit catalog retry (cached: %s)",
  async (cached) => {
    const { gateway, current } = createGatewayStoreTestStore();
    const cacheKey = settingsKeyForGateway(loadSettings().gatewayUrl) + ":palette";
    const colors = { "--bg": "#221133", "--text": "#eeeeee" };
    const stored = JSON.stringify({
      theme: descriptor.id,
      fixedMode: "dark",
      resolvedMode: "dark",
      light: colors,
      dark: colors,
      colors,
      savedAt: Date.now(),
    });
    if (cached) {
      localStorage.setItem(cacheKey, stored);
    }
    const applicationTheme = createApplicationTheme(loadSettings(), gateway);
    gateway.start();
    let paletteReads = 0;
    const profile = createDeferred<UsersSelfResult>();
    let response = Promise.resolve(builtinCatalog());
    current().request.mockImplementation(async (method) => {
      if (method === "users.self") {
        return profile.promise;
      }
      if (method === "themes.list") {
        return response;
      }
      if (method === "themes.get") {
        paletteReads += 1;
        if (paletteReads === 1) {
          throw new Error("Theme palette temporarily unavailable");
        }
        return catalog();
      }
      throw new Error(`Unexpected request ${method}`);
    });
    current().testOptions.onHello?.({
      ...GATEWAY_STORE_TEST_HELLO,
      auth: { role: "operator", scopes: ["operator.read"] },
      features: { methods: ["users.self"], events: [] },
    });
    try {
      await vi.waitFor(() =>
        expect(applicationTheme.catalog?.error).toBe("Theme palette temporarily unavailable"),
      );
      expect(document.documentElement.dataset.themeId).toBe(cached ? descriptor.id : "claw");
      patchSettings({ textScale: 110 });
      expect(applicationTheme.resolvedMode).toBe(cached ? "dark" : "light");
      expect(localStorage.getItem(cacheKey)).toBe(cached ? stored : null);
      expect(paletteReads).toBe(1);

      expectDefined(applicationTheme.retryCatalog, "theme catalog retry")();
      await vi.waitFor(() =>
        expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
          "--bg: #111122;",
        ),
      );
      expect(document.documentElement.dataset.themeId).toBe(descriptor.id);
      expect(applicationTheme.catalog?.error).toBeNull();
      expect(paletteReads).toBe(2);
      const applied = localStorage.getItem(cacheKey);
      const revalidation = createDeferred<ThemesListResult>();
      response = revalidation.promise;
      const self = gateway.loadSelfProfile();
      profile.resolve(selfProfile("viewer"));
      expect((await self)?.id).toBe("viewer");
      revalidation.reject(new Error("Catalog revalidation temporarily unavailable"));
      await vi.waitFor(() => expect(applicationTheme.catalog?.error).toBeTruthy());
      expect(getComputedStyle(document.documentElement).getPropertyValue("--bg")).toBe("#111122");
      expect(localStorage.getItem(cacheKey)).toBe(applied);
    } finally {
      applicationTheme.dispose();
      gateway.stop();
    }
  },
);

it("reports an unavailable preview without replacing the newly selected palette", async () => {
  const replacement: ThemeDescriptor = {
    ...descriptor,
    id: "space-pack/afterglow",
    name: "Afterglow",
  };
  const replacementDefinition = createThemeDefinitionFixture({
    name: replacement.name,
    description: replacement.description,
    dark: createThemePaletteFixture({ background: "#332211" }),
  });
  const selected = builtinCatalog([descriptor, replacement]);
  const retired = createDeferred<ThemesGetResult>();
  const { gateway, current } = createGatewayStoreTestStore();
  const applicationTheme = createApplicationTheme(loadSettings(), gateway);
  gateway.start();
  let paletteReads = 0;
  current().request.mockImplementation((method, params) => {
    if (method === "themes.list") {
      return Promise.resolve(selected);
    }
    if (method === "themes.get") {
      paletteReads += 1;
      if (paletteReads === 1) {
        expect(params).toEqual({ id: descriptor.id });
        return retired.promise;
      }
      expect(params).toEqual({ id: replacement.id });
      return Promise.resolve({
        current: selected.current,
        theme: replacement,
        definition: replacementDefinition,
      } satisfies ThemesGetResult);
    }
    return Promise.reject(new Error(`Unexpected request ${method}`));
  });
  current().testOptions.onHello?.({
    ...GATEWAY_STORE_TEST_HELLO,
    auth: { role: "operator", scopes: ["operator.read"] },
    snapshot: {
      presence: [{ ts: 0, instanceId: current().instanceId, user: { id: "read-only" } }],
    },
  });
  try {
    await vi.waitFor(() =>
      expect(current().request).toHaveBeenCalledWith("themes.get", { id: descriptor.id }),
    );
    patchSettings({ theme: replacement.id });
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(replacement.id));
    expect(applicationTheme.settings.theme).toBe(replacement.id);
    let currentReadSettled = false;
    void applicationTheme.catalog?.read?.result.then(() => {
      currentReadSettled = true;
    });
    await vi.waitFor(() => expect(currentReadSettled).toBe(true));
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #332211;",
    );

    retired.reject(new Error("Previous palette is unavailable"));
    await retired.promise.catch(() => undefined);
    expect(document.documentElement.dataset.themeId).toBe(replacement.id);
    expect(applicationTheme.catalog?.error).toBe("Previous palette is unavailable");
    expect(paletteReads).toBe(2);
  } finally {
    applicationTheme.dispose();
    gateway.stop();
  }
});

it("keeps a local palette selected during catalog refresh and reloads later versions", async () => {
  patchSettings({ theme: "claw" });
  const response = builtinCatalog();
  const refreshing = createDeferred<ThemesListResult>();
  const { gateway, current } = createGatewayStoreTestStore();
  const applicationTheme = createApplicationTheme(loadSettings(), gateway);
  gateway.start();
  let lists = 0;
  let palette = definition;
  let paletteResponse: Promise<ThemesGetResult> | undefined;
  let paletteReads = 0;
  current().request.mockImplementation((method) => {
    if (method === "themes.list") {
      lists += 1;
      return lists === 2 ? refreshing.promise : Promise.resolve(response);
    }
    if (method === "themes.get") {
      paletteReads += 1;
      return paletteResponse ?? Promise.resolve({ ...catalog(palette), current: response.current });
    }
    if (method === "plugins.uiDescriptors") {
      return Promise.resolve({ ok: true, generation: 1, descriptors: [], methods: [] });
    }
    return Promise.reject(new Error(`Unexpected request ${method}`));
  });
  current().testOptions.onHello?.({ ...GATEWAY_STORE_TEST_HELLO });
  try {
    await vi.waitFor(() => expect(applicationTheme.catalog?.themes).toContainEqual(descriptor));
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 1 }));
    await vi.waitFor(() => expect(lists).toBe(2));
    patchSettings({ theme: descriptor.id });
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(descriptor.id));

    refreshing.resolve(response);
    await refreshing.promise;
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(descriptor.id));
    expect(applicationTheme.settings.theme).toBe(descriptor.id);

    palette = createThemeDefinitionFixture({
      dark: createThemePaletteFixture({ background: "#442244" }),
    });
    const delayed = createDeferred<ThemesGetResult>();
    paletteResponse = delayed.promise;
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 2 }));
    await vi.waitFor(() => expect(paletteReads).toBe(3));
    expect(document.documentElement.dataset.themeId).toBe(descriptor.id);
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #111122;",
    );
    delayed.resolve({ ...catalog(palette), current: response.current });
    await delayed.promise;
    await vi.waitFor(() =>
      expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        "--bg: #442244;",
      ),
    );

    const failed = createDeferred<ThemesGetResult>();
    paletteResponse = failed.promise;
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 3 }));
    await vi.waitFor(() => expect(paletteReads).toBe(4));
    failed.reject(new Error("Palette refresh temporarily failed"));
    await failed.promise.catch(() => undefined);
    expect(document.documentElement.dataset.themeId).toBe(descriptor.id);
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #442244;",
    );
    expect(applicationTheme.catalog?.error).toBe("Palette refresh temporarily failed");
    patchSettings({ textScale: 110 });
    expect(paletteReads).toBe(4);

    paletteResponse = undefined;
    palette = createThemeDefinitionFixture({
      dark: createThemePaletteFixture({ background: "#553355" }),
    });
    expectDefined(applicationTheme.retryCatalog, "theme catalog retry")();
    await vi.waitFor(() =>
      expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        "--bg: #553355;",
      ),
    );
    expect(applicationTheme.catalog?.error).toBeNull();
  } finally {
    applicationTheme.dispose();
    gateway.stop();
  }
});

it.each([
  { boundary: "profile", pending: "catalog" },
  { boundary: "profile", pending: "palette" },
  { boundary: "client", pending: "palette" },
] as const)(
  "discards a late $pending after the requesting $boundary changes",
  async ({ boundary, pending }) => {
    const personal: ThemeDescriptor = {
      id: "user/personal",
      name: "Personal",
      description: "A profile-owned palette.",
      source: "user",
      modes: ["dark"],
    };
    const palette = pending === "palette";
    if (palette) {
      patchSettings({ theme: personal.id });
    }
    const response = builtinCatalog([personal]);
    const retired = createDeferred<ThemesGetResult | ThemesListResult>();
    const { gateway, current } = createGatewayStoreTestStore();
    const applicationTheme = createApplicationTheme(loadSettings(), gateway);
    gateway.start();
    current().request.mockImplementation((method) =>
      method === "users.self"
        ? Promise.resolve(selfProfile("first"))
        : !palette || method === "themes.get"
          ? retired.promise
          : Promise.resolve(response),
    );
    const hello = () => ({
      ...GATEWAY_STORE_TEST_HELLO,
      auth: { role: "operator", scopes: ["operator.read"] },
      snapshot: { presence: [{ ts: 0, instanceId: current().instanceId, user: { id: "first" } }] },
    });
    current().testOptions.onHello?.(hello());
    try {
      await vi.waitFor(() =>
        expect(current().request).toHaveBeenCalledWith(
          palette ? "themes.get" : "themes.list",
          palette ? { id: personal.id } : {},
        ),
      );
      const retiredRead = expectDefined(applicationTheme.catalog?.read, "retired catalog read");
      expect(applicationTheme.catalog?.read).toBe(retiredRead);
      if (boundary === "client") {
        gateway.connect();
      }
      const nextCatalog: ThemesListResult = palette
        ? {
            ...response,
            theme: personal,
            definition: createThemeDefinitionFixture({
              dark: createThemePaletteFixture({ background: "#443355" }),
            }),
            current: { ...response.current, id: personal.id },
          }
        : builtinCatalog([]);
      current().request.mockImplementation(async (method) =>
        method === "users.self"
          ? selfProfile(boundary === "profile" ? "second" : "first")
          : nextCatalog,
      );
      if (boundary === "profile") {
        current().testOptions.onEvent?.(
          createGatewayEvent("sessions.changed", { reason: "profile-identity" }),
        );
      } else {
        current().testOptions.onHello?.(hello());
      }
      if (palette) {
        await vi.waitFor(() =>
          expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
            "--bg: #443355;",
          ),
        );
      } else {
        await vi.waitFor(() => expect(applicationTheme.catalog?.themes).toEqual(BUILTIN_THEMES));
      }
      await expect(retiredRead.result).resolves.toBeUndefined();
      retired.resolve(palette ? { ...response, theme: personal, definition } : catalog());
      await retired.promise;
      if (palette) {
        expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
          "--bg: #443355;",
        );
        expect(applicationTheme.catalog?.error).toBeNull();
      } else {
        expect(document.documentElement.dataset.themeId).toBe("claw");
        expect(applicationTheme.catalog?.themes.some((theme) => theme.id === descriptor.id)).toBe(
          false,
        );
      }
    } finally {
      applicationTheme.dispose();
      gateway.stop();
    }
  },
);

it.each(["Appearance discovery", "profile selection"] as const)(
  "leaves built-in presentation quiet until %s needs the catalog",
  async (trigger) => {
    patchSettings({ theme: "claw" });
    const { gateway, current } = createGatewayStoreTestStore();
    const applicationTheme = createApplicationTheme(loadSettings(), gateway);
    const published = vi.fn();
    const unsubscribe = applicationTheme.subscribe(published);
    gateway.start();
    current().request.mockResolvedValue(catalog());
    current().testOptions.onHello?.({ ...GATEWAY_STORE_TEST_HELLO });
    try {
      await vi.dynamicImportSettled();
      expect(current().request).not.toHaveBeenCalled();
      expect(published).not.toHaveBeenCalled();
      expect(document.documentElement.dataset.themeId).toBe("claw");

      if (trigger === "Appearance discovery") {
        expect(applicationTheme.catalog).toBeUndefined();
        expect(applicationTheme.catalog).toBeUndefined();
      } else {
        patchSettings({ theme: descriptor.id });
      }
      await vi.waitFor(() =>
        expect(current().request).toHaveBeenCalledExactlyOnceWith("themes.list", {}),
      );
      if (trigger === "profile selection") {
        await vi.waitFor(() =>
          expect(document.documentElement.dataset.themeId).toBe(descriptor.id),
        );
      }
      await vi.waitFor(() => expect(applicationTheme.catalog?.themes).toContainEqual(descriptor));
      expect(current().request).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      applicationTheme.dispose();
      gateway.stop();
    }
  },
);

it("preserves startup palette validation errors until Settings can localize them", async () => {
  const { gateway, current } = createGatewayStoreTestStore();
  const applicationTheme = createApplicationTheme(loadSettings(), gateway);
  gateway.start();
  const malformed = createThemeDefinitionFixture({
    light: createThemePaletteFixture({ background: "" }),
  });
  current().request.mockResolvedValue(catalog(malformed));
  current().testOptions.onHello?.({ ...GATEWAY_STORE_TEST_HELLO });
  try {
    await vi.waitFor(() => expect(applicationTheme.catalog?.error).toBeInstanceOf(Error));
    expect(applicationTheme.catalog?.error).toMatchObject({ message: "background" });
  } finally {
    applicationTheme.dispose();
    gateway.stop();
  }
});

it("keeps saved built-in colors when its stylesheet fails", () => {
  patchSettings({ theme: "rose", themeMode: "dark" });
  const settings = loadSettings();
  const settingsKey = settingsKeyForGateway(settings.gatewayUrl);
  const stored = JSON.stringify({
    theme: "rose",
    resolvedMode: "dark",
    savedAt: Date.now(),
    colors: { "--bg": "#221133", "--text": "#eeeeee" },
  });
  localStorage.setItem(settingsKey + ":palette", stored);
  expectDefined(window["__OPENCLAW_THEME_CACHE__"], "inline theme cache").apply(
    settingsKey,
    "rose",
    "dark",
  );
  const { gateway } = createGatewayStoreTestStore({ settings });
  const applicationTheme = createApplicationTheme(settings, gateway);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expectDefined(
      document.getElementById("openclaw-theme-palette-rose"),
      "palette stylesheet",
    ).dispatchEvent(new Event("error"));
    expect(getComputedStyle(document.documentElement).getPropertyValue("--bg")).toBe("#221133");
    expect(document.getElementById("openclaw-cached-palette")).not.toBeNull();
    expect(localStorage.getItem(settingsKey + ":palette")).toBe(stored);
    expect(error).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Theme palette failed to load"));
  } finally {
    applicationTheme.dispose();
    gateway.stop();
    document.getElementById("openclaw-theme-palette-rose")?.remove();
    error.mockRestore();
  }
});

it("captures effective accent provenance after projection without overwriting a newer record", () => {
  patchSettings({ theme: "claw", themeMode: "dark", accent: undefined });
  const root = document.documentElement;
  root.style.setProperty("--bg", "#101020");
  root.style.setProperty("--bg-content", "#101020");
  root.style.setProperty("--text", "#eeeeff");
  applyControlUiOperatorSeamColor("#123456");
  const { gateway } = createGatewayStoreTestStore();
  const applicationTheme = createApplicationTheme(loadSettings(), gateway);
  const key = settingsKeyForGateway(applicationTheme.settings.gatewayUrl) + ":palette";
  const read = () => JSON.parse(localStorage.getItem(key) ?? "null");
  try {
    expect(read()).toMatchObject({
      accentOverride: "#123456",
      colors: { "--accent": "#123456" },
    });
    applyControlUiOperatorSeamColor("#00ff00");
    expect(read()).toMatchObject({
      accentOverride: "#00ff00",
      colors: { "--accent": "#00ff00" },
    });
    patchSettings({ accent: "#fbbf24" });
    applyControlUiOperatorSeamColor("#abcdef");
    expect(read()).toMatchObject({
      accentOverride: "#fbbf24",
      colors: { "--accent": "#fbbf24" },
    });
    patchSettings({ accent: "theme" });
    applyControlUiOperatorSeamColor("#654321");
    expect(read().accentOverride).toBeNull();
    patchSettings({ accent: undefined });
    expect(read()).toMatchObject({
      accentOverride: "#654321",
      colors: { "--accent": "#654321" },
    });
    const newer = JSON.stringify({ ...read(), savedAt: read().savedAt + 1 });
    localStorage.setItem(key, newer);
    applyControlUiOperatorSeamColor("#112233");
    expect(localStorage.getItem(key)).toBe(newer);
  } finally {
    applicationTheme.dispose();
    applyControlUiOperatorSeamColor(undefined);
  }
});
