import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterAll, beforeAll } from "vitest";

type LoadedPlugin = Awaited<ReturnType<typeof loadPluginInstanceForTest>>;

function isClass(value: unknown): boolean {
  return typeof value === "function" && Function.prototype.toString.call(value).startsWith("class");
}

export function useWorkshopPluginScope() {
  let plugin: LoadedPlugin | undefined;
  beforeAll(async () => {
    plugin = await loadPluginInstanceForTest({
      config: { plugins: { enabled: true, allow: ["skill-workshop"] } },
      pluginId: "skill-workshop",
    });
  });
  afterAll(async () => {
    await plugin?.dispose();
    plugin = undefined;
  });
  const run = <T>(fn: () => T): T => {
    if (!plugin) {
      throw new Error("skill-workshop plugin scope is not loaded yet");
    }
    return plugin.run(fn);
  };
  const scoped = <T extends object>(module: T): T => {
    const wrapped: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(module)) {
      wrapped[key] =
        typeof value === "function" && !isClass(value)
          ? (...args: unknown[]) => run(() => (value as (...a: unknown[]) => unknown)(...args))
          : value;
    }
    // SAFETY: every function keeps its signature; only its execution scope changes.
    return wrapped as T;
  };
  return { run, scoped };
}

export function workshopPluginConfig(
  settings: Record<string, unknown>,
  base: OpenClawConfig = {},
): OpenClawConfig {
  return {
    ...base,
    plugins: {
      ...base.plugins,
      entries: { ...base.plugins?.entries, "skill-workshop": { config: settings } },
    },
    meta: { ...base.meta, migrations: { ...base.meta?.migrations, skillWorkshopPlugin: true } },
  };
}
