import { createSignal, flush } from "solid-js";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import type { JsonSchema } from "../../lib/config-form-utils.ts";
import { getRenderedModalDialog, installDialogPolyfill } from "../../test-helpers/modal-dialog.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { showPluginMcpPreview } from "./mcp-preview.tsx";
import { queryWithin } from "./plugins-page.lifecycle-test-support.ts";
import {
  createDiscoveryDetail,
  createInspectResult,
  createPlugin,
  createPluginSettingsDetailProps,
  createResult,
} from "./plugins-page.test-support.ts";
import {
  renderPluginSettingsDetail as PluginSettingsDetail,
  type DetailProps,
} from "./settings-view.tsx";

beforeEach(() => i18n.setLocale("en"));

function objectSchema(properties: Record<string, JsonSchema>): JsonSchema {
  return { type: "object", additionalProperties: false, properties };
}

function pluginRootSchema(properties: Record<string, JsonSchema>): JsonSchema {
  return objectSchema({
    plugins: objectSchema({ entries: objectSchema({ workboard: objectSchema(properties) }) }),
  });
}

function setting(container: ParentNode, key: string) {
  return container.querySelector(`[data-setting="${key}"]`)!;
}

function mount(overrides: Partial<DetailProps>, setup?: (props: DetailProps) => void) {
  const props: DetailProps = createPluginSettingsDetailProps(createResult(), overrides);
  const [currentProps, setProps] = createSignal(props);
  const { container } = mountSolid(() => {
    setup?.(props);
    return <PluginSettingsDetail {...currentProps()} />;
  });
  flush();
  return {
    container,
    find: queryWithin(container),
    props,
    update: (next: Partial<DetailProps>) => {
      setProps((previous) => ({ ...previous, ...next }));
      flush();
    },
  };
}

