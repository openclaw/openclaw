import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { useMockHttp } from "../test-utils/mock-http.js";
import { resolveTarget } from "./target.js";

const packNpmSpecToArchive = vi.hoisted(() => vi.fn());
const npmView = vi.hoisted(() => vi.fn());
const isExecutableFile = vi.hoisted(() => vi.fn(() => true));

vi.mock("../infra/executable-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/executable-path.js")>()),
  isExecutableFile,
}));

vi.mock("../infra/install-source-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-source-utils.js")>()),
  packNpmSpecToArchive,
}));
vi.mock("../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/exec.js")>();
  return {
    ...actual,
    runCommandWithTimeout: (...args: Parameters<typeof actual.runCommandWithTimeout>) =>
      args[0].includes("view") ? npmView(...args) : actual.runCommandWithTimeout(...args),
  };
});

// Registry metadata comes from npm; a direct fetch is only the fallback when npm is missing.
const http = useMockHttp();

const viewReturns = (version: string) =>
  npmView.mockResolvedValue({
    code: 0,
    stdout: JSON.stringify({ version, "engines.node": ">=24" }),
    stderr: "",
  });

it("reads release metadata through npm so configured mirrors and credentials apply", async () => {
  viewReturns("2026.12.3");
  await expect(resolveTarget({ kind: "package", channel: "stable" })).resolves.toMatchObject({
    spec: "openclaw@2026.12.3",
    engines: { node: ">=24" },
  });
  expect(npmView).toHaveBeenCalledWith(
    expect.arrayContaining(["view", "openclaw@latest"]),
    expect.anything(),
  );
});

it("says what to do when the registry cannot be reached", async () => {
  npmView.mockResolvedValue({
    code: 1,
    stdout: JSON.stringify({ error: { code: "ECONNREFUSED", summary: "connect refused" } }),
    stderr: "",
  });
  await expect(resolveTarget({ kind: "package", channel: "stable" })).rejects.toThrow(
    /No new version was activated\. Fix the problem below, then run the update again\.\n.*connect refused/s,
  );
});

it("reads release metadata with the selected npm and Node", async () => {
  viewReturns("2026.12.5");
  const npm = { command: path.join("/opt/npm/bin", "npm"), node: "/opt/node24/bin/node" };
  await expect(resolveTarget({ kind: "package", channel: "stable", npm })).resolves.toMatchObject({
    spec: "openclaw@2026.12.5",
  });
  const [argv, options] = npmView.mock.lastCall ?? [];
  expect(argv).toEqual(expect.arrayContaining([npm.command, "view", "openclaw@latest"]));
  expect(argv[0]).toBe(npm.command);
  expect(options.baseEnv.PATH.split(path.delimiter)[0]).toBe(path.dirname(npm.node));
});

// Bun always reads through npm, so the direct registry fallback only exists under Node.
it.skipIf(process.versions.bun).each([
  { tag: undefined, registryPath: "latest" },
  { tag: "v2026.12.4", registryPath: "2026.12.4" },
])(
  "reads $registryPath directly from the public registry when npm is not installed",
  async ({ tag, registryPath }) => {
    npmView.mockClear();
    isExecutableFile.mockReturnValueOnce(false).mockReturnValueOnce(false);
    http.intercept({
      url: `https://registry.npmjs.org/openclaw/${registryPath}`,
      reply: { json: { version: "2026.12.4", engines: { node: ">=24" } } },
    });
    await expect(resolveTarget({ kind: "package", channel: "stable", tag })).resolves.toMatchObject(
      {
        spec: "openclaw@2026.12.4",
        engines: { node: ">=24" },
      },
    );
    expect(npmView).not.toHaveBeenCalled();
  },
);

it.each(["2027.1.1-a.tgz", "2027.1.1-a.tar", "2027.1.1+a.TAR.GZ", "latest"])(
  "refuses registry version %s before it becomes a package spec",
  async (version) => {
    viewReturns(version);
    await expect(resolveTarget({ kind: "package", channel: "stable" })).rejects.toThrow(
      "package registry returned an invalid version",
    );
  },
);

it.each(["2026.12.3", "2026.12.3-beta.1", "2026.12.3+build.1"])(
  "pins legitimate registry version %s",
  async (version) => {
    viewReturns(version);
    await expect(
      resolveTarget({ kind: "package", channel: "stable", tag: "preview" }),
    ).resolves.toMatchObject({ kind: "package", spec: `openclaw@${version}`, version });
    expect(npmView).toHaveBeenCalledWith(
      expect.arrayContaining(["view", "openclaw@preview"]),
      expect.anything(),
    );
  },
);

it("stages a local npm-packed archive without packing it again", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-target-archive-"));
  try {
    await fs.mkdir(path.join(root, "src", "package"), { recursive: true });
    await fs.writeFile(
      path.join(root, "src", "package", "package.json"),
      JSON.stringify({ name: "openclaw", version: "2027.1.2" }),
    );
    // A comma in the name is rejected by npm's lifecycle allowlist; the staged copy is renamed.
    const archive = path.join(root, "openclaw,preview.tgz");
    await promisify(execFile)("tar", ["-czf", archive, "-C", path.join(root, "src"), "package"]);
    const staging = path.join(root, "staging");
    await fs.mkdir(staging);

    await expect(
      resolveTarget({ kind: "package", channel: "stable", tag: archive, staging }),
    ).resolves.toMatchObject({
      spec: archive,
      version: "2027.1.2",
      archivePath: path.join(staging, "openclaw.tgz"),
    });
    expect(packNpmSpecToArchive).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(staging, "openclaw.tgz"))).toEqual(
      await fs.readFile(archive),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps the database limits of the exact extended-stable release", async () => {
  const schemaVersions = { state: 40, agent: 42 };
  for (const target of ["extended-stable", "2026.11.34"]) {
    http.intercept({
      url: `https://registry.npmjs.org/openclaw/${target}`,
      reply: { json: { version: "2026.11.34", openclaw: { schemaVersions } } },
    });
  }
  await expect(
    resolveTarget({ kind: "package", channel: "extended-stable" }),
  ).resolves.toMatchObject({ version: "2026.11.34", schemaVersions });
});
