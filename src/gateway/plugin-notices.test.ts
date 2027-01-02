import { expect, it, vi } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createPluginNotices,
  forgetPluginNotices,
  type PluginNoticeSource,
} from "./plugin-notices.js";

const page = { id: "notes" };
const note = (title: string) => ({ title, page });
const plugin = (version: string, overrides: Partial<PluginNoticeSource> = {}) => ({
  id: "notes",
  version,
  bundled: false,
  active: true,
  notices: {
    setup: note("Choose a folder"),
    whatsNew: ["1.1.0", "2.0.0", "1.2.0"].map((entry) => ({
      version: entry,
      title: `New in ${entry}`,
      page,
    })),
  },
  ...overrides,
});

const withNotices = (
  run: (f: {
    load: (...plugins: PluginNoticeSource[]) => Promise<string[]>;
    notices: ReturnType<typeof createPluginNotices>;
    publish: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
) =>
  withOpenClawTestState({ layout: "state-only" }, async () => {
    const publish = vi.fn(async () => undefined);
    let sources: PluginNoticeSource[] = [];
    const notices = createPluginNotices({ readSources: () => sources, publish });
    const load = async (...plugins: PluginNoticeSource[]) => {
      publish.mockClear();
      sources = plugins;
      await notices.announce();
      return publish.mock.calls.map((call: unknown[]) => (call[1] as { title: string }).title);
    };
    try {
      await run({ load, notices, publish });
    } finally {
      await notices.dispose();
    }
  });

it("stays quiet about plugins that were installed before notices existed", () =>
  withNotices(async ({ load }) => {
    expect(await load(plugin("1.0.0"), plugin("1.0.0", { id: "off", active: false }))).toEqual([]);
    expect(await load(plugin("1.0.0"), plugin("1.0.0", { id: "off" }))).toEqual([]);
  }));

it("asks admins to set up a new plugin once, without listing older updates", () =>
  withNotices(async ({ load, publish }) => {
    await load();
    expect(await load(plugin("1.2.0", { active: false }))).toEqual([]);
    expect(await load(plugin("1.2.0"))).toEqual(["Choose a folder"]);
    expect(publish).toHaveBeenCalledWith("notes", {
      ...note("Choose a folder"),
      key: "setup",
      kind: "action",
      audience: { admins: true },
    });
    expect(await load(plugin("1.2.0"))).toEqual([]);
  }));

it("shows only the newest note between the old and new version", () =>
  withNotices(async ({ load, publish }) => {
    await load(plugin("1.0.0"));
    expect(await load(plugin("1.2.1"))).toEqual(["New in 1.2.0"]);
    expect(publish.mock.calls[0]?.[1]).toMatchObject({
      key: "whats-new",
      kind: "info",
      audience: { admins: true },
      alert: true,
    });
    expect(await load(plugin("1.2.2"))).toEqual([]);
    expect(await load(plugin("1.0.0"))).toEqual([]);
  }));

it("gives bundled plugins setup notes but no update notes", () =>
  withNotices(async ({ load }) => {
    await load(plugin("1.0.0", { bundled: true, active: false }));
    expect(await load(plugin("1.0.0", { bundled: true }))).toEqual(["Choose a folder"]);
    expect(await load(plugin("2.0.0", { bundled: true }))).toEqual([]);
  }));

it("skips the setup note when the plugin already said it is set up", () =>
  withNotices(async ({ load, notices }) => {
    await load();
    notices.setupCleared("notes");
    expect(await load(plugin("1.0.0"))).toEqual([]);
    expect(await load(plugin("1.0.0"))).toEqual([]);
  }));

it("asks again after an uninstall and retries a note that could not be added", () =>
  withNotices(async ({ load, publish }) => {
    await load(plugin("1.0.0"));
    await forgetPluginNotices(["notes"], {});
    publish.mockRejectedValueOnce(new Error("full"));
    await load(plugin("1.0.0"));
    expect(await load(plugin("1.0.0"))).toEqual(["Choose a folder"]);
  }));
