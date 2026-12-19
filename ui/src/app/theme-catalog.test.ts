/* @vitest-environment jsdom */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { JSDOM } from "jsdom";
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
import {
  createGatewayEvent,
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
} from "./gateway-store.test-support.ts";
import { loadSettings, patchSettings } from "./settings.ts";
import { currentThemeBranding, setCurrentThemeBranding } from "./theme-branding.ts";
import { normalizeThemePalette } from "./theme-palette.ts";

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

beforeEach((testContext) => {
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
});
afterEach(() => {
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
  const { gateway, current, clients } = createGatewayStoreTestStore({ settings: loadSettings() });
  const favicon = document.createElement("link");
  favicon.id = "openclaw-favicon-svg";
  favicon.rel = "icon";
  favicon.type = "image/svg+xml";
  favicon.setAttribute("href", "/favicon.svg");
  document.head.append(favicon);
  initializeControlUiDocumentHead();
  const applicationTheme = createApplicationTheme(loadSettings(), gateway);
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
    expect(applicationTheme.branding.mascot).toBe("claw");
    expect(document.documentElement.dataset.themeMascot).toBe("claw");
    expect(document.documentElement.dataset.themeAvatarHat).toBeUndefined();
    await vi.dynamicImportSettled();
    expect(favicon.getAttribute("href")).toBe("/favicon.svg");

    response = catalog();
    current().testOptions.onEvent?.(createGatewayEvent("plugins.changed", { generation: 3 }));
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(descriptor.id));
    expect(clients).toHaveLength(1);
    expect(current().stopped).toBe(0);
    patchSettings({ theme: "claw" });
    expect(document.documentElement.dataset.themeId).toBe("claw");
    patchSettings({ theme: descriptor.id });
    expect(document.documentElement.dataset.themeId).toBe(descriptor.id);
  } finally {
    applicationTheme.dispose();
    gateway.stop();
    favicon.remove();
    initializeControlUiDocumentHead();
  }
  const entries: Array<[string, string]> = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    const value = key === null ? null : localStorage.getItem(key);
    if (key !== null && value !== null) {
      entries.push([key, value]);
    }
  }
  const html = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      [
        'import { readFile } from "node:fs/promises";',
        'import { inlineControlUiDocumentTheme } from "./ui/config/control-ui-document-theme.ts";',
        'process.stdout.write(await inlineControlUiDocumentTheme(await readFile("ui/index.html", "utf8")));',
      ].join("\n"),
    ],
    {
      cwd: path.basename(process.cwd()) === "ui" ? path.resolve("..") : process.cwd(),
      encoding: "utf8",
    },
  );
  const reload = new JSDOM(html, {
    url: location.href,
    runScripts: "dangerously",
    beforeParse(window) {
      Reflect.set(window, "TextEncoder", TextEncoder);
      for (const [key, value] of entries) {
        window.localStorage.setItem(key, value);
      }
    },
  });
  try {
    expect(reload.window.document.documentElement.dataset.theme).toBe("custom");
    expect(reload.window.document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #111122;",
    );
  } finally {
    reload.window.close();
  }
});

