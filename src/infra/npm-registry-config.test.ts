import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveConfiguredNpmRegistry } from "./npm-registry-config.js";

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-npmrc-"));
  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

it("uses the plain public registry when no npm registry is configured", async () => {
  await withTempDir(async (dir) => {
    expect(
      resolveConfiguredNpmRegistry({
        npm_config_userconfig: path.join(dir, "missing.npmrc"),
      }),
    ).toEqual({ packageName: "openclaw" });
  });
});

it("delegates to the npm command when the environment sets a registry", () => {
  expect(
    resolveConfiguredNpmRegistry({
      NPM_CONFIG_REGISTRY: "https://env.example.test/npm/",
      npm_config_userconfig: "C:/no/such/npmrc",
    }),
  ).toEqual({ command: "npm", packageName: "openclaw" });
});

it("delegates when NPM_CONFIG_USERCONFIG points at a user npmrc declaring a registry", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "operator.npmrc");
    await fs.writeFile(
      file,
      [
        "# mirror",
        "; another comment",
        "@scope:registry=https://scope.example.test/",
        'registry="https://mirror.example.test/npm/"',
        "",
      ].join("\r\n"),
    );
    expect(resolveConfiguredNpmRegistry({ NPM_CONFIG_USERCONFIG: file })).toEqual({
      command: "npm",
      packageName: "openclaw",
    });
  });
});

it("accepts interpolated registry values and global npmrc files", async () => {
  await withTempDir(async (dir) => {
    const userConfig = path.join(dir, "user.npmrc");
    await fs.writeFile(userConfig, "registry=${MIRROR_URL}\n");
    expect(resolveConfiguredNpmRegistry({ npm_config_userconfig: userConfig })).toEqual({
      command: "npm",
      packageName: "openclaw",
    });
    const prefix = path.join(dir, "prefix");
    await fs.mkdir(path.join(prefix, "etc"), { recursive: true });
    await fs.writeFile(path.join(prefix, "etc", "npmrc"), "registry=https://global.test/npm/\n");
    expect(
      resolveConfiguredNpmRegistry({
        npm_config_userconfig: path.join(dir, "missing.npmrc"),
        npm_config_prefix: prefix,
      }),
    ).toEqual({ command: "npm", packageName: "openclaw" });
  });
});

it("ignores scoped-only registry keys and comments", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, ".npmrc");
    await fs.writeFile(
      file,
      ["# registry=https://comment.test/", "@scope:registry=https://scope.test/", ""].join("\n"),
    );
    expect(resolveConfiguredNpmRegistry({ npm_config_userconfig: file })).toEqual({
      packageName: "openclaw",
    });
  });
});
