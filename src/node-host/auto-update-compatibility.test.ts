import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writePackageDistInventory } from "../../scripts/lib/package-dist-inventory.js";
import { PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH } from "../../scripts/lib/package-lifecycle-marker.mjs";
import { requireNodeTool } from "../../test/helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { UpdateCommandExecutor } from "../cli/update-cli/update-command-executor.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { resolveBundledNpmCommand } from "../infra/npm-command.js";
import type { NpmSpecResolution } from "../infra/npm-registry-spec.js";
import * as tmpOpenClawDir from "../infra/tmp-openclaw-dir.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../infra/update-npm-prefix.js";
import type { prepareGitCandidateNodeRuntime } from "../infra/update-runner-git-node-preflight.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { preflightOpenClawDatabaseSchemas } from "../state/openclaw-database-preflight.js";
import { snapshotPreflightSourceManifest } from "../state/openclaw-database-preflight.test-support.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { assertNodeRuntimeUpdateCompatible } from "./auto-update-compatibility.js";
import { prepareNodeRuntimeUpdate } from "./auto-update-install.js";
import {
  nodeUpdateMetadata,
  useNodeUpdateRuntime,
  writeNodeUpdateCandidate,
} from "./auto-update.test-support.js";

type CommandOptions = Parameters<typeof import("../process/exec.js").runCommandWithTimeout>[1];

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  pack: vi.fn(),
  command: vi.fn(),
  assertCurrent: vi.fn(),
  nodeRuntime: vi.fn<typeof prepareGitCandidateNodeRuntime>(),
}));

vi.mock("../cli/update-cli/update-command-executor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/update-cli/update-command-executor.js")>()),
  withUpdateCommandExecutor: async (
    _runId: string,
    operation: (executor: UpdateCommandExecutor) => Promise<unknown>,
  ) => operation({ enter: async () => ({ assertCurrent: mocks.assertCurrent }) }),
}));
vi.mock("../infra/install-source-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-source-utils.js")>()),
  resolveNpmSpecMetadata: mocks.resolve,
  packNpmSpecToArchive: mocks.pack,
}));
vi.mock("../process/exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/exec.js")>()),
  runCommandWithTimeout: mocks.command,
}));
vi.mock("../infra/update-runner-git-node-preflight.js", () => ({
  prepareGitCandidateNodeRuntime: mocks.nodeRuntime,
}));
vi.mock("../state/openclaw-database-preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-database-preflight.js")>()),
  preflightOpenClawDatabaseSchemas: vi.fn(async () => ({ incompatible: [], indeterminate: [] })),
}));

const VERSION = nodeUpdateMetadata.version;
const metadata: NpmSpecResolution = nodeUpdateMetadata;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const prepare = (stateDir: string) =>
  prepareNodeRuntimeUpdate({ targetVersion: VERSION, stateDir });
const readPackage = async (root: string): Promise<unknown> =>
  JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const expectAbsent = (file: string) =>
  expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
const commandResult = (stdout: string, code = 0, stderr = "") => ({ code, stdout, stderr });

function expectNoNpm() {
  expect(mocks.resolve).not.toHaveBeenCalled();
  expect(mocks.pack).not.toHaveBeenCalled();
}

it.each(["2027.1.1-a.tgz", "2027.1.1-a.tar", "2027.1.1+a.TAR.GZ"])(
  "refuses archive-shaped node update version %s before package preparation",
  async (targetVersion) => {
    const stateDir = tempDirs.make("openclaw-node-version-");
    await expect(prepareNodeRuntimeUpdate({ targetVersion, stateDir })).rejects.toThrow(
      "exact published OpenClaw version",
    );
    expectNoNpm();
  },
);

