import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import { clearBundledDiscoveryModeMemo } from "./bundled-discovery-state.js";
import { removeBundledDiscoveryStateRoot } from "./bundled-discovery.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "./installed-plugin-index-policy.js";

describe("resolveInstalledPluginIndexPolicyHash", () => {
  afterEach(() => {
    clearBundledDiscoveryModeMemo();
  });

  const makeStateRoot = async (mode?: "compat" | "allowlist"): Promise<string> => {
    const stateDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-index-policy-")),
    );
    if (mode) {
      const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
      setTestEnvValue("OPENCLAW_STATE_DIR", stateDir);
      try {
        writeConfigMachineState("plugins.bundledDiscovery", mode);
      } finally {
        envSnapshot.restore();
      }
    }
    return stateDir;
  };

  const envForRoot = (stateDir: string): NodeJS.ProcessEnv => ({
    ...process.env,
    OPENCLAW_STATE_DIR: stateDir,
  });

  it("changes when the machine-state bundled discovery mode changes", async () => {
    const config = { plugins: { allow: ["rollover"] } };
    const unsetRoot = await makeStateRoot();
    const compatRoot = await makeStateRoot("compat");
    const allowlistRoot = await makeStateRoot("allowlist");
    try {
      const unset = resolveInstalledPluginIndexPolicyHash(config, envForRoot(unsetRoot));
      const compat = resolveInstalledPluginIndexPolicyHash(config, envForRoot(compatRoot));
      const allowlist = resolveInstalledPluginIndexPolicyHash(config, envForRoot(allowlistRoot));

      expect(compat).not.toBe(unset);
      expect(allowlist).not.toBe(unset);
      expect(allowlist).not.toBe(compat);
    } finally {
      for (const dir of [unsetRoot, compatRoot, allowlistRoot]) {
        await removeBundledDiscoveryStateRoot(dir);
      }
    }
  });

  it("hashes the caller-scoped env's mode, not the process root's", async () => {
    const compatRoot = await makeStateRoot("compat");
    const plainRoot = await makeStateRoot();
    const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR"]);
    setTestEnvValue("OPENCLAW_STATE_DIR", plainRoot);
    try {
      clearBundledDiscoveryModeMemo();
      const config = { plugins: { allow: ["rollover"] } };
      expect(resolveInstalledPluginIndexPolicyHash(config, envForRoot(compatRoot))).not.toBe(
        resolveInstalledPluginIndexPolicyHash(config),
      );
      expect(resolveInstalledPluginIndexPolicyHash(config, envForRoot(plainRoot))).toBe(
        resolveInstalledPluginIndexPolicyHash(config),
      );
    } finally {
      envSnapshot.restore();
      await removeBundledDiscoveryStateRoot(compatRoot);
      await removeBundledDiscoveryStateRoot(plainRoot);
    }
  });
});
