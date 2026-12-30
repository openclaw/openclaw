import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectedNpmCommand } from "../test-utils/npm-command.js";
import { npmCommandFailureCases } from "../test-utils/npm-spec-install-test-helpers.js";
import { createTrackedTempDirs } from "../test-utils/tracked-temp-dirs.js";
import {
  loadNpmPackageVersions,
  packNpmSpecToArchive,
  resolveArchiveSourcePath,
  resolveNpmPackArchiveMetadata,
  resolveNpmSpecMetadata,
} from "./install-source-utils.js";

const runCommandWithTimeoutMock = vi.fn();
const tempDirs = createTrackedTempDirs();
let cwd: string;

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: () => "/tmp/openclaw-test-global-npmrc\n" };
});

vi.mock("../process/exec.js", () => ({
  runCommandWithTimeout: (...args: unknown[]) => runCommandWithTimeoutMock(...args),
}));

const packFields = {
  name: "openclaw-plugin",
  version: "1.2.3",
  integrity: "sha512-test-integrity",
  shasum: "abc123",
};
const packMetadata = { ...packFields, resolvedSpec: "openclaw-plugin@1.2.3" };
const packEntry = {
  ...packFields,
  id: packMetadata.resolvedSpec,
  filename: "openclaw-plugin-1.2.3.tgz",
};
const createArchive = (contents = "") => createFixtureFile(packEntry.filename, contents);

async function createFixtureFile(fileName: string, contents = "") {
  const filePath = path.join(cwd, fileName);
  await fs.writeFile(filePath, contents, "utf-8");
  return filePath;
}

function mockPackCommandResult(params: { stdout: string; stderr?: string; code?: number }) {
  runCommandWithTimeoutMock.mockResolvedValue({
    stdout: params.stdout,
    stderr: params.stderr ?? "",
    code: params.code ?? 0,
    signal: null,
    killed: false,
  });
}

async function runPack(spec = packMetadata.resolvedSpec) {
  return await packNpmSpecToArchive({ spec, timeoutMs: 1000, cwd });
}

function expectPackError(result: { ok: boolean; error?: string }, expected: string[]): void {
  expect(result).toMatchObject({ ok: false });
  for (const part of expected) {
    expect(result.error).toContain(part);
  }
}

beforeEach(async () => {
  runCommandWithTimeoutMock.mockClear();
  cwd = await tempDirs.make("openclaw-install-source-utils-");
});

afterEach(async () => {
  await tempDirs.cleanup();
});

describe.each([
  ["npm view failed: ", "metadata-env", () => resolveNpmSpecMetadata({ spec: "example-plugin" })],
  ["npm pack failed: ", undefined, () => runPack("example-plugin")],
  [
    "npm pack metadata read failed: ",
    undefined,
    async () => resolveNpmPackArchiveMetadata({ archivePath: await createArchive() }),
  ],
] as const)("npm failure diagnostics: %s", (prefix, category, run) => {
  const failureCases =
    category === "metadata-env"
      ? npmCommandFailureCases.filter(({ label }) =>
          [
            "exit code without output",
            "cancellation followed by a nonzero exit",
            "no-output-timeout with normalized exit code",
          ].includes(label),
        )
      : npmCommandFailureCases.filter(({ label }) => label === "signal without output");
  it.each(failureCases)("preserves $label", async ({ npmResult, expectedDetail }) => {
    runCommandWithTimeoutMock.mockResolvedValue(npmResult);

    await expect(run()).resolves.toEqual({
      ok: false,
      error: `${prefix}${expectedDetail}`,
      ...(category ? { category } : {}),
    });
  });
});

it.each([
  ["archive not found", async (): Promise<string> => "/tmp/does-not-exist-openclaw-archive.tgz"],
  [
    "unsupported archive",
    async (): Promise<string> => await createFixtureFile("plugin.txt", "not-an-archive"),
  ],
] as const)("resolveArchiveSourcePath rejects %s", async (expected, resolvePath) => {
  expectPackError(await resolveArchiveSourcePath(await resolvePath()), [expected]);
});

