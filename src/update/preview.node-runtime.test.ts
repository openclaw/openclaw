import fs from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { beforeEach, expect, it, vi } from "vitest";
import { registerUpdateCli } from "../cli/update-cli.js";
import * as shared from "../cli/update-cli/shared.js";
import {
  installFreshUpdateFixture,
  writeFreshJson,
} from "../cli/update-cli/update-command-fresh.test-support.js";
import * as nodeService from "../daemon/node-service.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import * as gatewayService from "../daemon/service.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import * as packageMetadata from "../infra/update-check-package-target.js";
import { defaultRuntime } from "../runtime.js";

const A = "2026.12.9-beta.1";
const B = "2026.12.10";
const C = "2026.12.12-beta.1";
const { fixture } = installFreshUpdateFixture();
let command: GatewayServiceCommandConfig;
let runtimeDirectory: string;

beforeEach(() => {
  writeFreshJson(path.join(fixture.root, "package.json"), { name: "openclaw", version: A });
  fs.writeFileSync(path.join(fixture.root, "openclaw.mjs"), "");
  runtimeDirectory = path.join(process.env.OPENCLAW_STATE_DIR!, "node-runtime");
  command = {
    programArguments: [process.execPath, path.join(fixture.root, "openclaw.mjs"), "node", "run"],
    environment: { OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR! },
  };
  const node = nodeService.resolveNodeService();
  vi.spyOn(nodeService, "resolveNodeService").mockReturnValue({
    ...node,
    readCommand: vi.fn(async () => command),
    hasInstalledDefinition: vi.fn(async () => true),
  });
  const gateway = gatewayService.resolveGatewayService();
  vi.spyOn(gatewayService, "resolveGatewayService").mockReturnValue({
    ...gateway,
    hasInstalledDefinition: vi.fn(async () => false),
  });
  vi.mocked(shared.resolveTargetVersion).mockResolvedValue({ version: B });
  vi.mocked(packageMetadata.fetchNpmPackageTargetStatus).mockResolvedValue({
    version: B,
    nodeEngine: null,
    schemaVersions: { state: 16, agent: 19 },
  });
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
});

function snapshot(root: string) {
  if (!fs.existsSync(root)) {
    return [];
  }
  return listDirectoryTreeStrictSync(root).map(({ relativePath: name }) => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    return [
      name,
      stat.isSymbolicLink()
        ? [fs.readlinkSync(file), stat.mtimeMs]
        : stat.isFile()
          ? fs.readFileSync(file).toString("base64")
          : null,
    ];
  });
}

async function preview(json = true) {
  const program = new Command();
  registerUpdateCli(program);
  await program.parseAsync(
    ["update", "--dry-run", "--tag", B, "--no-restart", ...(json ? ["--json"] : [])],
    { from: "user" },
  );
}

function selectRuntime(selector: string | null, version: string) {
  const release = path.join(runtimeDirectory, "releases", version);
  const managed = path.join(release, "lib/node_modules/openclaw");
  fs.mkdirSync(path.join(managed, "dist"), { recursive: true });
  writeFreshJson(path.join(managed, "package.json"), { name: "openclaw", version });
  for (const file of ["openclaw.mjs", "node-host-launcher.mjs", "dist/entry.js"]) {
    fs.writeFileSync(path.join(managed, file), "");
  }
  if (selector) {
    fs.symlinkSync(
      release,
      path.join(runtimeDirectory, selector),
      process.platform === "win32" ? "junction" : "dir",
    );
  }
}

it.each([
  { selector: "current", version: C, expected: C, source: "managed" },
  { selector: "current.previous", version: C, expected: C, source: "managed" },
  { selector: "current", version: A, expected: B, source: "package" },
  { selector: "current", version: B, expected: B, source: "managed" },
  { selector: "current.before-focus-dec15", version: C, expected: B, source: "package" },
  { selector: null, version: C, expected: B, source: "package" },
])(
  "previews $selector/$version as $expected without changing selection",
  async ({ selector, version, expected, source }) => {
    selectRuntime(selector, version);
    const before = [snapshot(fixture.root), snapshot(process.env.OPENCLAW_STATE_DIR!)];
    await preview();
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        currentVersion: A,
        targetVersion: B,
        nodeRuntime: {
          version: expected,
          source,
          reason: expect.stringContaining("current launcher rules"),
        },
      }),
    );
    await preview(false);
    const text = vi.mocked(defaultRuntime.log).mock.calls.flat().join("\n");
    expect(text).toContain(`Current version: ${A}`);
    expect(text).toContain(`Target version: ${B}`);
    expect(text).toContain(`Next node runtime: ${expected} (${source})`);
    expect([snapshot(fixture.root), snapshot(process.env.OPENCLAW_STATE_DIR!)]).toEqual(before);
    expect(fs.existsSync(fixture.databasePath)).toBe(false);
  },
);

