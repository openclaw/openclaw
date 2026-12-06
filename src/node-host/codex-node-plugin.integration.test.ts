import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetPluginLoaderTestStateForTest } from "../plugins/loader.test-fixtures.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  ensureNodeHostPluginRegistry,
  listRegisteredNodeHostCapsAndCommands,
} from "./plugin-node-host.js";
import { resetNodeHostPluginRegistry } from "./plugin-node-host.test-support.js";

afterEach(() => {
  resetNodeHostPluginRegistry();
  resetPluginLoaderTestStateForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

describe("Codex node command availability", () => {
  it.each(["missing", "disabled", "denied", "enabled"] as const)(
    "advertises the checkout plugin only when present and enabled (%s)",
    async (state) => {
      await withTempDir("openclaw-codex-node-", async (home) => {
        vi.stubEnv("HOME", home);
        vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
        vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, "openclaw.json"));
        vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", state === "missing" ? "1" : "0");
        vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
        const config: OpenClawConfig = {
          plugins: {
            allow: ["codex"],
            ...(state === "denied" ? { deny: ["codex"] } : {}),
            entries: { codex: { enabled: state !== "disabled" } },
          },
        };
        setRuntimeConfigSnapshot(config);
        await ensureNodeHostPluginRegistry({
          config,
          env: process.env,
          onlyPluginIds: ["codex"],
        });
        const manifest = listRegisteredNodeHostCapsAndCommands({ config, env: process.env });
        expect(manifest.commands.includes("codex.exec-server.stdio.v1")).toBe(state === "enabled");
        expect(manifest.caps.includes("codex.exec-server")).toBe(state === "enabled");
        if (state !== "enabled") {
          return;
        }

        const command = "codex.terminal.resume.v1";
        const executable = process.platform === "win32" ? "codex.cmd" : "codex";
        await fs.writeFile(path.join(home, executable), "", { mode: 0o755 });
        const env = { ...process.env, PATH: home };
        const nodeConfig = (
          transport: "stdio" | "unix" | "websocket",
          enabled = true,
        ): OpenClawConfig => ({
          plugins: {
            entries: {
              codex: {
                enabled: true,
                config: { sessionCatalog: { enabled }, appServer: { transport } },
              },
            },
          },
        });
        const advertised = (cfg: OpenClawConfig) =>
          listRegisteredNodeHostCapsAndCommands(
            { config: cfg, env },
            { commandAllowlist: new Set([command]) },
          ).commands;
        const stdio = nodeConfig("stdio");
        setRuntimeConfigSnapshot(stdio);
        expect(advertised(stdio)).toEqual([command]);
        expect(advertised(nodeConfig("unix"))).toEqual([]);
        expect(advertised(nodeConfig("websocket"))).toEqual([]);
        setRuntimeConfigSnapshot(nodeConfig("stdio", false));
        expect(advertised(stdio)).toEqual([]);
      });
    },
  );
});
