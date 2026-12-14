import "../src/test-utils/prepare-compiled-subprocesses.js";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { runBuiltCli } from "./cli-json-stdout.test-support.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const homes = useAutoCleanupTempDirTracker(afterEach);
const markerHeader = "openclaw-workspace-attestation:v1\n2026-07-15T11:00:00.000Z\n";

async function createFixture() {
  const home = await fs.realpath(homes.make("openclaw-uninstall-workspaces-"));
  const state = path.join(home, "state");
  const config = path.join(state, "workspace-settings", "openclaw.json");
  const neighbor = path.join(path.dirname(config), "MEMORY.md");
  const main = path.join(state, "workspace-main");
  const support = path.join(state, "workspace-support");
  const files = [neighbor, path.join(main, "AGENTS.md"), path.join(support, "MEMORY.md")];
  for (const file of files) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `Retain ${path.basename(file)}`);
  }
  const writeConfig = (includeSupport: boolean) =>
    fs.writeFile(
      config,
      JSON.stringify({
        agents: {
          ownership: "explicit",
          entries: {
            main: { workspace: main },
            ...(includeSupport ? { support: { workspace: support } } : {}),
          },
        },
      }),
    );
  await writeConfig(true);
  const env: NodeJS.ProcessEnv = {
    OPENCLAW_HOME: home,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_TEST_FAST: undefined,
    XDG_CONFIG_HOME: path.join(home, "xdg-config"),
    XDG_CACHE_HOME: path.join(home, "xdg-cache"),
    XDG_DATA_HOME: path.join(home, "xdg-data"),
    XDG_STATE_HOME: path.join(home, "xdg-state"),
    XDG_RUNTIME_DIR: path.join(home, "xdg-runtime"),
  };
  await fs.mkdir(env.XDG_RUNTIME_DIR!, { mode: 0o700 });
  const run = (...extra: string[]) => {
    const result = runBuiltCli(
      home,
      ["uninstall", "--state", "--yes", "--non-interactive", ...extra],
      env,
      { inheritEnvironment: false },
    );
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return result;
  };
  return { home, state, config, neighbor, main, support, files, writeConfig, run };
}

async function contents(files: string[]) {
  return Promise.all(files.map((file) => fs.readFile(file, "utf8")));
}

async function expectMissing(file: string) {
  await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
}

it.for(["missing", "reduced", "dangling"] as const)(
  "built uninstall preserves workspaces through %s-config retry",
  async (kind, context) => {
    const fixture = await createFixture();
    const before = await contents(fixture.files);
    const stateFile = path.join(fixture.state, "retired-state.bin");
    await fs.writeFile(stateFile, "remove selected state");
    const historicalClaim = path.join(
      fixture.home,
      ".clawdbot",
      "workspace-attestations",
      `${createHash("sha256").update(fixture.support).digest("hex")}.attested.doctor-importing`,
    );
    await fs.mkdir(path.dirname(historicalClaim), { recursive: true });
    await fs.writeFile(historicalClaim, "truncated configured-workspace claim");

    expect(fixture.run().stdout).toContain("CLI removal instructions:");
    await expectMissing(fixture.config);
    await expectMissing(stateFile);
    await expectMissing(historicalClaim);
    expect(await contents(fixture.files)).toEqual(before);
    if (kind === "reduced") {
      await fixture.writeConfig(false);
    } else if (kind === "dangling") {
      try {
        await fs.symlink(path.join(fixture.home, "missing-config.json"), fixture.config, "file");
      } catch (error) {
        if (
          process.platform === "win32" &&
          ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
        ) {
          context.skip();
          return;
        }
        throw error;
      }
    }
    const markers = path.join(fixture.state, "workspace-attestations");
    await fs.mkdir(markers);
    await fs.writeFile(path.join(markers, `${"a".repeat(64)}.attested`), markerHeader);
    await fs.writeFile(
      path.join(markers, `${"b".repeat(64)}.attested.doctor-importing`),
      markerHeader,
    );

    const preview = fixture.run("--dry-run");
    expect(preview.stdout).toContain("[dry-run] remove");
    expect(preview.stdout).toContain("workspace-main");
    expect(preview.stdout).toContain("workspace-support");
    expect(await contents(fixture.files)).toEqual(before);
    await expect(fs.readdir(markers)).resolves.toHaveLength(2);
    fixture.run();
    await expectMissing(fixture.config);
    await expectMissing(markers);
    expect(await contents(fixture.files)).toEqual(before);

    fixture.run("--workspace");
    for (const file of fixture.files) {
      await expectMissing(file);
    }
  },
);