it("retries a failed selected palette only after an explicit catalog retry", async () => {
  const { gateway, current } = createGatewayStoreTestStore();
  const applicationTheme = createApplicationTheme(loadSettings(), gateway);
  gateway.start();
  let paletteReads = 0;
  current().request.mockImplementation(async (method) => {
    if (method === "themes.list") {
      return builtinCatalog();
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
  current().testOptions.onHello?.({ ...GATEWAY_STORE_TEST_HELLO });
  try {
    await vi.waitFor(() =>
      expect(applicationTheme.catalog?.error).toBe("Theme palette temporarily unavailable"),
    );
    expect(document.documentElement.dataset.themeId).toBe("claw");
    patchSettings({ textScale: 110 });
    expect(applicationTheme.resolvedMode).toBe("light");
    expect(paletteReads).toBe(1);

    expectDefined(applicationTheme.retryCatalog, "theme catalog retry")();
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe(descriptor.id));
    expect(applicationTheme.catalog?.error).toBeNull();
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #111122;",
    );
    expect(paletteReads).toBe(2);
  } finally {
    applicationTheme.dispose();
    gateway.stop();
  }
});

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

it("keeps the latest palette while self-profile fails and later resolves", async () => {
  const { gateway, current } = createGatewayStoreTestStore();
  const pending = createDeferred<ThemesListResult>();
  const profile = createDeferred<UsersSelfResult>();
  const live = createDeferred<ThemesGetResult>();
  const palette = normalizeThemePalette(
    "dark",
    expectDefined(definition.dark, "fixture dark palette"),
    undefined,
  );
  const applicationTheme = createApplicationTheme(loadSettings(), gateway, {
    profileId: "viewer",
    savedAt: Date.now(),
    id: descriptor.id,
    mode: "dark",
    palette: { light: palette, dark: palette },
  });
  expect(document.documentElement.dataset.theme).toBe("custom");
  gateway.start();
  let response = pending.promise;
  let selfResponse = profile.promise;
  current().request.mockImplementation((method) =>
    method === "users.self" ? selfResponse : method === "themes.get" ? live.promise : response,
  );
  current().testOptions.onHello?.({
    ...GATEWAY_STORE_TEST_HELLO,
    auth: { role: "operator", scopes: ["operator.read"], recoveryScope: "account-a" },
    features: { methods: ["users.self"], events: [] },
  });
  try {
    const self = gateway.loadSelfProfile();
    await vi.waitFor(() => expect(current().request).toHaveBeenCalledWith("themes.list", {}));
    expect(gateway.snapshot.selfUser).toBeUndefined();
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #111122;",
    );
    const selfFailure = expect(self).rejects.toThrow("terminal self-profile failure");
    profile.reject(new Error("terminal self-profile failure"));
    await selfFailure;
    pending.reject(new Error("catalog temporarily unavailable"));
    await vi.waitFor(() => expect(applicationTheme.catalog?.error).toBeTruthy());
    expect(gateway.snapshot.selfUser).toBeUndefined();
    expect(document.documentElement.dataset.theme).toBe("custom");
    response = Promise.resolve(builtinCatalog());
    expectDefined(applicationTheme.retryCatalog, "theme catalog retry")();
    await vi.waitFor(() =>
      expect(current().request).toHaveBeenCalledWith("themes.get", { id: descriptor.id }),
    );
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #111122;",
    );
    live.resolve({
      current: builtinCatalog().current,
      theme: descriptor,
      definition: { ...definition, dark: createThemePaletteFixture({ background: "#223344" }) },
    });
    await vi.waitFor(() =>
      expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        "--bg: #223344;",
      ),
    );
    const revalidation = createDeferred<ThemesListResult>();
    response = revalidation.promise;
    selfResponse = Promise.resolve(selfProfile("viewer"));
    await gateway.loadSelfProfile();
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #223344;",
    );
    revalidation.reject(new Error("catalog revalidation unavailable"));
    await vi.waitFor(() => expect(applicationTheme.catalog?.error).toBeTruthy());
    expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
      "--bg: #223344;",
    );
    response = Promise.resolve(
      catalog({ ...definition, dark: createThemePaletteFixture({ background: "#334455" }) }),
    );
    expectDefined(applicationTheme.retryCatalog, "theme catalog retry")();
    await vi.waitFor(() =>
      expect(document.getElementById("openclaw-custom-theme")?.textContent).toContain(
        "--bg: #334455;",
      ),
    );
    response = Promise.resolve(builtinCatalog([]));
    expectDefined(applicationTheme.retryCatalog, "theme catalog retry")();
    await vi.waitFor(() => expect(document.documentElement.dataset.themeId).toBe("claw"));
    expect(applicationTheme.settings.theme).toBe(descriptor.id);
  } finally {
    applicationTheme.dispose();
    gateway.stop();
  }
});
