import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import * as snapshots from "../config/runtime-snapshot.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import * as normalization from "../plugins/config-normalization-shared.js";
import { normalizePluginsConfig as readNormalizedPluginsConfig } from "../plugins/config-state.js";
import { createOwnedTestInstance } from "../plugins/plugin-instance.test-support.js";
import type { OpenClawConfig } from "./config-contracts.js";
import * as runtime from "./plugin-config-runtime.js";
import { createPluginConfigReader } from "./runtime-config-snapshot.js";

afterEach(() => snapshots.clearRuntimeConfigSnapshot());
const configFor = (entries: NonNullable<OpenClawConfig["plugins"]>["entries"]): OpenClawConfig => ({
  plugins: { entries },
});

it("selects only the invoking plugin’s entry and detaches parser inputs and results across publications", () => {
  const alpha = createOwnedTestInstance("alpha", "bundled");
  const beta = createOwnedTestInstance("beta", "bundled");
  const own = { nested: { count: 1 } };
  const other = { nested: { count: 10 } };
  const cfg = configFor({ " ALPHA ": { config: own }, beta: { config: other } });
  const parser = vi.fn((value: unknown) => {
    const nested = asOptionalRecord(asOptionalRecord(value)?.nested);
    if (!nested || typeof nested.count !== "number") {
      throw new Error("expected one settings block");
    }
    nested.count++;
    return nested;
  });
  const reader = createPluginConfigReader(parser);
  snapshots.setRuntimeConfigSnapshot(cfg);
  expect(reader.entry(cfg)).toBeUndefined();
  const readAlpha = () => alpha.run(() => reader.entry(cfg));
  const first = readAlpha();
  expect(first).toEqual({ count: 2 });
  expect(reader.parse(own)).toBe(first);
  expect(beta.run(() => reader.entry(cfg))).toEqual({ count: 11 });
  expect(parser).toHaveBeenCalledTimes(2);
  expect([own.nested.count, other.nested.count]).toEqual([1, 10]);
  expect(Object.isFrozen(own.nested)).toBe(false);
  own.nested.count = 4;
  snapshots.setRuntimeConfigSnapshot(cfg);
  expect(readAlpha()).toEqual({ count: 5 });
  expect(first).toEqual({ count: 2 });
  alpha.owner!.record.id = "beta";
  expect(readAlpha()).toEqual({ count: 5 });
});

it("does not grant a legacy alias the canonical plugin's settings", () => {
  const alias = createOwnedTestInstance("google-gemini-cli", "global");
  const google = createOwnedTestInstance("google", "global");
  const config = configFor({ google: { enabled: true, config: { marker: "google-only" } } });
  const reader = createPluginConfigReader((value) => value);
  expect(google.run(() => reader.entry(config))).toEqual({ marker: "google-only" });
  expect(alias.run(() => reader.entry(config))).toBeUndefined();
});

it("does not cache caller-owned opaque input or lend an opaque published entry", () => {
  const value = { date: new Date(0) };
  const parser = vi.fn(() => value.date.getTime());
  const reader = createPluginConfigReader(parser);
  expect(reader.parse(value)).toBe(0);
  value.date.setTime(1);
  expect(reader.parse(value)).toBe(1);
  const cfg = configFor({ alpha: { config: value } });
  snapshots.setRuntimeConfigSnapshot(cfg);
  const alpha = createOwnedTestInstance("alpha", "bundled");
  expect(() => alpha.run(() => reader.entry(cfg))).toThrow(TypeError);
  expect(() => reader.parse(value)).toThrow(TypeError);
  expect(parser).toHaveBeenCalledTimes(2);
});

it("parses published and captured plugin configs once without retaining mutable inputs", () => {
  const parse = vi.fn((value: unknown) => structuredClone(value as { nested: { value: number } }));
  const read = runtime.createPluginConfigParser("demo", parse);
  const live = { nested: { value: 1 } };
  const config = configFor({ demo: { config: live } });
  snapshots.setRuntimeConfigSnapshot(config);
  const captured = runtime.resolvePluginConfigObject(captureRuntimeConfig(config), "demo");
  const first = read(live);
  const snapshot = read(captured);
  for (let i = 0; i < 3; i++) {
    expect(read(live)).toBe(first);
    expect(read(captured)).toBe(snapshot);
  }
  expect(parse).toHaveBeenCalledTimes(2);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen(first.nested)).toBe(true);

  live.nested.value = 2;
  snapshots.setRuntimeConfigSnapshot(config);
  expect(read(live)).toEqual({ nested: { value: 2 } });
  expect(read(captured)).toBe(snapshot);
  expect(first).toEqual({ nested: { value: 1 } });
  expect(parse).toHaveBeenCalledTimes(3);

  snapshots.clearRuntimeConfigSnapshot();
  live.nested.value = 3;
  expect(read(live)).toEqual({ nested: { value: 3 } });
  live.nested.value = 4;
  expect(read(live)).toEqual({ nested: { value: 4 } });
  expect(parse).toHaveBeenCalledTimes(5);
});

it("does not cache shallow-frozen configs or thrown parse errors", () => {
  const read = runtime.createPluginConfigParser("demo", (value: unknown) => {
    const record = value as { nested: { value: number } };
    if (record.nested.value < 0) {
      throw new Error("invalid value");
    }
    return structuredClone(record);
  });
  const value = Object.freeze({ nested: { value: 1 } });
  expect(read(value).nested.value).toBe(1);
  value.nested.value = 2;
  expect(read(value).nested.value).toBe(2);
  const invalid = Object.freeze({ nested: Object.freeze({ value: -1 }) });
  expect(() => read(invalid)).toThrow("invalid value");
  expect(() => read(invalid)).toThrow("invalid value");
});

