import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveConfiguredNpmRegistry } from "./npm-registry-config.js";

it("returns no registry override when nothing is configured", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-npmrc-"));
  try {
    const result = resolveConfiguredNpmRegistry({
      npm_config_userconfig: path.join(dir, "missing.npmrc"),
    });
    expect(result).toEqual({ packageName: "openclaw" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it("prefers the npm registry environment override", async () => {
  const result = resolveConfiguredNpmRegistry({
    NPM_CONFIG_REGISTRY: "https://env.example.test/npm/",
    npm_config_registry: "https://lower.example.test/",
    npm_config_userconfig: "C:/no/such/npmrc",
  });
  expect(result).toEqual({
    registryUrl: "https://env.example.test/npm/",
    packageName: "openclaw",
  });
});

it("reads registry from the user npmrc, ignoring comments and scoped keys", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-npmrc-"));
  try {
    const file = path.join(dir, ".npmrc");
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
    expect(resolveConfiguredNpmRegistry({ npm_config_userconfig: file })).toEqual({
      registryUrl: "https://mirror.example.test/npm/",
      packageName: "openclaw",
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
