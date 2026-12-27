import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createAgentExecSandboxFixture } from "./agent-exec-sandbox-backend.e2e.test-support.js";
import { verifyReleaseCli } from "./agent-exec-sandbox-release-layout.test-support.js";

it("binds the public release launcher to its physical build and screened revision", async ({
  onTestFinished,
}) => {
  const dirs = createTempDirTracker();
  onTestFinished(dirs.cleanup);
  const root = dirs.make("release-layout-");
  const cli = path.join(root, "openclaw.mjs");
  const commit = "a".repeat(40);
  const version = "1.2.3";
  const dist = path.join(root, "dist");
  await fs.mkdir(path.join(dist, "plugin-sdk"), { recursive: true });
  await Promise.all([
    fs.writeFile(cli, ""),
    fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({
        name: "openclaw",
        version,
        bin: { openclaw: "openclaw.mjs" },
        exports: { "./plugin-sdk/sandbox": { default: "./dist/plugin-sdk/sandbox.js" } },
      }),
    ),
    fs.writeFile(path.join(dist, "build-info.json"), JSON.stringify({ version, commit })),
    fs.writeFile(path.join(dist, "entry.js"), ""),
    fs.writeFile(path.join(dist, "plugin-sdk", "sandbox.js"), ""),
  ]);
  await expect(verifyReleaseCli(cli, commit)).resolves.toMatchObject({
    cli,
    commit,
    version,
    layout: "package",
  });
  for (const name of [".openclaw-lifecycle-pending", "dist/openclaw-install-guard"]) {
    const marker = path.join(root, name);
    await fs.writeFile(marker, "");
    await expect(verifyReleaseCli(cli, commit)).rejects.toThrow(
      `Unsettled package lifecycle: ${name}`,
    );
    await fs.unlink(marker);
  }
  await fs.mkdir(path.join(root, "src"));
  const sourceEntry = path.join(root, "src", "entry.ts");
  await fs.writeFile(sourceEntry, "");
  await expect(verifyReleaseCli(cli, commit)).resolves.toMatchObject({ layout: "built-source" });
  await fs.unlink(sourceEntry);
  await expect(verifyReleaseCli("", commit)).rejects.toThrow("absolute public launcher");
  await expect(verifyReleaseCli(cli, "b".repeat(40))).rejects.toThrow("revision differs");
  const alternateSpelling = cli.replaceAll(path.sep, "/");
  await expect(verifyReleaseCli(alternateSpelling, commit)).resolves.toMatchObject({ cli });
  const forwardingTarget = path.join(root, "active-slot.mjs");
  await fs.writeFile(forwardingTarget, "");
  await fs.mkdir(path.join(root, ".git"));
  await expect(verifyReleaseCli(cli, commit)).resolves.toMatchObject({ layout: "built-source" });
  for (const name of [".openclaw-launcher", ".git/openclaw-launcher"]) {
    const marker = path.join(root, name);
    await fs.writeFile(marker, forwardingTarget);
    await expect(verifyReleaseCli(cli, commit)).rejects.toThrow(
      `Release launcher forwarding marker: ${name}`,
    );
    await fs.unlink(marker);
  }
  const moved = path.join(root, "other-dist");
  await fs.rename(dist, moved);
  // A directory junction works on Windows without requiring symbolic-link privilege.
  await fs.symlink(moved, dist, "junction");
  await expect(verifyReleaseCli(cli, commit)).rejects.toThrow("Linked artifact dist/entry.js");
});

it("clears live discovery flags only in the explicitly selected CLI child", async ({
  onTestFinished,
}) => {
  const dirs = createTempDirTracker();
  onTestFinished(dirs.cleanup);
  onTestFinished(() => vi.unstubAllEnvs());
  vi.stubEnv("OPENCLAW_LIVE_TEST", "1");
  vi.stubEnv("OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR", "1");
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", "fixture-source-override");
  vi.stubEnv("OPENCLAW_DEV_SOURCE_ROOT", "other-checkout");
  const cli = path.join(dirs.make("release-launcher-"), "openclaw.mjs");
  await fs.writeFile(
    cli,
    `console.log(JSON.stringify({
    entry: process.argv[1],
    live: process.env.OPENCLAW_LIVE_TEST,
    trust: process.env.OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR,
    bundled: process.env.OPENCLAW_BUNDLED_PLUGINS_DIR,
    source: process.env.OPENCLAW_DEV_SOURCE_ROOT,
    config: process.env.OPENCLAW_CONFIG_PATH,
  }));`,
  );
  const release = await createAgentExecSandboxFixture(dirs.make("release-child-"), cli);
  const result = await release.launch("release child environment", []);
  expect(JSON.parse(result.stdout)).toEqual({
    entry: cli,
    config: release.env(5_000).OPENCLAW_CONFIG_PATH,
  });
  expect(release.env(30_000).OPENCLAW_LIVE_TEST).toBeUndefined();
  const ordinary = await createAgentExecSandboxFixture(dirs.make("source-child-"));
  expect(ordinary.env(5_000).OPENCLAW_LIVE_TEST).toBe("1");
  expect(process.env.OPENCLAW_LIVE_TEST).toBe("1");
});
