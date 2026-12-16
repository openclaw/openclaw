import "../src/test-utils/prepare-compiled-subprocesses.js";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  const files = [
    neighbor,
    path.join(main, "AGENTS.md"),
    path.join(support, "MEMORY.md"),
    path.join(state, "workspace", "MEMORY.md"),
  ];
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
  const execute = (...extra: string[]) => {
    const result = runBuiltCli(
      home,
      ["uninstall", "--state", "--yes", "--non-interactive", ...extra],
      env,
      { inheritEnvironment: false },
    );
    expect(result.error, result.stderr).toBeUndefined();
    return result;
  };
  const run = (...extra: string[]) => {
    const result = execute(...extra);
    expect(result.status, result.stderr).toBe(0);
    return result;
  };
  return { home, state, config, neighbor, main, support, files, env, writeConfig, run, execute };
}

async function contents(files: string[]) {
  return Promise.all(files.map((file) => fs.readFile(file, "utf8")));
}

async function expectMissing(file: string) {
  await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
}

it("built reset previews newer schemas in the config-selected state without removing data", async () => {
  const fixture = await createFixture();
  const selectedState = path.join(fixture.home, "selected-state");
  const databasePath = path.join(selectedState, "state", "openclaw.sqlite");
  await fs.mkdir(path.dirname(databasePath), { recursive: true });
  {
    using db = new DatabaseSync(databasePath);
    db.exec("PRAGMA user_version = 9999");
  }
  await fs.writeFile(
    fixture.config,
    JSON.stringify({
      env: { vars: { OPENCLAW_STATE_DIR: selectedState } },
      agents: { ownership: "explicit", entries: { main: { workspace: fixture.main } } },
    }),
  );
  const before = await contents(fixture.files);
  const config = await fs.readFile(fixture.config);
  const database = await fs.readFile(databasePath);

  const result = runBuiltCli(
    fixture.home,
    ["reset", "--scope", "config+creds+sessions", "--yes", "--non-interactive", "--dry-run"],
    { ...fixture.env, OPENCLAW_STATE_DIR: undefined },
    { inheritEnvironment: false },
  );

  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain(`Skipping ${databasePath} (schema 9999;`);
  expect(result.stdout).toContain("[dry-run] Partial reset only; nothing was removed.");
  expect(await fs.readFile(databasePath)).toEqual(database);
  expect(await fs.readFile(fixture.config)).toEqual(config);
  expect(await contents(fixture.files)).toEqual(before);
});