async function selectSettingAction(row: Element, value: "ask" | "reset") {
  for (const item of row.querySelectorAll<HTMLElement>('[role="menuitem"]')) {
    item.scrollIntoView = vi.fn();
  }
  const trigger = row.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  trigger.click();
  await waitForSolid(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  row.querySelector<HTMLButtonElement>(`[role="menuitem"][data-value="${value}"]`)!.click();
  await Promise.resolve();
  flush();
}

it.each(["exact", "stale", "missing"])(
  "uses %s installed ClawHub bundle detail rather than the latest package summary or icon",
  (state) => {
    const plugin = createPlugin({
      origin: "global",
      version: "1.0.0",
      description: state === "missing" ? undefined : "Installed summary",
    });
    const catalog = createDiscoveryDetail(plugin);
    Object.assign(catalog.plugin.catalog, {
      family: "bundle-plugin",
      latestVersion: "2.0.0",
      summary: "Wrong latest summary",
      imageUrl: "https://images.example.org/latest.png",
    });
    const inspection = createInspectResult({
      source: { kind: "clawhub", packageName: plugin.id },
      plugin: {
        ...plugin,
        version: state === "stale" ? "2.0.0" : plugin.version,
        description: state === "missing" ? undefined : "Installed detail",
      },
    });
    const { container } = mount({
      result: createResult(plugin),
      inspection,
      catalog,
      catalogIconUrls: { "https://images.example.org/latest.png": "/wrong-latest.png" },
    });
    expect(container.textContent).not.toContain("Wrong latest summary");
    expect(container.querySelector('img[src="/wrong-latest.png"]')).toBeNull();
    if (state === "missing") {
      expect(container.textContent).not.toContain("Installed detail");
    } else {
      expect(container.textContent).toContain(
        state === "exact" ? "Installed detail" : "Installed summary",
      );
    }
  },
);

it.each([
  ["bundle-plugin", "code-plugin", false],
  ["code-plugin", "bundle-plugin", true],
] as const)(
  "uses installed %s provenance for presentation when ClawHub lists %s",
  (clawhubFamily, listingFamily, showsListing) => {
    const plugin = createPlugin({
      origin: "global",
      clawhubFamily,
      clawhubPackage: "@example/workboard",
      description: undefined,
    });
    const catalog = createDiscoveryDetail(plugin);
    const imageUrl = "https://images.example.org/current.png";
    Object.assign(catalog.plugin.catalog, {
      family: listingFamily,
      summary: "Current package summary",
      imageUrl,
    });
    const { container } = mount({
      result: createResult(plugin),
      inspection: null,
      catalog,
      catalogIconUrls: { [imageUrl]: "/current.png" },
    });
    expect(container.textContent?.includes("Current package summary")).toBe(showsListing);
    expect(Boolean(container.querySelector('img[src="/current.png"]'))).toBe(showsListing);
  },
);

it("keeps the missing connection notice when a single app has a separate ID", async () => {
  const restoreDialog = installDialogPolyfill();
  const abort = new AbortController();
  onTestFinished(() => {
    abort.abort();
    restoreDialog();
  });
  void showPluginMcpPreview({ name: "workspace", app: { name: "Workboard" } }, abort.signal);
  const { dialog } = await getRenderedModalDialog(document.body);
  expect(dialog.textContent).toContain("workspace");
  expect(dialog.textContent).toContain("Connection details are not included");
});

it.each([
  "multiple-servers",
  "unavailable-server",
  "mixed-capabilities",
  "missing-description",
  "disabled",
] as const)("keeps app setup for %s and uses plugin details only for one app", async (scenario) => {
  const plugin = createPlugin({
    enabled: scenario !== "disabled",
    state: scenario === "disabled" ? "disabled" : "enabled",
    description: scenario === "missing-description" ? "" : "Manage workspace records.",
  });
  const catalog = createDiscoveryDetail(plugin);
  catalog.plugin.catalog.family = "bundle-plugin";
  catalog.plugin.catalog.summary = plugin.description;
  catalog.detail.mcpServers = ["workspace"];
  catalog.detail.mcpServerDetails = [
    { name: "workspace", setup: "Connect the workspace account." },
  ];
  const inspection = createInspectResult();
  inspection.components.mapped = ["mcpServers"];
  inspection.components.mcpServers = ["workspace"];
  inspection.declared.mcpServers = ["workspace"];
  if (scenario === "multiple-servers") {
    inspection.components.mcpServers.push("other");
    inspection.declared.mcpServers.push("other");
  } else if (scenario === "unavailable-server") {
    inspection.declared.mcpServers.push("other");
    inspection.components.unavailable.mcpServers.push("other");
  } else if (scenario === "mixed-capabilities") {
    inspection.declared.tools = ["workspace_sync"];
  }
  const restoreDialog = installDialogPolyfill();
  const abort = new AbortController();
  onTestFinished(() => {
    abort.abort();
    restoreDialog();
  });
  const { container } = mount({
    result: createResult(plugin),
    catalog,
    inspection,
    onOpenMcpServer: (server) => void showPluginMcpPreview(server, abort.signal),
  });
  expect(container.querySelector(".plugin-capabilities details")).toBeNull();
  expect(container.textContent).not.toContain("Connect the workspace account.");
  const single = scenario !== "multiple-servers" && scenario !== "unavailable-server";
  const title = single ? plugin.name : "workspace";
  const row = container.querySelector<HTMLButtonElement>(".plugin-capabilities button")!;
  expect(row.textContent).toContain(title);
  row.click();
  const { dialog } = await getRenderedModalDialog(document.body);
  expect(dialog.getAttribute("aria-label")).toBe(title);
  expect(dialog.textContent).toContain("Connect the workspace account.");
  expect(dialog.textContent).toContain("workspace");
  for (const element of [row, dialog]) {
    expect(element.textContent?.includes("Manage workspace records.")).toBe(
      single && Boolean(plugin.description),
    );
  }
});

it("omits SDK notices from plugin details while retaining actionable errors and warnings", () => {
  const plugin = createPlugin({
    error: "Plugin could not load.",
    compatibilityNotices: [
      {
        code: "deprecated-sdk-api",
        severity: "info",
        message: "Uses older OpenClaw APIs.",
        migrationGuideUrl: "https://docs.openclaw.ai/plugins/sdk-migration",
        apis: [],
      },
    ],
  });
  const { container } = mount({
    result: createResult(plugin),
    error: "Could not refresh plugins.",
    messages: { "plugin:workboard": { kind: "warning", text: "Plugin action needs attention." } },
  });
  expect(container.textContent).not.toContain("Uses older OpenClaw APIs");
  expect(container.textContent).toContain("Plugin could not load.");
  expect(container.textContent).toContain("Could not refresh plugins.");
  expect(container.querySelector('.callout.warn[role="status"]')?.textContent).toContain(
    "Plugin action needs attention.",
  );
});

it("does not offer enablement or Settings for an uninstalled plugin", () => {
  const { find } = mount({
    result: createResult(createPlugin({ installed: false, state: "not-installed" })),
  });
  expect(find('[role="switch"][aria-label="Workboard"], [aria-label="Settings"]')).toBeNull();
});

it("retains inspection retry focus and uses the current error and callback", async () => {
  const firstRetry = vi.fn();
  const nextRetry = vi.fn();
  let replace!: () => void;
  const { container } = mount({}, (props) => {
    const [failure, setFailure] = createSignal(new Error("Inspection unavailable"));
    const [retry, setRetry] = createSignal<() => void>(() => firstRetry);
    props.inspectionRead = {
      receipt: () => null,
      value: () => {
        throw failure();
      },
    };
    Object.defineProperty(props, "onRetryInspection", { get: retry });
    replace = () => {
      setFailure(new Error("Inspection still unavailable"));
      setRetry(() => nextRetry);
    };
  });
  const alert = container.querySelector('[role="alert"]')!;
  const button = alert.querySelector("button")!;
  expect(alert.textContent).toContain("Inspection unavailable");
  button.focus();
  replace();
  await waitForSolid(() => expect(alert.textContent).toContain("Inspection still unavailable"));
  expect(alert.querySelector("button")).toBe(button);
  expect(document.activeElement).toBe(button);
  button.click();
  expect(firstRetry).not.toHaveBeenCalled();
  expect(nextRetry).toHaveBeenCalledOnce();
});

it.each(["needs-setup", "disconnected"])("does not dispatch enablement when %s", (reason) => {
  const disconnected = reason === "disconnected";
  const { container, find, props } = mount(
    disconnected
      ? { connected: false, canMutate: false }
      : { result: createResult(createPlugin({ state: "needs-setup" })) },
  );
  if (disconnected) {
    expect(container.textContent).toContain("Agent work queue and session handoff.");
    expect(find("[inert]")).toBeNull();
  }
  const button = find<HTMLInputElement>('[role="switch"][aria-label="Workboard"]')!;
  expect(button.getAttribute("aria-disabled")).toBe("true");
  button.click();
  expect(props.onSetEnabled).not.toHaveBeenCalled();
});

it("gives inherited host permissions the setting menu and preserves read-only values", async () => {
  const { container, props, update } = mount({
    tab: "configuration",
    inspection: createInspectResult(),
    onAskSetting: vi.fn(),
    rawConfigSchema: pluginRootSchema({
      hooks: objectSchema({
        allowPromptModification: { type: "boolean" },
      }),
    }),
  });
  await Promise.resolve();
  flush();
  const row = setting(container, "hooks.allowPromptModification");
  expect(row.textContent).toContain("add or change the context and instructions sent to the model");
  expect(row.textContent).toContain("Only allow this for plugins you trust.");
  expect(row.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
  expect(row.querySelector('[data-value="reset"]')?.hasAttribute("disabled")).toBe(true);
  await selectSettingAction(row, "ask");
  const hooksPath = ["plugins", "entries", "workboard", "hooks"];
  const path = [...hooksPath, "allowPromptModification"];
  expect(props.onAskSetting).toHaveBeenCalledWith(
    expect.objectContaining({ path, value: true, label: "Modify prompts" }),
  );
  const input = row.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const currentPatch = vi.fn();
  update({
    configValue: {
      plugins: { entries: { workboard: { hooks: { allowPromptModification: true } } } },
    },
    onConfigPatch: currentPatch,
  });
  expect(setting(container, "hooks.allowPromptModification").querySelector("input")).toBe(input);
  input.click();
  expect(currentPatch).toHaveBeenCalledExactlyOnceWith(path, false);
  expect(props.onConfigPatch).not.toHaveBeenCalled();
  const { container: readOnly } = mount({ ...props, canEditConfig: false });
  await Promise.resolve();
  flush();
  const readOnlyInput = setting(readOnly, "hooks.allowPromptModification").querySelector("input")!;
  expect(readOnlyInput.disabled).toBe(true);
  readOnlyInput.click();
  expect(props.onConfigPatch).not.toHaveBeenCalled();
});

it("shows selected capabilities without a catalog", () => {
  const inspection = createInspectResult();
  inspection.declared = {
    ...inspection.declared,
    tools: ["speech_status"],
    contracts: ["speechProviders: local-speech", "videoGenerationProviders: sibling-video"],
  };
  inspection.overview = {
    capabilities: {
      providers: [],
      channels: [],
      contracts: { speechProviders: ["local-speech", "local-speech-alias"] },
      ui: ["page"],
    },
  };
  const { container } = mount({ inspection });
  const titles = [...container.querySelectorAll(".plugin-capabilities h2")].map(
    (heading) => heading.textContent,
  );
  expect(titles).toEqual(["Capabilities", "Extensions", "Tools"]);
  expect(container.textContent).toContain("Text to speech");
  expect(container.textContent).toContain("Pages");
  expect(container.textContent).not.toMatch(/speechProviders:|sibling-|Video generation/);
});

it.each([false, true])(
  "keeps failed inspection separate from permission loading (cached: %s)",
  async (cached) => {
    const failure = new Error("Plugin inspection unavailable");
    const { container, props } = mount({
      tab: "configuration",
      inspection: cached ? createInspectResult() : null,
      inspectionRead: {
        receipt: () => null,
        value: () => {
          throw failure;
        },
      },
      rawConfigSchema: pluginRootSchema({
        config: objectSchema({ workspaceLabel: { type: "string", title: "Workspace label" } }),
        hooks: objectSchema({ allowPromptModification: { type: "boolean" } }),
      }),
      configValue: {
        plugins: { entries: { workboard: { config: { workspaceLabel: "Planning" } } } },
      },
    });
    await waitForSolid(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(failure.message),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(input.value).toBe("Planning");
    expect(input.disabled).toBe(false);
    expect(container.querySelectorAll(".plugin-editor .settings-loading-skeleton")).toHaveLength(0);
    if (cached) {
      expect(
        setting(container, "hooks.allowPromptModification").querySelector<HTMLInputElement>(
          'input[type="checkbox"]',
        )?.checked,
      ).toBe(true);
    } else {
      expect(container.querySelector('[data-setting="hooks.allowPromptModification"]')).toBeNull();
    }
    container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
    expect(props.onRetryInspection).toHaveBeenCalledOnce();
    expect(props.onConfigPatch).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "shows empty settings only after permissions are known (%s)",
  async (known) => {
    const { container } = mount({
      tab: "configuration",
      rawConfigSchema: pluginRootSchema({ config: objectSchema({}) }),
      inspection: known ? createInspectResult() : null,
      inspectionRead: {
        receipt: () => null,
        value: () => {
          if (!known) {
            throw new Error("Inspection unavailable");
          }
          return null;
        },
      },
    });
    await waitForSolid(() =>
      expect(container.querySelector("openclaw-plugin-settings-editor")).not.toBeNull(),
    );
    expect(container.textContent?.includes("This plugin has no configurable settings.")).toBe(
      known,
    );
    expect(container.querySelector(".plugin-editor .settings-loading-skeleton")).toBeNull();
  },
);

it.each(["native", "local", "npm", "listed path", "pending npm"] as const)(
  "keeps %s introduction and README in the main Settings column",
  (kind) => {
    const plugin = createPlugin({
      origin: "global",
      version: "1.0.0",
      description: "Installed introduction",
      ...(kind !== "local" ? { clawhubPackage: "workboard" } : {}),
      ...(kind === "native" ? { clawhubFamily: "code-plugin" as const } : {}),
    });
    const catalog = createDiscoveryDetail(plugin);
    const { container } = mount({
      result: createResult(plugin),
      catalog: { ...catalog, detail: { ...catalog.detail, readme: "# Installed guide" } },
      inspection:
        kind === "pending npm"
          ? null
          : createInspectResult({
              plugin,
              source:
                kind === "native"
                  ? { kind: "clawhub", packageName: "workboard" }
                  : kind === "npm"
                    ? { kind: "npm", packageName: "@openclaw/workboard" }
                    : { kind: "path" },
            }),
    });
    const main = container.querySelector(".plugin-catalog-detail__main");
    expect(main?.querySelector(".plugin-catalog-detail__summary")?.textContent).toBe(
      "Installed introduction",
    );
    expect(
      main?.querySelector(".plugin-catalog-detail__summary + .plugin-catalog-detail__panel"),
    ).not.toBeNull();
    expect(main?.querySelector(".plugin-catalog-detail__readme-section")?.textContent).toContain(
      "Installed guide",
    );
    expect(
      container.querySelector<HTMLElement>(".plugin-catalog-detail__sidebar")?.style.minHeight,
    ).toBe("");
  },
);
