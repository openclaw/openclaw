import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type {
  ControlUiSettingsView,
  ControlUiChannelSettingsView,
} from "../../../src/plugin-sdk/control-ui.js";
import { i18n } from "../i18n/lib/translate.ts";
import { bindUiTimeouts } from "../lib/ui-timeouts.ts";
import { loadControlUiPluginAssets } from "./control-ui-loader.ts";
import { ControlUiPluginRuntime } from "./control-ui-runtime.ts";
import type { ControlUiSettingsDistribution } from "./control-ui-settings-distribution.ts";

// mock-isolation: synthetic packaged modules replace the real loader's DOM/network acquisition and host rendering imports.
vi.mock("./control-ui-loader.ts", () => ({ loadControlUiPluginAssets: vi.fn() }));
const packaged = vi.hoisted(() => [] as ControlUiSettingsDistribution[]);
const runtimes: ControlUiPluginRuntime[] = [];
vi.mock("./control-ui-settings-distribution.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./control-ui-settings-distribution.ts")>()),
  controlUiSettingsDistributions: packaged,
}));
afterEach(() => {
  runtimes.splice(0).forEach((runtime) => runtime.dispose());
  packaged.length = 0;
  vi.resetAllMocks();
});
const placement = { section: "memory", panel: "overview" } as const;
type SettingsView = ControlUiSettingsView | ControlUiChannelSettingsView;
const memoryView = (panel: "overview" | "memories" = "overview"): ControlUiSettingsView => ({
  placement: { ...placement, panel },
  mount: vi.fn(),
});
const channelView = (channelId = "custom"): ControlUiChannelSettingsView => ({
  placement: { section: "channels", panel: "detail", channelId },
  mount: vi.fn(),
});
const settings = { "plugin.fixture.status.*": { label: "Status" } };
function fixture(views: SettingsView[] = [memoryView()]) {
  packaged.push({
    pluginId: "fixture",
    settingsViews: views.map((view) => ({ ...view.placement, settings })),
    entry: "/packaged/index.js",
    styles: ["/packaged/index.css"],
  });
  const view = views[0]!;
  const activate = vi.fn();
  const stop = vi.fn();
  const style = document.createElement("link");
  style.media = "not all";
  const module = {
    pluginId: "fixture",
    settingsViews: views,
    default: { id: "fixture", activate },
  };
  vi.mocked(loadControlUiPluginAssets).mockImplementation(
    async (_id, _urls, _signal, retain, styles) => {
      retain(stop);
      styles?.push(style);
      return module;
    },
  );
  const runtime = new ControlUiPluginRuntime(() => {
    throw new Error("Settings loading must not read the active catalog");
  });
  runtimes.push(runtime);
  const load = (target = view) =>
    target.placement.section === "memory"
      ? runtime.loadSettingsView(target.placement, new AbortController().signal)
      : runtime.loadSettingsView(target.placement, new AbortController().signal);
  return { runtime, view, activate, stop, style, module, load };
}
it.each(["memories", "channel"] as const)(
  "loads and disposes packaged %s without activation",
  async (kind) => {
    const selected = kind === "channel" ? channelView() : memoryView(kind);
    const f = fixture(kind === "memories" ? [memoryView(), selected] : [selected]);
    const loaded = await f.load(selected);
    expect(loaded.view).toBe(selected);
    expect(loaded.settings).toBe(settings);
    expect(f.style.media).toBe("all");
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.runtime.hasPlugins).toBe(false);
    if (kind === "channel") {
      await expect(f.load(channelView("foreign"))).rejects.toThrow("one packaged owner");
    }
    if (kind === "memories") {
      loaded.dispose();
    } else {
      f.runtime.dispose();
    }
    expect(loaded.signal.aborted).toBe(true);
    expect(f.stop).toHaveBeenCalledOnce();
    loaded.dispose();
    expect(f.stop).toHaveBeenCalledOnce();
  },
);
it.each(["disposed", "ambiguous"])("rejects a %s owner before loading code", async (cause) => {
  const f = fixture();
  const pending = f.load();
  if (cause === "disposed") {
    f.runtime.dispose();
  } else {
    packaged.push({ ...packaged[0]!, pluginId: "duplicate" });
  }
  await expect(pending).rejects.toThrow(
    cause === "disposed" ? "runtime has ended" : "one packaged owner",
  );
  expect(loadControlUiPluginAssets).not.toHaveBeenCalled();
});
it.each(["owner", "placement", "duplicate", "channel"])(
  "rejects a built module with a mismatched %s and disposes its styles",
  async (kind) => {
    const f = fixture(kind === "channel" ? [channelView()] : undefined);
    if (kind === "owner") {
      f.module.pluginId = "another-plugin";
    }
    if (kind === "placement") {
      f.module.settingsViews = [channelView()];
    }
    if (kind === "duplicate") {
      f.module.settingsViews = [f.view, f.view];
    }
    if (kind === "channel") {
      f.module.settingsViews = [channelView("foreign")];
    }
    await expect(f.load()).rejects.toThrow(kind === "channel" ? "Invalid or duplicate" : undefined);
    expect(f.style.media).toBe("not all");
    expect(f.stop).toHaveBeenCalledOnce();
  },
);

it.each([undefined, 2_000, 45_000])(
  "localizes packaged settings timeouts at %s without changing cleanup",
  async (budget) => {
    onTestFinished(
      bindUiTimeouts((key) => (key === "ui.plugin.settings-load" ? budget : undefined)),
    );
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const f = fixture([memoryView()]);
    const translate = vi.spyOn(i18n, "t");
    onTestFinished(() => translate.mockRestore());
    vi.mocked(loadControlUiPluginAssets).mockImplementation(() => new Promise(() => {}));
    const pending = expect(f.load()).rejects.toThrow(
      "This part of the plugin took too long to load. Reload the page to try again.",
    );
    await vi.waitFor(() => expect(loadControlUiPluginAssets).toHaveBeenCalled());
    if (budget === 45_000) {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(translate).not.toHaveBeenCalledWith("pluginUi.settingsTimedOut", undefined);
    }
    await vi.advanceTimersByTimeAsync(budget === 45_000 ? 30_000 : (budget ?? 15_000));
    await pending;
    expect(translate).toHaveBeenCalledWith("pluginUi.settingsTimedOut", undefined);
  },
);
