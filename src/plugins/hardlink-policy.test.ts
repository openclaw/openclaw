import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginStatFacts } from "./plugin-cache-files.types.js";

const statOverrides = new Map<string, Partial<PluginStatFacts>>();
vi.mock("./plugin-cache-files.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./plugin-cache-files.js")>();
  return {
    ...actual,
    pluginCacheStatSync: (targetPath: string) => {
      const override = statOverrides.get(targetPath);
      return override
        ? ({ isDirectory: () => true, ...override } as PluginStatFacts)
        : actual.pluginCacheStatSync(targetPath);
    },
  };
});

const { isTrustedNixStorePluginRoot, shouldRejectHardlinkedPluginFiles } =
  await import("./hardlink-policy.js");

const nixEnv: NodeJS.ProcessEnv = { OPENCLAW_NIX_MODE: "1" };
const fakeStoreRoot = "/nix/store/openclaw-test-plugin-0000";

function rejectsConfigPlugin(rootDir: string, env: NodeJS.ProcessEnv) {
  return shouldRejectHardlinkedPluginFiles({ origin: "config", rootDir, env });
}

// The Node binary's store output, when this host runs Node from a multi-user Nix store.
function realImmutableStoreRoot(): string | undefined {
  const root = fs.realpathSync(process.execPath).split(path.sep).slice(0, 4).join(path.sep);
  if (!root.startsWith("/nix/store/")) {
    return undefined;
  }
  const stat = fs.statSync(root);
  if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) {
    return undefined;
  }
  try {
    fs.accessSync(root, fs.constants.W_OK);
    return undefined;
  } catch {
    return root;
  }
}

describe("plugin hardlink policy", () => {
  afterEach(() => {
    statOverrides.clear();
  });

  it("does not reject bundled plugin files", () => {
    expect(
      shouldRejectHardlinkedPluginFiles({ origin: "bundled", rootDir: "/tmp/plugin", env: {} }),
    ).toBe(false);
  });

  it("rejects hardlinked plugin files outside the Nix store in either mode", () => {
    expect(rejectsConfigPlugin("/tmp/plugin", {})).toBe(true);
    expect(rejectsConfigPlugin("/tmp/plugin", nixEnv)).toBe(true);
    expect(rejectsConfigPlugin("/nix/storefront/plugin", nixEnv)).toBe(true);
  });

  it("allows hardlinked Nix-store plugin files in Nix mode", () => {
    expect(rejectsConfigPlugin(fakeStoreRoot, nixEnv)).toBe(false);
  });

  it("allows hardlinks under a root-owned read-only store path without Nix mode", () => {
    statOverrides.set(fakeStoreRoot, { uid: 0, mode: 0o40555 });
    expect(rejectsConfigPlugin(fakeStoreRoot, {})).toBe(false);
  });

  it.each([
    { name: "missing", stat: undefined },
    { name: "user-owned", stat: { uid: 1000, mode: 0o40555 } },
    { name: "group-writable", stat: { uid: 0, mode: 0o40775 } },
    { name: "non-directory", stat: { uid: 0, mode: 0o100444, isDirectory: () => false } },
  ])("rejects hardlinks under a $name store path without Nix mode", ({ stat }) => {
    if (stat) {
      statOverrides.set(fakeStoreRoot, stat);
    }
    expect(rejectsConfigPlugin(fakeStoreRoot, {})).toBe(true);
  });

  it("keeps the ownership exception limited to Nix mode", () => {
    statOverrides.set(fakeStoreRoot, { uid: 0, mode: 0o40555 });
    expect(isTrustedNixStorePluginRoot({ rootDir: fakeStoreRoot, env: nixEnv })).toBe(true);
    expect(isTrustedNixStorePluginRoot({ rootDir: fakeStoreRoot, env: {} })).toBe(false);
    expect(isTrustedNixStorePluginRoot({ rootDir: "/nix/storefront", env: nixEnv })).toBe(false);
  });

  const realStoreRoot = realImmutableStoreRoot();
  it.runIf(realStoreRoot)("allows hardlinks under a real read-only store path", () => {
    expect(rejectsConfigPlugin(realStoreRoot!, {})).toBe(false);
    expect(isTrustedNixStorePluginRoot({ rootDir: realStoreRoot!, env: {} })).toBe(false);
  });
});