it("reuses captured plugin policy across reads and keeps revisions independent", () => {
  using normalize = vi.spyOn(normalization, "normalizePluginsConfigWithResolverCore");
  const config = configFor({ " CODEX ": { config: { revision: 1 } } });
  const captured = captureRuntimeConfig(config);
  const payload = captured.plugins!.entries![" CODEX "]!.config;
  for (let i = 0; i < 10; i++) {
    expect(runtime.resolvePluginConfigObject(captured, "codex")).toBe(payload);
    expect(readNormalizedPluginsConfig(captured.plugins).entries.codex?.config).toBe(payload);
  }
  expect(normalize).toHaveBeenCalledTimes(1);

  config.plugins!.entries![" CODEX "]!.config = { revision: 2 };
  normalize.mockClear();
  const next = captureRuntimeConfig(config);
  expect(runtime.resolvePluginConfigObject(next, "codex")).toEqual({ revision: 2 });
  expect(readNormalizedPluginsConfig(next.plugins).entries.codex?.config).toEqual({ revision: 2 });
  expect(runtime.resolvePluginConfigObject(captured, "codex")).toBe(payload);
  expect(payload).toEqual({ revision: 1 });
  expect(normalize).toHaveBeenCalledTimes(1);
});

it("resolves live enablement from prepared policy and refreshes same-object publications", () => {
  using normalize = vi.spyOn(normalization, "normalizePluginsConfigWithResolverCore");
  const config = configFor({ " CODEX ": { enabled: true } });
  snapshots.setRuntimeConfigSnapshot(config);
  const resolve = () =>
    runtime.resolveEffectiveEnableState({ id: "codex", origin: "bundled", rootConfig: config });
  normalize.mockClear();
  for (let i = 0; i < 10; i++) {
    expect(resolve()).toEqual({ enabled: true });
  }
  expect(normalize).not.toHaveBeenCalled();

  config.plugins!.entries![" CODEX "]!.enabled = false;
  snapshots.setRuntimeConfigSnapshot(config);
  normalize.mockClear();
  expect(resolve()).toEqual({ enabled: false, reason: "disabled in config" });
  expect(normalize).not.toHaveBeenCalled();

  expect(
    runtime.resolveEffectiveEnableState({
      id: "codex",
      origin: "bundled",
      rootConfig: config,
      config: runtime.normalizePluginsConfig({ entries: { codex: { enabled: true } } }),
    }),
  ).toEqual({ enabled: true });
});

it("shares absent plugin policy without borrowing a later publication's entries", () => {
  using normalize = vi.spyOn(normalization, "normalizePluginsConfigWithResolverCore");
  const captured = captureRuntimeConfig({});
  for (let i = 0; i < 3; i++) {
    expect(runtime.resolvePluginConfigObject(captured, "demo")).toBeUndefined();
    expect(readNormalizedPluginsConfig(captured.plugins).entries).toEqual({});
  }
  expect(normalize.mock.calls.length).toBeLessThanOrEqual(1);

  const published = configFor({ demo: { config: { revision: 1 } } });
  snapshots.setRuntimeConfigSnapshot(published);
  expect(runtime.resolvePluginConfigObject(published, "demo")).toEqual({ revision: 1 });
  expect(runtime.resolvePluginConfigObject(captured, "demo")).toBeUndefined();

  snapshots.setRuntimeConfigSnapshot({});
  normalize.mockClear();
  expect(runtime.resolvePluginConfigObject(captured, "demo")).toBeUndefined();
  expect(readNormalizedPluginsConfig().entries).toEqual({});
  expect(normalize).not.toHaveBeenCalled();
});

it("keeps public normalized policy mutable without changing the published host policy", () => {
  const pluginConfig = { enabled: false, mode: "strict" };
  const config = configFor({ "google-gemini-cli": { enabled: true, config: pluginConfig } });
  config.plugins!.allow = ["google"];
  snapshots.setRuntimeConfigSnapshot(config);
  const policy = runtime.normalizePluginsConfig(config.plugins);
  policy.allow.push("other");
  policy.entries.google!.enabled = false;

  expect(readNormalizedPluginsConfig(config.plugins).allow).toEqual(["google"]);
  expect(readNormalizedPluginsConfig(config.plugins).entries.google?.enabled).toBe(true);
  expect(runtime.normalizePluginsConfig(config.plugins).entries.google?.enabled).toBe(true);
  expect(runtime.resolvePluginConfigObject(config, "google")).toBe(pluginConfig);
  expect(Object.isFrozen(pluginConfig)).toBe(false);
});

it("resolves normalized object configs and rejects missing or invalid configs", () => {
  const config = configFor({
    " CODEX ": { enabled: true, config: { supervision: { enabled: true } } },
    // @ts-expect-error Exercise malformed persisted config at the runtime boundary.
    "demo-plugin": { enabled: true, config: "bad-shape" },
    // @ts-expect-error Arrays are also invalid persisted plugin config objects.
    "array-plugin": { enabled: true, config: ["bad-shape"] },
  });
  expect(
    ["codex", "missing-plugin", "demo-plugin", "array-plugin"].map((id) =>
      runtime.resolvePluginConfigObject(config, id),
    ),
  ).toEqual([{ supervision: { enabled: true } }, undefined, undefined, undefined]);
  expect(runtime.resolvePluginConfigObject(undefined, "demo-plugin")).toBeUndefined();
});

it.each([false, true])("uses startup config only without a loader (loader=%s)", (hasLoader) => {
  const startup = { enabled: true };
  const loader = hasLoader ? () => configFor({}) : undefined;
  expect(runtime.resolveLivePluginConfigObject(loader, "demo-plugin", startup)).toEqual(
    hasLoader ? undefined : startup,
  );
});