it.each(["verified", "missing", "relative"])(
  "previews a relative service state path with a %s working directory",
  async (context) => {
    const serviceDirectory = path.join(path.dirname(fixture.root), "service");
    command.workingDirectory =
      context === "verified" ? serviceDirectory : context === "relative" ? "service" : undefined;
    command.environment = { OPENCLAW_STATE_DIR: "state" };
    runtimeDirectory = path.join(serviceDirectory, "state", "node-runtime");
    selectRuntime("current", C);
    const home = path.dirname(fixture.root);
    const before = snapshot(home);
    await preview();
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeRuntime: {
          version: context === "verified" ? C : null,
          source: context === "verified" ? "managed" : "unknown",
          reason: expect.any(String),
        },
      }),
    );
    expect(snapshot(home)).toEqual(before);
    expect(fs.existsSync(fixture.databasePath)).toBe(false);
  },
);

it.each([0, 1])("previews a node-only Gateway trial with %s attempts", async (attempts) => {
  selectRuntime("current", C);
  const prefix = path.join(process.env.OPENCLAW_STATE_DIR!, "git-install");
  fs.mkdirSync(path.join(prefix, "releases"), { recursive: true });
  writeFreshJson(path.join(prefix, "releases", ".trial"), {
    v: 2,
    runId: "node-preview-trial",
    phase: "pending",
    target: "releases/candidate/openclaw",
    previous: path.relative(prefix, fixture.root),
    version: B,
    createdAt: Date.now(),
    attempts,
  });
  const before = [snapshot(fixture.root), snapshot(process.env.OPENCLAW_STATE_DIR!)];
  await preview();
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      nodeRuntime: {
        version: attempts === 0 ? C : null,
        source: attempts === 0 ? "managed" : "unknown",
        reason: expect.any(String),
      },
    }),
  );
  expect([snapshot(fixture.root), snapshot(process.env.OPENCLAW_STATE_DIR!)]).toEqual(before);
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
});

it.each(["foreign-package", "legacy-entry", "unverified-profile", "wrapper"])(
  "reports unknown for %s without changing state",
  async (scenario) => {
    if (scenario === "foreign-package") {
      const other = path.join(path.dirname(fixture.root), "other.mjs");
      fs.writeFileSync(other, "");
      command.programArguments[1] = other;
    } else if (scenario === "legacy-entry") {
      const entry = path.join(fixture.root, "dist/index.js");
      fs.mkdirSync(path.dirname(entry));
      fs.writeFileSync(entry, "");
      command.programArguments[1] = entry;
    } else if (scenario === "unverified-profile") {
      command.stateIdentityUnverified = true;
    } else {
      command.programArguments.unshift("/bin/sh");
    }
    const before = snapshot(fixture.root);
    await preview();
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        nodeRuntime: { version: null, source: "unknown", reason: expect.any(String) },
      }),
    );
    expect(snapshot(fixture.root)).toEqual(before);
    expect(fs.existsSync(fixture.databasePath)).toBe(false);
  },
);

it("leaves node runtime uninspected when the source config is malformed", async () => {
  const config = process.env.OPENCLAW_CONFIG_PATH!;
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, "{invalid");
  const readCommand = nodeService.resolveNodeService().readCommand;
  await preview();
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      nodeRuntime: {
        version: null,
        source: "unknown",
        reason: expect.stringContaining("configuration could not be read"),
      },
    }),
  );
  expect(readCommand).not.toHaveBeenCalled();
  expect(fs.readFileSync(config, "utf8")).toBe("{invalid");
  expect(fs.existsSync(fixture.databasePath)).toBe(false);
});
