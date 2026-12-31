import { afterEach, expect, it, vi } from "vitest";
import { mockProcessPlatform, withRestoredMocks } from "../test-utils/vitest-spies.js";
import { assertNpxSetupReady, npxSetupHint } from "./install-completeness.js";

const probe = vi.hoisted(() => vi.fn());
vi.mock("@openclaw/fs-safe/config", async (original) => ({
  ...(await original<typeof import("@openclaw/fs-safe/config")>()),
  getFsSafeNativeStatus: probe,
}));

const key = "3f9c1a2b4d5e6789";
const location = `file:///cache%20with%20spaces/_npx/${key}/node_modules/openclaw/dist/entry.js`;
const packageName = "@openclaw/fs-safe-darwin-arm64";

function withRuntime(platform: NodeJS.Platform, bun: string | undefined, run: () => Promise<void>) {
  // The same tests run under Node and Bun. npm exec uses Node even on a Bun test worker.
  const versions = { ...process.versions, bun };
  return withRestoredMocks(
    [mockProcessPlatform(platform), vi.spyOn(process, "versions", "get").mockReturnValue(versions)],
    run,
  );
}

afterEach(() => {
  probe.mockReset();
});

it("names the missing macOS helper and targets only this npx entry", async () => {
  probe.mockResolvedValue({ reason: "package-missing", packageName });
  await withRuntime("darwin", undefined, async () => {
    await expect(assertNpxSetupReady(location)).rejects.toMatchObject({
      name: "ExpectedCliError",
      humanOutput: expect.stringContaining(packageName),
      machineOutput: expect.stringContaining(`\n  npm cache npx rm ${key}\n`),
      message: expect.not.stringContaining("_npx/"),
    });
  });
  expect(probe).toHaveBeenCalledWith({ probe: true });
});

it("reuses Doctor's probe to explain the same npx recovery without throwing", async () => {
  await withRuntime("darwin", undefined, async () => {
    const hint = await npxSetupHint(location, {
      mode: "auto",
      modeSource: "default",
      reason: "package-missing",
      packageName,
      loaded: false,
      target: "darwin-arm64",
    });
    expect(hint).toContain(`npm cache npx rm ${key}`);
    expect(hint).toContain("--cache or npm_config_cache");
  });
  expect(probe).not.toHaveBeenCalled();
});

it.each(["loaded", "disabled", "load-failed", "unsupported-target"])(
  "does not diagnose an omitted package when fs-safe reports %s",
  async (reason) => {
    probe.mockResolvedValue({ reason, packageName });
    await withRuntime("darwin", undefined, () => assertNpxSetupReady(location));
    expect(probe).toHaveBeenCalledOnce();
  },
);

it("leaves Bun, other platforms, ordinary installs and invalid cache keys alone", async () => {
  await withRuntime("darwin", "fixture", () => assertNpxSetupReady(location));
  await withRuntime("linux", undefined, () => assertNpxSetupReady(location));
  await withRuntime("darwin", undefined, async () => {
    await assertNpxSetupReady("file:///opt/lib/node_modules/openclaw/dist/entry.js");
    await assertNpxSetupReady(location.replace(key, "bad-key"));
  });
  expect(probe).not.toHaveBeenCalled();
});
