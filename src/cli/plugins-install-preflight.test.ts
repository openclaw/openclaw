import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import { parseGitPluginSpec } from "../plugins/git-source-spec.js";
import { resolvePluginInstallSourcePlan } from "../plugins/install-source-plan.js";
import * as fixture from "./plugins-cli-test-helpers.js";

const { withPluginLifecycleLeaseMock } = vi.hoisted(() => ({
  withPluginLifecycleLeaseMock: vi.fn(),
}));

vi.mock("../plugins/plugin-lifecycle-lease.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-lifecycle-lease.js")>()),
  withPluginLifecycleLease: withPluginLifecycleLeaseMock,
  withPluginLifecycleLeaseAsync: withPluginLifecycleLeaseMock,
  hasPluginLifecycleLease: () => false,
}));

const install = (...args: string[]) =>
  fixture.runPluginsCommand(["plugins", "install", ...args, "--force"]);
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

async function expectRejected(args: string[], error: string) {
  await expect(install(...args)).rejects.toThrow("__exit__:1");
  expect(fixture.runtimeErrors.at(-1)).toContain(error);
  for (const effect of [
    withPluginLifecycleLeaseMock,
    fixture.readConfigFileSnapshotForWriteMock,
    fixture.promptYesNoMock,
    fixture.installPluginFromClawHubMock,
    fixture.installPluginFromGitSpecMock,
    fixture.installPluginFromMarketplaceMock,
    fixture.installPluginFromNpmPackArchiveMock,
    fixture.installPluginFromNpmSpecMock,
    fixture.installPluginFromPathMock,
    fixture.installHooksFromNpmSpecMock,
    fixture.installHooksFromPathMock,
    fixture.configWriteMock,
  ]) {
    expect(effect).not.toHaveBeenCalled();
  }
}