it.for([
  "custom",
  "settings",
  "oauth",
  "include-oauth",
  "include-oauth-alias",
  "config-alias",
  "config-alias-oauth",
  "workspace-alias",
] as const)(
  "built uninstall retains the config needed for custom retries: %s",
  async (layout, context) => {
    const fixture = await createFixture();
    const custom = path.join(fixture.state, "projects", "team");
    await fs.mkdir(path.dirname(custom), { recursive: true });
    if (layout === "workspace-alias") {
      try {
        await fs.symlink(fixture.main, custom, process.platform === "win32" ? "junction" : "dir");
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
    } else {
      await fs.mkdir(custom);
    }
    const note = path.join(custom, "MEMORY.md");
    await fs.writeFile(note, "Custom workspace bytes survive repeated state cleanup");
    const selectedState = path.join(fixture.state, "retired-state.bin");
    await fs.writeFile(selectedState, "Remove ordinary selected state");
    const settings = path.dirname(fixture.config);
    let config = layout === "custom" ? path.join(custom, "openclaw.json") : fixture.config;
    let credentials: string | undefined;
    let credentialsAlias: string | undefined;
    if (layout === "oauth" || layout === "include-oauth") {
      credentials = path.join(settings, "credentials");
      await fs.mkdir(credentials);
      config = path.join(credentials, "openclaw.json");
      await fs.writeFile(path.join(credentials, "retired-token"), "Remove selected credentials");
      fixture.env.OPENCLAW_OAUTH_DIR = credentials;
    } else if (layout === "include-oauth-alias") {
      const outside = path.join(fixture.home, "external-oauth");
      credentials = path.join(outside, "credentials");
      credentialsAlias = path.join(fixture.state, "oauth-link");
      await fs.mkdir(credentials, { recursive: true });
      try {
        await fs.symlink(
          outside,
          credentialsAlias,
          process.platform === "win32" ? "junction" : "dir",
        );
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
      await fs.writeFile(path.join(credentials, "retired-token"), "Remove selected credentials");
      fixture.env.OPENCLAW_OAUTH_DIR = path.join(credentialsAlias, "credentials");
    } else if (layout === "config-alias" || layout === "config-alias-oauth") {
      const outside = path.join(fixture.home, "external-config");
      const link = path.join(settings, "config-link");
      await fs.mkdir(outside);
      try {
        await fs.symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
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
      config = path.join(link, "openclaw.json");
      if (layout === "config-alias-oauth") {
        credentials = outside;
        fixture.env.OPENCLAW_OAUTH_DIR = credentials;
        await fs.writeFile(path.join(credentials, "retired-token"), "Remove selected credentials");
      }
    }
    if (config !== fixture.config) {
      await fs.unlink(fixture.config);
    }
    const configData = {
      agents: { ownership: "explicit", entries: { main: { workspace: custom } } },
    };
    const includes: string[] = [];
    if (layout === "include-oauth" || layout === "include-oauth-alias") {
      const included = path.join(path.dirname(config), "agents.json5");
      await fs.writeFile(included, JSON.stringify(configData));
      await fs.writeFile(config, JSON.stringify({ $include: "agents.json5" }));
      includes.push(included);
    } else {
      await fs.writeFile(config, JSON.stringify(configData));
    }
    fixture.env.OPENCLAW_CONFIG_PATH = config;
    const files = [...fixture.files, note, ...includes];
    const before = await contents(files);
    const configBytes = await fs.readFile(config);
    const configPhysical = await fs.realpath(config);
    const expectPartial = (...args: string[]) => {
      const result = fixture.execute(...args);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout + result.stderr).toContain("Retained config");
      expect(result.stdout + result.stderr).toContain("the same OPENCLAW_CONFIG_PATH");
      expect(result.stdout + result.stderr).toContain("OPENCLAW_STATE_DIR, OPENCLAW_WORKSPACE_DIR");
      expect(result.stdout + result.stderr).toContain("other path-resolution environment context");
      expect(result.stdout + result.stderr).toContain("Move the custom workspaces outside");
    };
    for (let pass = 0; pass < 2; pass += 1) {
      expectPartial("--dry-run");
      expect(await contents(files)).toEqual(before);
      expect(await fs.readFile(config)).toEqual(configBytes);
      expectPartial();
      expect(await contents(files)).toEqual(before);
      expect(await fs.readFile(config)).toEqual(configBytes);
      await expectMissing(selectedState);
      if (credentials) {
        await expectMissing(path.join(credentials, "retired-token"));
      }
      if (credentialsAlias) {
        await expectMissing(credentialsAlias);
        await expectMissing(credentials!);
      }
    }
    fixture.run("--workspace");
    for (const file of files) {
      await expectMissing(file);
    }
    await expectMissing(config);
    await expectMissing(configPhysical);
  },
);

it("built uninstall still removes a directly external config for a custom workspace", async () => {
  const fixture = await createFixture();
  const workspace = path.join(fixture.state, "projects", "team");
  await fs.mkdir(workspace, { recursive: true });
  const note = path.join(workspace, "MEMORY.md");
  await fs.writeFile(note, "Keep custom workspace in this selected cleanup");
  const config = path.join(fixture.home, "external-config.json");
  await fs.writeFile(
    config,
    JSON.stringify({ agents: { ownership: "explicit", entries: { main: { workspace } } } }),
  );
  await fs.unlink(fixture.config);
  fixture.env.OPENCLAW_CONFIG_PATH = config;
  fixture.run();
  await expectMissing(config);
  expect(await fs.readFile(note, "utf8")).toBe("Keep custom workspace in this selected cleanup");
});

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

it("built uninstall lets state cleanup own credentials at the state root", async () => {
  const fixture = await createFixture();
  fixture.env.OPENCLAW_OAUTH_DIR = fixture.state;
  const selected = path.join(fixture.state, "selected-credentials.bin");
  await fs.writeFile(selected, "Selected credentials");
  const before = await contents(fixture.files);

  expect(fixture.run("--dry-run").stdout).toContain("[dry-run] remove");
  await expect(fs.readFile(selected, "utf8")).resolves.toBe("Selected credentials");
  fixture.run();
  await expectMissing(fixture.config);
  await expectMissing(selected);
  expect(await contents(fixture.files)).toEqual(before);
  fixture.run("--dry-run");
  fixture.run();
  expect(await contents(fixture.files)).toEqual(before);
  fixture.run("--workspace");
  for (const file of fixture.files) {
    await expectMissing(file);
  }
});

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

it.skipIf(process.platform === "win32").each(["workspace-support", "workspace-support/child"])(
  "built uninstall preserves a looping link through %s and its healthy sibling",
  async (target) => {
    const fixture = await createFixture();
    await fs.rm(fixture.support, { recursive: true });
    await fs.symlink(target, fixture.support, "dir");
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
    await expect(fs.readlink(fixture.support)).resolves.toBe(target);
    await expect(fs.readFile(mainFile, "utf8")).resolves.toBe(before);
    fixture.run();
    await expect(fs.readlink(fixture.support)).resolves.toBe(target);
    fixture.run("--workspace");
    await expectMissing(fixture.support);
    await expectMissing(mainFile);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["intermediate", "raw-parent", "raw-link-parent", "lock-parent"] as const)(
  "built uninstall retains %s workspace dependencies without retaining unrelated state",
  async (kind) => {
    const fixture = await createFixture();
    await fs.rm(fixture.support, { recursive: true });
    await fixture.writeConfig(false);
    const dependency = path.join(
      fixture.state,
      kind === "intermediate" ? "projects-current" : kind === "lock-parent" ? "tmp" : "pivot",
    );
    if (kind === "lock-parent") {
      fixture.env.OPENCLAW_OAUTH_DIR = dependency;
    }
    const external = path.join(fixture.home, "external");
    const actual =
      kind === "raw-parent" || kind === "lock-parent"
        ? path.join(fixture.state, kind === "lock-parent" ? "projects/support" : "actual")
        : path.join(external, kind === "intermediate" ? "support" : "actual");
    await fs.mkdir(actual, { recursive: true });
    const notes = path.join(actual, "MEMORY.md");
    await fs.writeFile(notes, "Reachable workspace notes");
    if (kind === "raw-parent" || kind === "lock-parent") {
      await fs.mkdir(dependency);
      await fs.writeFile(path.join(dependency, "discard.txt"), "unrelated pivot contents");
    } else {
      const target = kind === "intermediate" ? external : path.join(external, "nested");
      await fs.mkdir(target, { recursive: true });
      await fs.symlink(target, dependency);
    }
    await fs.symlink(
      kind === "intermediate"
        ? "projects-current/support"
        : kind === "lock-parent"
          ? "tmp/../projects/support"
          : "pivot/../actual",
      fixture.support,
    );
    const discard = path.join(fixture.state, "discard.txt");
    await fs.writeFile(discard, "unrelated state");

    const preview = fixture.run("--dry-run");
    expect(preview.stdout).toContain(path.basename(dependency));
    await expect(fs.readFile(discard, "utf8")).resolves.toBe("unrelated state");
    fixture.run();
    await expectMissing(fixture.config);
    await expectMissing(discard);
    await expect(fs.readFile(path.join(fixture.support, "MEMORY.md"), "utf8")).resolves.toBe(
      "Reachable workspace notes",
    );
    if (kind === "raw-parent" || kind === "lock-parent") {
      await expect(fs.readdir(dependency)).resolves.toEqual([]);
    }
    fixture.run();
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("Reachable workspace notes");
    fixture.run("--workspace");
    await expectMissing(fixture.support);
  },
);

it.skipIf(process.platform === "win32")(
  "built uninstall reports historical metadata refusal after completing safe selected cleanup",
  async () => {
    const fixture = await createFixture();
    const before = await contents(fixture.files);
    const foreign = path.join(fixture.home, "foreign-attestations");
    const historical = path.join(fixture.home, ".clawdbot", "workspace-attestations");
    await fs.mkdir(foreign);
    await fs.mkdir(path.dirname(historical), { recursive: true });
    await fs.symlink(foreign, historical);
    const claim = path.join(
      foreign,
      `${createHash("sha256").update(fixture.support).digest("hex")}.attested.doctor-importing`,
    );
    await fs.writeFile(claim, "Foreign historical claim");
    const stateFile = path.join(fixture.state, "discard.txt");
    const credentials = path.join(fixture.state, "credentials", "oauth.json");
    await fs.mkdir(path.dirname(credentials));
    await fs.writeFile(credentials, "Selected credentials");
    await fs.writeFile(stateFile, "Selected state");

    const preview = fixture.execute("--dry-run");
    expect(preview.status).toBe(1);
    await expect(fs.readFile(stateFile, "utf8")).resolves.toBe("Selected state");
    const result = fixture.execute();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/legacy|retired/i);
    await expectMissing(fixture.config);
    await expectMissing(stateFile);
    await expectMissing(credentials);
    expect(await contents(fixture.files)).toEqual(before);
    await expect(fs.readFile(claim, "utf8")).resolves.toBe("Foreign historical claim");
  },
);