describe("resolveNpmSpecMetadata", () => {
  it.each([
    { configured: undefined, timeoutMs: undefined, expected: 60_000 },
    { configured: undefined, installTimeoutMs: 37, expected: 60_000 },
    { configured: undefined, installTimeoutMs: 120_000, expected: 120_000 },
    { configured: 15_000, installTimeoutMs: 120_000, expected: 15_000 },
    { configured: 90_000, installTimeoutMs: 37, expected: 90_000 },
    { configured: 15_000, timeoutMs: undefined, expected: 15_000 },
    { configured: 90_000, timeoutMs: 120_000, expected: 120_000 },
    { configured: 90_000, timeoutMs: 5000, expected: 5000 },
  ])(
    "passes the metadata budget ($expected ms) to npm view",
    async ({ configured, timeoutMs, installTimeoutMs, expected }) => {
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "infra.install-source-utils.npm-spec-metadata": configured }),
      );
      try {
        mockPackCommandResult({ stdout: JSON.stringify(packFields) });
        const options = { timeoutMs, installTimeoutMs };
        await expect(
          resolveNpmSpecMetadata({ spec: packFields.name, ...options }),
        ).resolves.toMatchObject({ ok: true });
        mockPackCommandResult({ stdout: JSON.stringify([packFields.version]) });
        await expect(
          loadNpmPackageVersions({ packageName: packFields.name, ...options }),
        ).resolves.toEqual([packFields.version]);
        for (const args of [
          [
            "view",
            packFields.name,
            "name",
            "version",
            "dist.integrity",
            "dist.shasum",
            "openclaw",
            "--json",
          ],
          ["view", packFields.name, "versions", "--json"],
        ]) {
          expect(runCommandWithTimeoutMock).toHaveBeenCalledWith(
            expectedNpmCommand(args),
            expect.objectContaining({ timeoutMs: expected }),
          );
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("normalizes npm 12 view JSON", async () => {
    const openclaw = { extensions: ["./index.ts"] };
    mockPackCommandResult({
      stdout: JSON.stringify([
        {
          name: packFields.name,
          version: packFields.version,
          "dist.integrity": packFields.integrity,
          "dist.shasum": packFields.shasum,
          openclaw,
        },
      ]),
    });

    expect(await resolveNpmSpecMetadata({ spec: packFields.name })).toEqual({
      ok: true,
      metadata: { ...packMetadata, packageOpenClaw: openclaw },
    });
  });

  it.each([
    { selector: "v2", versions: ["1.0.0"], version: "1.0.0" },
    { selector: "v2", versions: ["2.9.0", "2.1.0"], version: "2.9.0" },
    { selector: "^2", versions: ["1.0.0"], version: undefined },
  ])("resolves $selector from $versions", async ({ selector, versions, version }) => {
    const name = "example-plugin";
    const entries = versions.map((entryVersion) => ({ name, version: entryVersion }));
    mockPackCommandResult({ stdout: JSON.stringify(entries) });
    await expect(resolveNpmSpecMetadata({ spec: `${name}@${selector}` })).resolves.toMatchObject(
      version
        ? { ok: true, metadata: { name, version, resolvedSpec: `${name}@${version}` } }
        : { ok: false, category: "metadata-env" },
    );
  });

  it("reports which required metadata fields are missing", async () => {
    mockPackCommandResult({ stdout: JSON.stringify({ version: "2026.6.11" }) });

    await expect(resolveNpmSpecMetadata({ spec: "@openclaw/codex" })).resolves.toEqual({
      ok: false,
      error: "npm view produced incomplete package metadata (missing: name)",
      category: "metadata-env",
    });
  });
});

describe("packNpmSpecToArchive", () => {
  it("packs spec with an unbounded work deadline and retains metadata", async () => {
    const archivePath = await createArchive();
    mockPackCommandResult({ stdout: JSON.stringify([packEntry]) });

    const controller = new AbortController();
    expect(
      await packNpmSpecToArchive({
        spec: "openclaw-plugin@1.2.3",
        timeoutMs: 1000,
        workTimeoutMs: null,
        cwd,
        signal: controller.signal,
      }),
    ).toEqual({ ok: true, archivePath, metadata: packMetadata });
    expect(runCommandWithTimeoutMock).toHaveBeenCalledWith(
      expectedNpmCommand([
        "pack",
        packMetadata.resolvedSpec,
        "--ignore-scripts",
        "--json",
        "--dry-run=false",
        `--pack-destination=${cwd}`,
      ]),
      expect.objectContaining({
        timeoutMs: undefined,
        signal: expect.any(AbortSignal),
        [process.platform === "win32" ? "killAttachedProcessTree" : "killProcessTree"]: true,
        env: expect.objectContaining({
          NPM_CONFIG_IGNORE_SCRIPTS: "true",
          NPM_CONFIG_BEFORE: "",
          NPM_CONFIG_MIN_RELEASE_AGE: "",
          "NPM_CONFIG_MIN-RELEASE-AGE": "",
          npm_config_before: "",
          "npm_config_min-release-age": "",
          npm_config_min_release_age: "0",
        }),
      }),
    );
    controller.abort();
    expect(runCommandWithTimeoutMock.mock.lastCall?.[1].signal.aborted).toBe(true);
  });

  it.each([
    { stdout: `npm notice created package\n${packEntry.filename}\n`, metadata: {} },
    {
      stdout: `npm notice using cache\n${JSON.stringify([{ ...packFields, id: packEntry.id }])}\n`,
      metadata: packMetadata,
    },
  ])("falls back to the cwd archive for $stdout", async ({ stdout, metadata }) => {
    const archivePath = await createArchive();
    mockPackCommandResult({ stdout });
    expect(await runPack()).toEqual({
      ok: true,
      archivePath,
      metadata,
    });
  });

  it("returns friendly error for 404 (package not on npm)", async () => {
    mockPackCommandResult({
      stdout: "",
      stderr: "npm error code E404\nnpm error 404  '@openclaw/whatsapp@*' is not in this registry.",
      code: 1,
    });

    expectPackError(await runPack("@openclaw/whatsapp"), [
      "Package not found on npm",
      "@openclaw/whatsapp",
      "docs.openclaw.ai/tools/plugin",
    ]);
  });

  it.each([" \n\n", "[broken"])("rejects npm output without a cwd archive: %s", async (stdout) => {
    mockPackCommandResult({ stdout });
    expect(await runPack()).toEqual({
      ok: false,
      error: "npm pack produced no archive",
    });
  });

  it("parses scoped metadata from id-only json output even with npm notice prefix", async () => {
    const filename = "openclaw-plugin-demo-2.0.0.tgz";
    const archivePath = await createFixtureFile(filename);
    mockPackCommandResult({
      stdout:
        "npm notice creating package\n" +
        JSON.stringify([{ id: "@openclaw/plugin-demo@2.0.0", filename }]),
    });

    expect(await runPack("@openclaw/plugin-demo@2.0.0")).toEqual({
      ok: true,
      archivePath,
      metadata: { resolvedSpec: "@openclaw/plugin-demo@2.0.0" },
    });
  });
});

describe.each([
  ["openclaw-plugin", "openclaw-plugin-1.2.3.tgz"],
  ["@scope/plugin", "scope-plugin-1.2.3.tgz"],
  ["id", "id-1.2.3.tgz"],
  ["name", "name-1.2.3.tgz"],
  ["version", "version-1.2.3.tgz"],
  ["filename", "filename-1.2.3.tgz"],
])("npm pack metadata for %s", (name, filename) => {
  it.each(
    ["entry", "array", "name-keyed"].flatMap((shape) =>
      ["pack", "archive"].map((consumer) => ({ shape, consumer })),
    ),
  )("preserves $shape metadata through $consumer", async ({ shape, consumer }) => {
    const archivePath = await createFixtureFile(filename, "tar-bytes");
    const metadata = { ...packFields, name, resolvedSpec: `${name}@1.2.3` };
    const entry = { ...packFields, name, id: metadata.resolvedSpec, filename };
    const output = shape === "entry" ? entry : shape === "array" ? [entry] : { [name]: entry };
    mockPackCommandResult({ stdout: JSON.stringify(output) });

    expect(
      consumer === "pack"
        ? await runPack(metadata.resolvedSpec)
        : await resolveNpmPackArchiveMetadata({ archivePath, timeoutMs: 1000 }),
    ).toEqual({
      ok: true,
      archivePath,
      ...(consumer === "archive" ? { tarballName: filename } : {}),
      metadata,
    });
  });
});