describe("plugin install mutation-free preflight", () => {
  beforeEach(() => {
    fixture.resetPluginsCliTestState();
    withPluginLifecycleLeaseMock
      .mockReset()
      .mockImplementation(
        async (_options: unknown, run: (lease: unknown) => Promise<unknown>) =>
          await run({ assertOwned: vi.fn(), assertCurrent: vi.fn() }),
      );
  });

  it.each([
    { packageName: "@scope/demo", version: undefined },
    { packageName: "@scope/demo", version: "1.2.4" },
    { packageName: "@Scope/Demo", version: "Beta" },
  ])(
    "prefers the scoped registry spec $packageName with selector $version over a matching path",
    ({ packageName, version }) => {
      const raw = version ? `${packageName}@${version}` : packageName;
      const root = tempDirs.make("plugin-scoped-install-");
      fs.mkdirSync(path.join(root, raw), { recursive: true });
      withUserPathBaseDirectory(root, () => {
        expect(resolvePluginInstallSourcePlan({ raw, mode: "install" })).toMatchObject({
          request: { source: "clawhub", packageName, version },
        });
        expect(resolvePluginInstallSourcePlan({ raw: `./${raw}`, mode: "install" })).toMatchObject({
          request: { source: "local", path: path.join(root, raw) },
        });
      });
    },
  );

  it.each(["@scope/demo~local", "@scope/demo@beta/subdir"])(
    "keeps an existing path that is not a scoped ClawHub locator: %s",
    (raw) => {
      const root = tempDirs.make("plugin-scoped-install-");
      const localPath = path.join(root, raw);
      fs.mkdirSync(localPath, { recursive: true });
      withUserPathBaseDirectory(root, () => {
        expect(resolvePluginInstallSourcePlan({ raw, mode: "install" })).toMatchObject({
          request: { source: "local", path: localPath },
        });
      });
    },
  );

  it.each([false, true])("resolves a local archive file URL (localhost=%s)", async (localhost) => {
    const archive = path.join(tempDirs.make("plugin-file-url-"), "demo ü #%.tgz");
    fs.writeFileSync(archive, "fixture");
    const url = pathToFileURL(archive);
    if (localhost) {
      url.hostname = "localhost";
    }
    await expect(install(url.href)).rejects.toThrow("__exit__:1");
    expect(fixture.installPluginFromPathMock).toHaveBeenCalledWith(
      expect.objectContaining({ path: archive }),
    );
    expect(fixture.runtimeErrors.at(-1)).toContain("path install disabled in test");
  });

  it.skipIf(process.platform === "win32").each([
    { flags: [], mode: {} },
    { flags: ["--link"], mode: { dryRun: true } },
  ])(
    "installs the plugin a symlinked parent's `..` leads to, keeping its final link $flags",
    async ({ flags, mode }: { flags: string[]; mode: { dryRun?: boolean } }) => {
      const root = fs.realpathSync(tempDirs.make("plugin-symlink-parent-"));
      fs.mkdirSync(path.join(root, "physical", "nested"), { recursive: true });
      fs.mkdirSync(path.join(root, "physical", "plugin-real"));
      fs.symlinkSync("plugin-real", path.join(root, "physical", "plugin-b"));
      fs.mkdirSync(path.join(root, "plugin-b"));
      fs.symlinkSync(path.join(root, "physical", "nested"), path.join(root, "selected"));

      await expect(install(`${root}/selected/../plugin-b`, ...flags)).rejects.toThrow("__exit__:1");
      expect(fixture.installPluginFromPathMock).toHaveBeenCalledWith(
        expect.objectContaining({ path: path.join(root, "physical", "plugin-b"), ...mode }),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "names the typed path when a folder before `..` is missing",
    async () => {
      const root = fs.realpathSync(tempDirs.make("plugin-missing-parent-"));
      fs.mkdirSync(path.join(root, "plugin-b"));
      await expectRejected(
        [`${root}/missing/../plugin-b`],
        `Plugin path not found: ${root}/missing/../plugin-b (ENOENT`,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "plans the local Git repository a symlinked parent's `..` leads to",
    () => {
      const root = fs.realpathSync(tempDirs.make("plugin-git-symlink-parent-"));
      fs.mkdirSync(path.join(root, "physical", "nested"), { recursive: true });
      fs.mkdirSync(path.join(root, "physical", "repo"));
      fs.mkdirSync(path.join(root, "repo"));
      fs.symlinkSync(path.join(root, "physical", "nested"), path.join(root, "selected"));
      const selected = path.relative(process.cwd(), path.join(root, "selected"));

      expect(
        resolvePluginInstallSourcePlan({ raw: `git:${selected}/../repo`, mode: "install" }),
      ).toMatchObject({
        request: {
          source: "git",
          spec: `git:${pathToFileURL(path.join(root, "physical", "repo")).href}`,
        },
      });
    },
  );

  it("passes the full local Git tag to the installer", () => {
    const plan = resolvePluginInstallSourcePlan({ raw: "git:./demo#demo@1.2.3", mode: "install" });
    const git = plan.ok && plan.request.source === "git" && parseGitPluginSpec(plan.request.spec);
    expect(git).toMatchObject({
      url: pathToFileURL(path.resolve("demo")).href.replaceAll("@", "%40"),
      ref: "demo@1.2.3",
    });
  });

  it("resolves registered marketplace shorthand before ordinary source classification", async () => {
    fixture.resolveMarketplaceInstallShortcutMock.mockResolvedValue({
      ok: true,
      plugin: "superpowers",
      marketplaceSource: "claude-plugins-official",
    });

    await expect(install("superpowers@claude-plugins-official")).rejects.toThrow("__exit__:1");
    expect(fixture.runtimeErrors.at(-1)).toContain("marketplace install failed");

    expect(fixture.installPluginFromMarketplaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        marketplace: "claude-plugins-official",
        plugin: "superpowers",
      }),
    );
    expect(fixture.installPluginFromNpmSpecMock).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "win32")(
    "keeps literal @ ancestors through local Git transport",
    () => {
      const plan = resolvePluginInstallSourcePlan({
        raw: "git:C:/repos/team@acme/plugin.git",
        mode: "install",
      });
      expect(plan).toMatchObject({
        ok: true,
        request: { source: "git", spec: "git:file:///C:/repos/team%40acme/plugin.git" },
      });
      if (!plan.ok || plan.request.source !== "git") {
        throw new Error("Expected a Git source plan");
      }
      expect(parseGitPluginSpec(plan.request.spec)).toMatchObject({
        url: "file:///C:/repos/team%40acme/plugin.git",
        ref: undefined,
      });
    },
  );

  it.each([
    ...[" clawhub:demo@ ", "demo@", "@composio/composio@", "unknown:demo"].map(
      (raw): [string[], string] => [[raw], `Unsupported ClawHub plugin spec: ${raw}`],
    ),
    [["\t"], "Plugin install source must not be empty."],
    [["demo", "--marketplace", ""], "--marketplace requires a non-empty source."],
    [["demo", "--marketplace", "\t"], "--marketplace requires a non-empty source."],
    [
      ["demo", "--bundled", "--marketplace", "local/repo"],
      "Choose either --bundled or --marketplace.",
    ],
    [["unknown-bundled-fixture", "--bundled"], "Unknown bundled plugin: unknown-bundled-fixture"],
    [
      ["demo", "--marketplace", "local/repo", "--link"],
      "--link is not supported with --marketplace.",
    ],
    [
      ["demo", "--marketplace", "local/repo", "--pin"],
      "--pin is not supported with --marketplace.",
    ],
    [["git:github.com/acme/demo", "--link"], "--link is not supported with git: installs."],
    [["git:github.com/acme/demo", "--pin"], "--pin is not supported with git: installs."],
    [["clawhub:demo", "--pin"], "--pin is only supported with npm registry installs."],
    [
      ["npm-pack:/tmp/openclaw-plugin-preflight-test.tgz", "--pin"],
      "--pin is only supported with npm registry installs.",
    ],
    [[".", "--pin"], "--pin is only supported with npm registry installs."],
    [["npm:demo", "--link"], "--link requires a local path."],
    [["npm:"], "Unsupported npm plugin spec: missing package."],
    [["npm-pack:"], "Unsupported npm-pack plugin spec: missing archive path."],
    [["git:"], "unsupported git: plugin spec: git:"],
    [["file:openclaw-missing-plugin-preflight-test.js"], "Plugin path not found:"],
    [["./openclaw-missing-plugin-preflight-test.tgz"], "Plugin path not found:"],
  ] satisfies [string[], string][])("rejects %j before the lifecycle lease", expectRejected);
});
