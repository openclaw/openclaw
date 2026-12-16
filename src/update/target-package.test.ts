import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { useMockHttp } from "../test-utils/mock-http.js";
import { resolveTarget } from "./target.js";

const packNpmSpecToArchive = vi.hoisted(() => vi.fn());

const npmTargetIntercept = vi.hoisted(() => ({
  impl: null as null | ((params: unknown) => Promise<unknown>),
}));

vi.mock("../infra/install-source-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-source-utils.js")>()),
  packNpmSpecToArchive,
}));

vi.mock("../infra/update-check-package-target.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/update-check-package-target.js")>();
  return {
    ...actual,
    fetchNpmPackageTargetStatus: async (
      params: Parameters<typeof actual.fetchNpmPackageTargetStatus>[0],
    ) => {
      if (npmTargetIntercept.impl) {
        return (await npmTargetIntercept.impl(params)) as Awaited<
          ReturnType<typeof actual.fetchNpmPackageTargetStatus>
        >;
      }
      return await actual.fetchNpmPackageTargetStatus(params);
    },
  };
});

const http = useMockHttp();

it.each(["2027.1.1-a.tgz", "2027.1.1-a.tar", "2027.1.1+a.TAR.GZ", "latest"])(
  "refuses registry version %s before it becomes a package spec",
  async (version) => {
    http.intercept({
      url: "https://registry.npmjs.org/openclaw/latest",
      reply: { json: { version, engines: { node: ">=24" } } },
    });
    await expect(resolveTarget({ kind: "package", channel: "stable" })).rejects.toThrow(
      "package registry returned an invalid version",
    );
  },
);

it.each(["2026.12.3", "2026.12.3-beta.1", "2026.12.3+build.1"])(
  "pins legitimate registry version %s",
  async (version) => {
    http.intercept({
      url: "https://registry.npmjs.org/openclaw/preview",
      reply: { json: { version, engines: { node: ">=24" } } },
    });
    await expect(
      resolveTarget({ kind: "package", channel: "stable", tag: "preview" }),
    ).resolves.toMatchObject({ kind: "package", spec: `openclaw@${version}`, version });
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

it.each([
  {
    label: "channel",
    request: { kind: "package" as const, channel: "stable" as const },
    target: "latest",
  },
  {
    label: "tag",
    request: { kind: "package" as const, channel: "stable" as const, tag: "preview" },
    target: "preview",
  },
])(
  "hands configured npm registries to the npm command for $label lookups",
  async ({ request, target }) => {
    const calls: Array<Record<string, unknown>> = [];
    npmTargetIntercept.impl = async (params) => {
      calls.push(params as Record<string, unknown>);
      return { version: "2026.12.5", nodeEngine: ">=24" };
    };
    vi.stubEnv("NPM_CONFIG_REGISTRY", "https://mirror.example.test/npm/");
    vi.stubEnv("npm_config_userconfig", path.join(os.tmpdir(), "openclaw-no-such-npmrc"));
    try {
      await expect(resolveTarget(request)).resolves.toMatchObject({
        kind: "package",
        spec: "openclaw@2026.12.5",
        version: "2026.12.5",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ command: "npm", packageName: "openclaw", target });
    } finally {
      npmTargetIntercept.impl = null;
      vi.unstubAllEnvs();
    }
  },
);
