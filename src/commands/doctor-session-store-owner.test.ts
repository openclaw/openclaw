import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { prepareSessionStoreOwnerRecovery } from "./doctor-session-store-owner.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempConfigPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-doctor-owner-"));
  tempDirs.push(dir);
  return path.join(dir, "openclaw.json");
}

function makeConfig(owner?: string, store?: string): OpenClawConfig {
  return {
    agents: {
      ownership: "explicit",
      entries: { ops: {}, research: {} },
      defaults: {
        model: "anthropic/claude-sonnet-4-6",
        systemAgent: { agentId: "ops" },
        authInheritance: { agentId: "ops" },
        ...(owner === undefined ? {} : { sessionStore: { agentId: owner } }),
      },
    },
    ...(store === undefined ? {} : { session: { store } }),
    gateway: { mode: "local" },
    plugins: { enabled: false },
  };
}

describe("prepareSessionStoreOwnerRecovery", () => {
  it("skips a corrupt newest backup and recovers the owner from an older backup", async () => {
    const configPath = await makeTempConfigPath();
    const current = makeConfig();
    await fs.writeFile(configPath, JSON.stringify(current));
    await fs.writeFile(`${configPath}.bak`, "{not-valid-json");
    await fs.writeFile(`${configPath}.bak.1`, JSON.stringify(makeConfig("ops")));

    const confirmRuntimeRepair = vi.fn(async () => true);
    const result = await prepareSessionStoreOwnerRecovery({
      config: current,
      snapshot: { path: configPath, parsed: current, valid: true },
      prompter: { confirmRuntimeRepair },
    });

    expect(confirmRuntimeRepair).toHaveBeenCalledTimes(1);
    expect(confirmRuntimeRepair).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(`${configPath}.bak.1`),
        initialValue: false,
        requiresInteractiveConfirmation: true,
      }),
    );
    expect(result.config.agents?.defaults?.sessionStore?.agentId).toBe("ops");
    expect(result.changes).toEqual([
      `Restored agents.defaults.sessionStore.agentId="ops" from ${configPath}.bak.1.`,
    ]);
    expect(result.warnings).toEqual([
      expect.stringContaining(`Could not inspect ${configPath}.bak`),
    ]);
  });

  it("warns and leaves owner unset when only an unreadable backup exists", async () => {
    const configPath = await makeTempConfigPath();
    const current = makeConfig();
    await fs.writeFile(configPath, JSON.stringify(current));
    await fs.writeFile(`${configPath}.bak`, "{not-valid-json");

    const confirmRuntimeRepair = vi.fn(async () => true);
    const result = await prepareSessionStoreOwnerRecovery({
      config: current,
      snapshot: { path: configPath, parsed: current, valid: true },
      prompter: { confirmRuntimeRepair },
    });

    expect(confirmRuntimeRepair).not.toHaveBeenCalled();
    expect(result.config.agents?.defaults?.sessionStore?.agentId).toBeUndefined();
    expect(result.changes).toEqual([]);
    expect(result.warnings).toEqual([
      expect.stringContaining(`Could not inspect ${configPath}.bak`),
    ]);
  });

  it("still stops at an older backup with a different session.store after skipping a corrupt newer backup", async () => {
    const configPath = await makeTempConfigPath();
    const current = makeConfig();
    await fs.writeFile(configPath, JSON.stringify(current));
    await fs.writeFile(`${configPath}.bak`, "{not-valid-json");
    await fs.writeFile(`${configPath}.bak.1`, JSON.stringify(makeConfig("ops", "/other/store")));
    await fs.writeFile(`${configPath}.bak.2`, JSON.stringify(makeConfig("research")));

    const confirmRuntimeRepair = vi.fn(async () => true);
    const result = await prepareSessionStoreOwnerRecovery({
      config: current,
      snapshot: { path: configPath, parsed: current, valid: true },
      prompter: { confirmRuntimeRepair },
    });

    expect(confirmRuntimeRepair).not.toHaveBeenCalled();
    expect(result.config.agents?.defaults?.sessionStore?.agentId).toBeUndefined();
    expect(result.changes).toEqual([]);
    expect(result.warnings).toEqual([
      expect.stringContaining(`Could not inspect ${configPath}.bak`),
    ]);
  });
});