it("built uninstall preserves discovered link targets and removes only identity-owned claims", async (context) => {
  const fixture = await createFixture();
  await fs.rm(fixture.support, { recursive: true });
  const external = path.join(fixture.home, "external-workspace");
  const externalNotes = path.join(external, "MEMORY.md");
  const externalState = path.join(external, "openclaw-workspace-state.json");
  const externalMarker = `${external}.attested`;
  await fs.mkdir(external);
  await fs.writeFile(externalNotes, "External workspace notes");
  await fs.writeFile(externalState, '{"version":1}\n');
  await fs.writeFile(externalMarker, markerHeader);
  try {
    await fs.symlink(external, fixture.support, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (
      process.platform === "win32" &&
      ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
    ) {
      context.skip();
      return;
    }
    throw error;
  }
  await fixture.writeConfig(false);
  const linkValue = await fs.readlink(fixture.support);
  const markers = path.join(fixture.state, "workspace-attestations");
  const userDirectory = path.join(markers, `${"a".repeat(64)}.attested`, "MEMORY.md");
  const userFile = path.join(markers, `${"b".repeat(64)}.attested`);
  await fs.mkdir(path.dirname(userDirectory), { recursive: true });
  await fs.writeFile(userDirectory, "Nested user notes");
  await fs.writeFile(userFile, "Foreign user content");
  // Shipped legacy markers used the SHA-256 of the absolute workspace path.
  const claims = [fixture.support, external].map((workspace) =>
    path.join(
      markers,
      `${createHash("sha256").update(path.resolve(workspace)).digest("hex")}.attested.doctor-importing`,
    ),
  );
  for (const claim of claims) {
    await fs.writeFile(claim, "truncated owned claim");
  }
  const retained = [
    fixture.neighbor,
    externalNotes,
    externalState,
    externalMarker,
    userDirectory,
    userFile,
  ];
  const before = await contents(retained);

  const preview = fixture.run("--dry-run");
  expect(preview.stdout).toContain("workspace-support");
  expect(await contents(retained)).toEqual(before);
  for (const claim of claims) {
    await expect(fs.readFile(claim, "utf8")).resolves.toBe("truncated owned claim");
  }
  fixture.run();
  await expectMissing(fixture.config);
  for (const claim of claims) {
    await expectMissing(claim);
  }
  await expect(fs.readlink(fixture.support)).resolves.toBe(linkValue);
  expect(await contents(retained)).toEqual(before);
  fixture.run("--dry-run");
  fixture.run();
  expect(await contents(retained)).toEqual(before);

  fixture.run("--workspace");
  await expectMissing(fixture.support);
  await expectMissing(userDirectory);
  await expectMissing(userFile);
  expect(await contents([externalNotes, externalState, externalMarker])).toEqual(
    before.slice(1, 4),
  );
});

it.skipIf(process.platform === "win32")(
  "built uninstall preserves an unconfigured looping link and its healthy sibling",
  async () => {
    const fixture = await createFixture();
    await fs.rm(fixture.support, { recursive: true });
    await fs.symlink("workspace-support", fixture.support, "dir");
    await fixture.writeConfig(false);
    const claim = path.join(
      fixture.state,
      "workspace-attestations",
      `${createHash("sha256").update(path.resolve(fixture.support)).digest("hex")}.attested.doctor-importing`,
    );
    await fs.mkdir(path.dirname(claim));
    await fs.writeFile(claim, "truncated owned claim");
    const mainFile = path.join(fixture.main, "AGENTS.md");
    const before = await fs.readFile(mainFile, "utf8");

    const preview = fixture.run("--dry-run");
    expect(preview.stdout).toContain("workspace-support");
    fixture.run();
    await expectMissing(fixture.config);
    await expectMissing(claim);
    await expect(fs.readlink(fixture.support)).resolves.toBe("workspace-support");
    await expect(fs.readFile(mainFile, "utf8")).resolves.toBe(before);
    fixture.run();
    await expect(fs.readlink(fixture.support)).resolves.toBe("workspace-support");
    fixture.run("--workspace");
    await expectMissing(fixture.support);
    await expectMissing(mainFile);
  },
);