async function writeCandidate(packageRoot: string, version = VERSION): Promise<void> {
  await writeNodeUpdateCandidate(packageRoot, version);
  await writePackageDistInventory(packageRoot);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.nodeRuntime.mockResolvedValue({ env: {} });
  mocks.resolve.mockResolvedValue({ ok: true, metadata });
  mocks.pack.mockImplementation(async ({ cwd }: { cwd: string }) => {
    const archivePath = path.join(cwd, "openclaw.tgz");
    await writeCandidate(path.join(cwd, "package"));
    await promisify(execFile)("tar", ["-czf", "openclaw.tgz", "package"], { cwd });
    return { ok: true, archivePath, metadata };
  });
  mocks.command.mockRejectedValue(new Error("Unexpected external command"));
});
describe("candidate node runtime and database compatibility", () => {
  useNodeUpdateRuntime();
  let fixture: Awaited<ReturnType<typeof createCompatibilityFixture>>;
  beforeEach(async () => {
    fixture = await createCompatibilityFixture(tempDirs.make("openclaw-node-compat-"));
  });
  afterEach(() => vi.restoreAllMocks());
  function preflightResult(status = "exact", code = 0, reason?: string) {
    return commandResult(
      JSON.stringify({ schema: "openclaw.state-schema-preflight.v1", status, reason }),
      code,
    );
  }

  async function createCompatibilityFixture(directory: string) {
    const stateDir = path.join(directory, "node-state");
    const packageRoot = path.join(directory, "candidate");
    await writeNodeUpdateCandidate(packageRoot);
    const statePath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir });
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    const { DatabaseSync } = requireNodeSqlite();
    using database = new DatabaseSync(statePath);
    database.exec("CREATE TABLE agent_databases (agent_id TEXT, path TEXT);");
    database
      .prepare("INSERT INTO agent_databases VALUES (?, ?)")
      .run("removed", "removed-agent.sqlite");
    return { stateDir, packageRoot, statePath };
  }

  describe("candidate node runtime compatibility", () => {
    it.each([
      { runtime: "renamed Node", accepted: true },
      { runtime: "Node", accepted: false },
      { runtime: "Bun", accepted: true },
    ])("checks the candidate against its $runtime host", async ({ runtime, accepted }) => {
      const system =
        runtime === "renamed Node"
          ? vi.spyOn(runtimePaths, "resolveSystemNodeInfo").mockResolvedValue(null)
          : undefined;
      Object.defineProperty(process, "versions", {
        value: {
          ...process.versions,
          node: runtime === "renamed Node" ? "26.12.1" : process.versions.node,
          bun: runtime === "Bun" ? "1.4.3" : undefined,
        },
      });
      if (runtime === "renamed Node") {
        const { prepareGitCandidateNodeRuntime: prepareRuntime } = await vi.importActual<
          typeof import("../infra/update-runner-git-node-preflight.js")
        >("../infra/update-runner-git-node-preflight.js");
        mocks.nodeRuntime.mockImplementation(prepareRuntime);
        vi.stubEnv("PATH", "");
        Object.defineProperty(process, "execPath", { value: path.resolve("fixture", "node26") });
      } else {
        mocks.nodeRuntime.mockResolvedValue({
          step: {
            name: "preflight-node-runtime",
            command: "check Node",
            cwd: "/fixture",
            durationMs: 0,
            exitCode: 1,
            stderrTail: "No system Node was found.",
          },
        });
      }
      await fs.rm(fixture.statePath);
      const compatible = assertNodeRuntimeUpdateCompatible(fixture);
      await (accepted
        ? expect(compatible).resolves.toBeUndefined()
        : expect(compatible).rejects.toThrow("No system Node was found."));
      if (runtime === "renamed Node") {
        expect(system).not.toHaveBeenCalled();
      }
    });
  });

  it("waits for shared agent sessions until this machine's databases are readable", async () => {
    await fs.rm(fixture.statePath);
    const agentPath = path.join(fixture.stateDir, "agents/main/agent/openclaw-agent.sqlite");
    await fs.mkdir(path.dirname(agentPath), { recursive: true });
    const { DatabaseSync } = requireNodeSqlite();
    const setVersion = (version: number) => {
      using agent = new DatabaseSync(agentPath);
      agent.exec(
        `PRAGMA user_version = ${version}; CREATE TABLE IF NOT EXISTS probe (value TEXT);`,
      );
    };
    setVersion(OPENCLAW_AGENT_SCHEMA_VERSION - 1);
    const sharing = { ...fixture, agentSessionConfig: {} };

    const physicalAgentPath = await fs.realpath(agentPath);
    await expect(assertNodeRuntimeUpdateCompatible(sharing)).rejects.toThrow(
      `this node shares sessions from ${physicalAgentPath}`,
    );
    await assertNodeRuntimeUpdateCompatible(fixture);

    setVersion(OPENCLAW_AGENT_SCHEMA_VERSION);
    await assertNodeRuntimeUpdateCompatible(sharing);
  });

  describe("candidate node database compatibility", () => {
    it("preserves the inspection reason while refusing an unchecked database", async () => {
      const reason = "Directory $HOME is writable by group or others and has no sticky bit.";
      vi.mocked(preflightOpenClawDatabaseSchemas).mockResolvedValueOnce({
        incompatible: [],
        indeterminate: [{ kind: "state", path: fixture.statePath, reason }],
      });

      await expect(assertNodeRuntimeUpdateCompatible(fixture)).rejects.toThrow(reason);
    });

    it("checks a private copy of node state and ignores registered agent databases", async () => {
      const { DatabaseSync } = requireNodeSqlite();
      using state = new DatabaseSync(fixture.statePath);
      const agentPath = path.join(fixture.stateDir, "agent.sqlite");
      using agent = new DatabaseSync(agentPath);
      agent.exec("PRAGMA user_version = 1; CREATE TABLE unrelated (value TEXT);");
      state.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE wal_probe (value TEXT);
        INSERT INTO wal_probe VALUES ('discard'), ('committed-wal');
        DELETE FROM wal_probe WHERE rowid = 1;
      `);
      state.prepare("INSERT INTO agent_databases VALUES (?, ?)").run("active", agentPath);
      const before = snapshotPreflightSourceManifest(fixture.stateDir);
      let copiedPath = "";
      mocks.command.mockImplementation(async (argv: string[]) => {
        expect(argv).toContain(path.join(fixture.packageRoot, "openclaw.mjs"));
        expect(argv[argv.indexOf("database") + 1]).toBe("preflight");
        copiedPath = argv[argv.indexOf("database") + 2] ?? "";
        expect(copiedPath).not.toBe(fixture.statePath);
        for (const suffix of ["-wal", "-shm", "-journal"]) {
          await expectAbsent(`${copiedPath}${suffix}`);
        }
        using snapshot = new DatabaseSync(copiedPath, { readOnly: true });
        expect(snapshot.prepare("SELECT rowid, value FROM wal_probe").all()).toEqual([
          { rowid: 2, value: "committed-wal" },
        ]);
        return preflightResult();
      });

      await assertNodeRuntimeUpdateCompatible(fixture);

      expect(preflightOpenClawDatabaseSchemas).toHaveBeenCalledWith(
        expect.objectContaining({ scope: "state" }),
      );
      expect(mocks.command).toHaveBeenCalledOnce();
      expect(snapshotPreflightSourceManifest(fixture.stateDir)).toEqual(before);
      await expectAbsent(copiedPath);
    });

    it.each([
      ["incompatible", 1, "unexpected column"],
      ["startup-repairable", 0, "required startup repair"],
    ] as const)(
      "defers %s without changing source state or retaining its private copy",
      async (status, code, reason) => {
        const before = await fs.readFile(fixture.statePath);
        let copiedPath = "";
        mocks.command.mockImplementation(async (argv: string[]) => {
          copiedPath = argv[argv.indexOf("database") + 2] ?? "";
          return preflightResult(status, code, reason);
        });
        await expect(assertNodeRuntimeUpdateCompatible(fixture)).rejects.toThrow(reason);
        expect(await fs.readFile(fixture.statePath)).toEqual(before);
        await expectAbsent(copiedPath);
      },
    );
  });
});

describe("Bun private node runtime installation", () => {
  useNodeUpdateRuntime("bun", "linux");
  const archive = Buffer.from("synthetic registry archive");
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const registryUrl = "http://127.0.0.1:4873/";
  const tarballUrl = `${registryUrl}openclaw/-/openclaw-${VERSION}.tgz`;
  const fetchMock = vi.fn<typeof fetch>();

  function serveManifest(dist = { integrity, tarball: tarballUrl }) {
    fetchMock.mockResolvedValueOnce(
      Response.json({
        name: "openclaw",
        version: VERSION,
        openclaw: metadata.packageOpenClaw,
        dist,
      }),
    );
    fetchMock.mockResolvedValueOnce(new Response(archive));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_UPDATE_PACKAGE_SPEC", "openclaw");
    vi.stubEnv("NPM_CONFIG_REGISTRY", registryUrl);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("prepares and retains a Bun generation without npm or user-global bins", async () => {
    const stateDir = tempDirs.make("openclaw-node-bun-");
    serveManifest();
    mocks.command.mockImplementation(
      async (argv: string[], options: { env: NodeJS.ProcessEnv; cwd?: string }) => {
        if (options.cwd) {
          await fs.access(options.cwd);
        }
        const { BUN_INSTALL_GLOBAL_DIR: project, BUN_INSTALL_BIN: bin } = options.env;
        if (argv.join(" ") === [process.execPath, "pm", "bin", "-g"].join(" ")) {
          await fs.access(path.join(project!, "package.json"));
          return commandResult(`${bin}\n`);
        }
        if (argv[0] === process.execPath && argv[1] === "add" && project && bin) {
          expect(argv).toEqual(expect.arrayContaining(["-g", "--trust"]));
          const archiveSpec = argv.find((arg) => arg.startsWith("openclaw@file:"));
          expect(archiveSpec).toBeDefined();
          expect(await fs.readFile(archiveSpec!.slice("openclaw@file:".length))).toEqual(archive);
          const root = path.join(project, "node_modules", "openclaw");
          await writeCandidate(root);
          await fs.symlink(path.join(root, "openclaw.mjs"), path.join(bin, "openclaw"));
          return commandResult("installed");
        }
        throw new Error(`Unexpected external command: ${argv.join(" ")}`);
      },
    );

    const candidate = await prepare(stateDir);
    expect(candidate).toMatchObject({ version: VERSION, integrity });
    expect(candidate.packageRoot).toBe(
      path.join(candidate.runtimeRoot, "lib", "node_modules", "openclaw"),
    );
    expectNoNpm();
    for (const [, options] of mocks.command.mock.calls) {
      expect(
        options.env.BUN_INSTALL_GLOBAL_DIR.startsWith(`${candidate.runtimeRoot}${path.sep}`),
      ).toBe(true);
      expect(options.env.BUN_INSTALL_BIN.startsWith(`${candidate.runtimeRoot}${path.sep}`)).toBe(
        true,
      );
      expect(options.env.OPENCLAW_PACKAGE_BUN_LAUNCHER).toBe(process.execPath);
      expect(options.env.npm_config_before).toBeUndefined();
      expect(options.env.npm_config_min_release_age).toBeUndefined();
    }
    expect(await fs.realpath(path.join(candidate.runtimeRoot, "bin", "openclaw"))).toBe(
      path.join(candidate.packageRoot, "openclaw.mjs"),
    );
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${registryUrl}openclaw/${VERSION}`,
      tarballUrl,
    ]);
    mocks.command.mockClear();
    serveManifest();
    expect(await prepare(stateDir)).toEqual(candidate);
    expect(mocks.command).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    { integrity: metadata.integrity!, tarball: tarballUrl, error: "integrity mismatch" },
    { integrity, tarball: "https://other.example/openclaw.tgz", error: "registry origin" },
    { integrity: "sha256-unsupported", tarball: tarballUrl, error: "sha512 integrity" },
    { integrity: "", tarball: tarballUrl, error: "requested release and integrity" },
  ])("rejects $error before installing", async ({ error, ...dist }) => {
    const stateDir = tempDirs.make("openclaw-node-bun-invalid-");
    serveManifest(dist);
    await expect(prepare(stateDir)).rejects.toThrow(error);
    expect(mocks.command).not.toHaveBeenCalled();
    expectNoNpm();
    expect(await fs.readdir(stateDir)).toEqual([]);
  });

  it("keeps npm metadata and packing on Windows under Bun", async () => {
    const stateDir = tempDirs.make("openclaw-node-bun-windows-");
    const hostTmpDir = tmpOpenClawDir.resolvePreferredOpenClawTmpDir();
    vi.spyOn(tmpOpenClawDir, "resolvePreferredOpenClawTmpDir").mockReturnValue(hostTmpDir);
    Object.defineProperty(process, "platform", { value: "win32" });
    mocks.pack.mockResolvedValue({ ok: false, error: "synthetic npm pack failure" });
    await expect(prepare(stateDir)).rejects.toThrow("synthetic npm pack failure");
    expect(mocks.resolve).toHaveBeenCalledOnce();
    expect(mocks.pack).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("private node runtime installation", () => {
  useNodeUpdateRuntime("node");
  const node = requireNodeTool("node");
  beforeEach(async () => {
    const { runCommandWithTimeout } =
      await vi.importActual<typeof import("../process/exec.js")>("../process/exec.js");
    mocks.command.mockImplementation((argv: string[], options: CommandOptions) =>
      runCommandWithTimeout(
        argv[0] === "npm" ? resolveBundledNpmCommand(argv.slice(1)) : argv,
        options,
      ),
    );
    Object.defineProperty(process, "execPath", { value: node });
  });

  it("unpacks a verified generation once without changing the global runtime or live state", async () => {
    const directory = tempDirs.make("openclaw-node-install-");
    const globalPrefix = path.join(directory, "global");
    const globalRoot = path.join(
      resolveNpmGlobalPrefixLayoutFromPrefix(globalPrefix).globalRoot,
      "openclaw",
    );
    await writeCandidate(globalRoot, "2026.9.17");
    vi.stubEnv("npm_config_prefix", globalPrefix);
    const archiveOpens = path.join(directory, "archive-opens");
    const countOpens = path.join(directory, "count-opens.cjs");
    await fs.writeFile(
      countOpens,
      `const fs = require("node:fs"); const open = fs.open;
       fs.open = (file, ...rest) => {
         if (String(file).endsWith(".tgz")) fs.appendFileSync(${JSON.stringify(archiveOpens)}, "x");
         return open(file, ...rest);
       };`,
    );
    vi.stubEnv("NODE_OPTIONS", `--no-deprecation --require=${JSON.stringify(countOpens)}`);
    const stateDir = path.join(directory, "state");
    const candidate = await prepare(stateDir);
    expect(await fs.readFile(archiveOpens, "utf8")).toBe("x");

    expect(candidate.runtimeRoot.startsWith(path.join(stateDir, "node-runtime", "releases"))).toBe(
      true,
    );
    expect(candidate).toMatchObject({ version: VERSION, integrity: metadata.integrity });
    expect(await readPackage(candidate.packageRoot)).toMatchObject({ version: VERSION });
    expect(await readPackage(globalRoot)).toMatchObject({ version: "2026.9.17" });
    await expectAbsent(path.join(stateDir, "state", "openclaw.sqlite"));
    const env = mocks.command.mock.calls.find(([argv]) => argv.includes("install"))?.[1].baseEnv;
    expect(env.OPENCLAW_STATE_DIR).not.toBe(stateDir);
    expect(env.OPENCLAW_CONFIG_PATH).toContain("openclaw-node-update-");

    mocks.pack.mockClear();
    mocks.command.mockClear();
    expect(await prepare(stateDir)).toEqual(candidate);
    expect(mocks.pack).not.toHaveBeenCalled();
    expect(mocks.command).not.toHaveBeenCalled();

    await fs.unlink(path.join(candidate.packageRoot, "node-host-launcher.mjs"));
    const recovered = await prepare(stateDir);
    expect(recovered.runtimeRoot).not.toBe(candidate.runtimeRoot);
    expect(recovered.warnings?.[0]).toContain(candidate.runtimeRoot);
    expect(await fs.readFile(path.join(candidate.packageRoot, "package.json"), "utf8")).toBe(
      await fs.readFile(path.join(recovered.packageRoot, "package.json"), "utf8"),
    );
    await expectAbsent(path.join(candidate.packageRoot, "node-host-launcher.mjs"));
    await fs.access(path.join(recovered.packageRoot, "node-host-launcher.mjs"));
  });

  it("installs a release that only changes the agent database schema", async () => {
    mocks.resolve.mockResolvedValue({
      ok: true,
      metadata: {
        ...metadata,
        packageOpenClaw: {
          schemaVersions: { ...nodeUpdateMetadata.packageOpenClaw.schemaVersions, agent: 999 },
        },
      },
    });
    const candidate = await prepare(tempDirs.make("openclaw-node-agent-schema-"));
    expect(candidate.version).toBe(VERSION);
  });

  it.each(["integrity", "state"] as const)(
    "rejects changed %s before installing anything",
    async (changed) => {
      const stateDir = tempDirs.make("openclaw-node-rejected-");
      if (changed === "integrity") {
        mocks.pack.mockResolvedValue({
          ok: true,
          archivePath: path.join(stateDir, "candidate.tgz"),
          metadata: {
            ...metadata,
            integrity: `sha512-${Buffer.alloc(64, 2).toString("base64")}`,
          },
        });
      } else {
        mocks.resolve.mockResolvedValue({
          ok: true,
          metadata: {
            ...metadata,
            packageOpenClaw: {
              schemaVersions: {
                ...nodeUpdateMetadata.packageOpenClaw.schemaVersions,
                [changed]: 999,
              },
            },
          },
        });
      }
      await expect(prepare(stateDir)).rejects.toThrow(
        changed === "integrity" ? "integrity drift" : "openclaw update",
      );
      if (changed !== "integrity") {
        expect(mocks.pack).not.toHaveBeenCalled();
      }
      expect(mocks.command).not.toHaveBeenCalled();
      expect(await fs.readdir(stateDir)).toEqual([]);
    },
  );

  it.each([
    { ignoreScripts: "true", ran: false },
    { ignoreScripts: "false", ran: true },
  ])("honors npm ignore-scripts=$ignoreScripts", async ({ ignoreScripts, ran }) => {
    const directory = tempDirs.make("openclaw-node-scripts-");
    const trace = path.join(directory, "hook-ran");
    const ownScripts = path.join(directory, "own-scripts");
    vi.stubEnv("npm_config_ignore_scripts", ignoreScripts);
    mocks.pack.mockImplementation(async ({ cwd }: { cwd: string }) => {
      const packageRoot = path.join(cwd, "package");
      await writeCandidate(packageRoot);
      const manifest = await readPackage(packageRoot);
      await fs.writeFile(
        path.join(packageRoot, "package.json"),
        JSON.stringify({ ...Object(manifest), scripts: { postinstall: "node hook.cjs" } }),
      );
      await fs.writeFile(
        path.join(packageRoot, "hook.cjs"),
        `require("node:fs").writeFileSync(${JSON.stringify(trace)}, "");`,
      );
      await fs.writeFile(path.join(packageRoot, PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH), "");
      await fs.mkdir(path.join(packageRoot, "scripts"));
      for (const name of ["preinstall-package-manager-warning", "postinstall-bundled-plugins"]) {
        await fs.writeFile(
          path.join(packageRoot, "scripts", `${name}.mjs`),
          `import { appendFileSync } from "node:fs";
           appendFileSync(${JSON.stringify(ownScripts)}, process.env.OPENCLAW_STATE_DIR + "\\n");`,
        );
      }
      await promisify(execFile)("tar", ["-czf", "openclaw.tgz", "package"], { cwd });
      return { ok: true, archivePath: path.join(cwd, "openclaw.tgz"), metadata };
    });
    const stateDir = path.join(directory, "state");
    const candidate = await prepare(stateDir);
    expect(candidate.warnings).toBeUndefined();
    expect((await fs.readdir(directory)).includes("hook-ran")).toBe(ran);
    const scriptStateDirs = (await fs.readFile(ownScripts, "utf8")).trim().split("\n");
    expect(scriptStateDirs).toHaveLength(2);
    expect(scriptStateDirs).not.toContain(stateDir);
    await expectAbsent(path.join(candidate.packageRoot, PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH));
  });

  it("fails the update when package preparation refuses Windows npm", async () => {
    const run = mocks.command.getMockImplementation();
    const pack = mocks.pack.getMockImplementation();
    const { platform } = process;
    mocks.pack.mockImplementation(async (params: unknown) => {
      const packed = await pack?.(params);
      Object.defineProperty(process, "platform", { value: "win32" });
      return packed;
    });
    mocks.command.mockImplementation(async (argv: string[], options: unknown) => {
      Object.defineProperty(process, "platform", { value: platform });
      return argv.at(-1) === "--version" ? commandResult("12.0.1") : await run?.(argv, options);
    });
    await expect(prepare(tempDirs.make("openclaw-node-refused-"))).rejects.toThrow(
      "npm 12.0.1 on Windows",
    );
    expect(mocks.command.mock.calls.some(([argv]) => argv.includes("-g"))).toBe(false);
  });

  it("leaves the current selection and old runtime intact when npm fails", async () => {
    const stateDir = tempDirs.make("openclaw-node-install-failure-");
    const runtimeDir = path.join(stateDir, "node-runtime");
    const oldRoot = path.join(runtimeDir, "releases", "old");
    await fs.mkdir(oldRoot, { recursive: true });
    await fs.writeFile(path.join(oldRoot, "running"), "old runtime");
    await fs.symlink(
      oldRoot,
      path.join(runtimeDir, "current"),
      process.platform === "win32" ? "junction" : undefined,
    );
    mocks.command.mockImplementation(async (argv: string[]) =>
      argv.at(-1) === "--version"
        ? commandResult("12.1.0")
        : commandResult("", 1, "registry offline"),
    );

    await expect(prepare(stateDir)).rejects.toThrow("registry offline");
    expect(await fs.realpath(path.join(runtimeDir, "current"))).toBe(oldRoot);
    expect(await fs.readFile(path.join(oldRoot, "running"), "utf8")).toBe("old runtime");
  });
});
