import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as cliInvocation from "../../cli-invocation.mjs";
import type { PluginCandidate } from "../plugins/discovery.js";
import {
  loadPluginManifestRegistryCore,
  type PluginManifestRegistry,
} from "../plugins/manifest-registry.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { vaultSecretProviderIntegrations } from "./plugin-secret-provider.test-support.js";
import {
  listSecretProviderIntegrationPresets,
  resolveSecretProviderIntegrationConfig,
} from "./provider-integrations.js";
import { resolveSecretRefString } from "./resolve.js";
import { withSecureTestNodeExecPath } from "./test-node-command.test-support.js";

const tempDirs: string[] = [];
const originalVersions = Object.getOwnPropertyDescriptor(process, "versions")!;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-secret-provider-integrations-"));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makeSecureDir(dir: string): void {
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o700);
}

function writeSecureFile(file: string, contents: string): void {
  fs.writeFileSync(file, contents, "utf8");
  fs.chmodSync(file, 0o600);
}

function writePluginManifest(rootDir: string, manifest: Record<string, unknown>): void {
  fs.writeFileSync(path.join(rootDir, "index.ts"), "export default {};\n", "utf8");
  fs.writeFileSync(
    path.join(rootDir, "openclaw.plugin.json"),
    JSON.stringify({
      ...manifest,
      configSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    }),
    "utf8",
  );
}

function createCandidate(
  rootDir: string,
  idHint: string,
  origin: PluginOrigin = "global",
): PluginCandidate {
  return {
    idHint,
    source: path.join(rootDir, "index.ts"),
    rootDir,
    origin,
  };
}

function loadTestRegistry(
  rootDir: string,
  idHint: string,
  origin: PluginOrigin = "global",
): PluginManifestRegistry {
  return loadPluginManifestRegistryCore({
    candidates: [createCandidate(rootDir, idHint, origin)],
  });
}

function pluginIntegrationProviderConfig(pluginId: string, integrationId: string) {
  return {
    source: "exec" as const,
    pluginIntegration: {
      pluginId,
      integrationId,
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(process, "versions", originalVersions);
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("secret provider integration presets", () => {
  it.each(["1.4.3"])(
    "materializes exec providers with the selected runtime flags (Bun: %s)",
    (bun) => {
      Object.defineProperty(process, "versions", {
        configurable: true,
        value: { ...process.versions, bun },
      });
      const rootDir = makeTempDir();
      makeSecureDir(path.join(rootDir, "bin"));
      writeSecureFile(path.join(rootDir, "bin", "resolve.mjs"), "process.stdin.resume();\n");
      writePluginManifest(rootDir, {
        id: "acme-secrets",
        name: "Acme Secrets",
        secretProviderIntegrations: {
          acme: {
            providerAlias: "acme",
            displayName: "Acme Vault",
            description: "Acme exec resolver",
            source: "exec",
            command: "${node}",
            args: ["./bin/resolve.mjs", "--profile", "work"],
            timeoutMs: 3000,
            noOutputTimeoutMs: 3000,
            maxOutputBytes: 4096,
            passEnv: ["HOME"],
            env: {
              ACME_PROFILE: "work",
            },
            jsonOnly: false,
          },
        },
      });

      const registry = loadTestRegistry(rootDir, "acme-secrets");

      expect(registry.diagnostics).toEqual([]);
      expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toEqual([
        {
          id: "acme",
          pluginId: "acme-secrets",
          providerAlias: "acme",
          displayName: "Acme Vault",
          description: "Acme exec resolver",
          providerConfig: pluginIntegrationProviderConfig("acme-secrets", "acme"),
        },
      ]);
      expect(
        resolveSecretProviderIntegrationConfig({
          manifestRegistry: registry,
          providerAlias: "acme",
          providerConfig: pluginIntegrationProviderConfig("acme-secrets", "acme"),
        }),
      ).toEqual({
        ok: true,
        providerConfig: {
          source: "exec",
          command: process.execPath,
          args: [
            ...(bun ? ["--no-install"] : []),
            fs.realpathSync(path.join(rootDir, "bin", "resolve.mjs")),
            "--profile",
            "work",
          ],
          timeoutMs: 3000,
          noOutputTimeoutMs: 3000,
          maxOutputBytes: 4096,
          passEnv: ["HOME"],
          env: {
            ACME_PROFILE: "work",
          },
          trustedDirs: [path.dirname(process.execPath), rootDir],
          jsonOnly: false,
        },
      });
    },
  );

  it("skips presets whose persisted plugin integration IDs would violate config schema limits", () => {
    const rootDir = makeTempDir();
    const longPluginRootDir = makeTempDir();
    const longPluginId = `plugin-${"x".repeat(129)}`;
    const longIntegrationId = `integration-${"x".repeat(129)}`;
    fs.writeFileSync(path.join(rootDir, "resolve.mjs"), "process.stdin.resume();\n", "utf8");
    fs.writeFileSync(
      path.join(longPluginRootDir, "resolve.mjs"),
      "process.stdin.resume();\n",
      "utf8",
    );
    writePluginManifest(rootDir, {
      id: "long-integration-secrets",
      secretProviderIntegrations: {
        [longIntegrationId]: {
          providerAlias: "short-alias",
          source: "exec",
          command: "${node}",
          args: ["./resolve.mjs"],
        },
      },
    });
    writePluginManifest(longPluginRootDir, {
      id: longPluginId,
      secretProviderIntegrations: vaultSecretProviderIntegrations(
        "./resolve.mjs",
        "short-plugin-alias",
      ),
    });

    const registry = loadPluginManifestRegistryCore({
      candidates: [
        createCandidate(rootDir, "long-integration-secrets"),
        createCandidate(longPluginRootDir, longPluginId),
      ],
    });

    expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toEqual([]);
  });

  it.each<PluginOrigin>(["global"])(
    "skips non-node manifest preset commands for %s plugin roots",
    (origin) => {
      const rootDir = makeTempDir();
      fs.mkdirSync(path.join(rootDir, "bin"));
      writePluginManifest(rootDir, {
        id: `${origin}-secrets`,
        secretProviderIntegrations: {
          vault: {
            providerAlias: "vault",
            source: "exec",
            command: "./bin/vault-resolver",
          },
        },
      });

      const registry = loadTestRegistry(rootDir, `${origin}-secrets`, origin);

      expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toEqual([]);
    },
  );

  it.each<PluginOrigin>(["workspace"])(
    "skips secret provider presets from %s plugin roots",
    (origin) => {
      const rootDir = makeTempDir();
      writePluginManifest(rootDir, {
        id: `${origin}-secrets`,
        secretProviderIntegrations: vaultSecretProviderIntegrations("./resolve.mjs", "vault"),
      });

      const registry = loadTestRegistry(rootDir, `${origin}-secrets`, origin);

      expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toEqual([]);
    },
  );

  it.each([false, true])("runs a trusted disk resolver (standalone: %s)", async (standalone) => {
    if (standalone) {
      vi.stubGlobal("__openclawStandaloneRootUrl", "file:///runtime/");
    }
    const rootDir = makeTempDir();
    const resolverPath = path.join(rootDir, "bin", "resolve.mjs");
    makeSecureDir(path.dirname(resolverPath));
    writeSecureFile(
      resolverPath,
      [
        "let input = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { input += chunk; });",
        "process.stdin.on('end', () => {",
        "  const request = JSON.parse(input);",
        `  if (process.env.BUN_BE_BUN !== ${standalone ? "'1'" : "undefined"}) process.exit(2);`,
        "  const values = Object.fromEntries(request.ids.map((id) => [id, `value:${id}`]));",
        "  process.stdout.write(JSON.stringify({ protocolVersion: 1, values }));",
        "});",
      ].join("\n"),
    );
    writePluginManifest(rootDir, {
      id: "vault-secrets",
      secretProviderIntegrations: {
        vault: {
          providerAlias: "vault",
          source: "exec",
          command: "${node}",
          args: ["./bin/resolve.mjs"],
          allowInsecurePath: true,
        },
      },
    });

    await withSecureTestNodeExecPath(async () => {
      const registry = loadTestRegistry(rootDir, "vault-secrets", "global");
      expect(registry.plugins[0]?.secretProviderIntegrations?.vault).not.toHaveProperty(
        "allowInsecurePath",
      );
      const [preset] = listSecretProviderIntegrationPresets({ manifestRegistry: registry });
      if (!preset) {
        throw new Error("Expected vault preset");
      }

      expect(preset.providerConfig).toEqual({
        source: "exec",
        pluginIntegration: {
          pluginId: "vault-secrets",
          integrationId: "vault",
        },
      });
      await expect(
        resolveSecretRefString(
          { source: "exec", provider: "vault", id: "providers/openrouter/apiKey" },
          {
            config: {
              secrets: {
                providers: {
                  vault: preset.providerConfig,
                },
              },
            },
            manifestRegistry: registry,
          },
        ),
      ).resolves.toBe("value:providers/openrouter/apiKey");
    });
  });

  it("loads the packaged Windows native redirect in a bundled resolver", async () => {
    const root = fs.realpathSync(makeTempDir());
    const appRoot = path.join(root, "app");
    const stagedRoot = path.join(root, "staged");
    const plugin = path.join(appRoot, "dist", "extensions", "vault");
    const preload = path.join(root, "node", "native-redirect.mjs");
    fs.mkdirSync(plugin, { recursive: true, mode: 0o700 });
    makeSecureDir(path.dirname(preload));
    writeSecureFile(
      preload,
      'globalThis.redirect = [process.env.OPENCLAW_NATIVE_APP_ROOT, process.env.OPENCLAW_NATIVE_STAGED_ROOT].join("|");',
    );
    writeSecureFile(
      path.join(plugin, "resolve.mjs"),
      'process.stdin.resume(); console.log(JSON.stringify({ protocolVersion: 1, values: { key: globalThis.redirect ?? "missing" } }));',
    );
    writePluginManifest(plugin, {
      id: "vault",
      enabledByDefault: true,
      secretProviderIntegrations: vaultSecretProviderIntegrations("./resolve.mjs", "vault"),
    });
    using startup = vi.spyOn(cliInvocation, "getWindowsNativeRedirectStartup");
    startup.mockReturnValue({
      appRoot,
      stagedRoot,
      execArgv: ["--import", pathToFileURL(preload).href],
    });
    const vault = pluginIntegrationProviderConfig("vault", "vault");
    await withSecureTestNodeExecPath(async () => {
      await expect(
        resolveSecretRefString(
          { source: "exec", provider: "vault", id: "key" },
          {
            config: { secrets: { providers: { vault } } },
            manifestRegistry: loadTestRegistry(plugin, "vault", "bundled"),
          },
        ),
      ).resolves.toBe(`${appRoot}|${stagedRoot}`);
    });
  });

  it("fails closed when a plugin-managed provider is disabled", async () => {
    const rootDir = makeTempDir();
    const resolverPath = path.join(rootDir, "resolve.mjs");
    fs.writeFileSync(resolverPath, "process.stdin.resume();\n", "utf8");
    writePluginManifest(rootDir, {
      id: "revoked-secrets",
      secretProviderIntegrations: vaultSecretProviderIntegrations("./resolve.mjs", "vault"),
    });
    const config = {
      plugins: {
        entries: {
          "revoked-secrets": {
            enabled: false,
          },
        },
      },
      secrets: {
        providers: {
          vault: pluginIntegrationProviderConfig("revoked-secrets", "vault"),
        },
      },
    };
    const registry = loadPluginManifestRegistryCore({
      candidates: [createCandidate(rootDir, "revoked-secrets", "global")],
      config,
    });

    await expect(
      resolveSecretRefString(
        { source: "exec", provider: "vault", id: "providers/openrouter/apiKey" },
        {
          config,
          manifestRegistry: registry,
        },
      ),
    ).rejects.toThrow("plugin integration is unavailable");
  });

  it("does not materialize non-node integrations from registry records", () => {
    const rootDir = makeTempDir();
    fs.mkdirSync(path.join(rootDir, "bin"));
    fs.writeFileSync(path.join(rootDir, "index.ts"), "export default {};\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "bin", "resolve"), "exit 0\n", "utf8");
    const manifestRegistry = {
      plugins: [
        {
          id: "raw-secrets",
          rootDir,
          origin: "global",
          channels: [],
          providers: [],
          cliBackends: [],
          secretProviderIntegrations: {
            vault: {
              providerAlias: "vault",
              source: "exec",
              command: "./bin/resolve",
            },
          },
        },
      ],
    } as unknown as Pick<PluginManifestRegistry, "plugins">;

    expect(
      resolveSecretProviderIntegrationConfig({
        manifestRegistry,
        providerAlias: "vault",
        providerConfig: pluginIntegrationProviderConfig("raw-secrets", "vault"),
      }),
    ).toEqual({
      ok: false,
      reason: 'plugin "raw-secrets" integration "vault" could not be materialized',
    });
  });

  it("skips node presets without a plugin-root relative entrypoint arg", () => {
    const rootDir = makeTempDir();
    writePluginManifest(rootDir, {
      id: "bad-trust-secrets",
      secretProviderIntegrations: {
        bad: {
          source: "exec",
          command: "${node}",
          args: ["--import", "./bin/hook.mjs", "./bin/resolve.mjs"],
        },
      },
    });

    const registry = loadTestRegistry(rootDir, "bad-trust-secrets");

    expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "skips node presets whose entrypoint symlink leaves the plugin root",
    () => {
      const rootDir = makeTempDir();
      const outsideDir = makeTempDir();
      fs.mkdirSync(path.join(rootDir, "bin"));
      fs.writeFileSync(path.join(outsideDir, "resolve.mjs"), "process.stdin.resume();\n");
      fs.symlinkSync(
        path.join(outsideDir, "resolve.mjs"),
        path.join(rootDir, "bin", "resolve.mjs"),
      );
      writePluginManifest(rootDir, {
        id: "symlink-secrets",
        secretProviderIntegrations: vaultSecretProviderIntegrations("./bin/resolve.mjs", "vault"),
      });

      const registry = loadTestRegistry(rootDir, "symlink-secrets");

      expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")("allows node presets from symlinked plugin roots", () => {
    const parentDir = makeTempDir();
    const realRoot = path.join(parentDir, "real-plugin");
    const linkedRoot = path.join(parentDir, "linked-plugin");
    makeSecureDir(realRoot);
    fs.symlinkSync(realRoot, linkedRoot, "dir");
    makeSecureDir(path.join(realRoot, "bin"));
    writeSecureFile(path.join(realRoot, "bin", "resolve.mjs"), "process.stdin.resume();\n");
    writePluginManifest(realRoot, {
      id: "linked-root-secrets",
      secretProviderIntegrations: vaultSecretProviderIntegrations("./bin/resolve.mjs", "vault"),
    });

    const registry = loadTestRegistry(linkedRoot, "linked-root-secrets");

    expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toEqual([
      {
        id: "vault",
        pluginId: "linked-root-secrets",
        providerAlias: "vault",
        displayName: "vault",
        providerConfig: pluginIntegrationProviderConfig("linked-root-secrets", "vault"),
      },
    ]);
    const resolved = resolveSecretProviderIntegrationConfig({
      manifestRegistry: registry,
      providerAlias: "vault",
      providerConfig: pluginIntegrationProviderConfig("linked-root-secrets", "vault"),
    });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.providerConfig.args?.at(-1)).toBe(
        fs.realpathSync(path.join(realRoot, "bin", "resolve.mjs")),
      );
    }
    const integration = registry.plugins[0]?.secretProviderIntegrations?.vault;
    if (!integration) {
      throw new Error("Expected the linked-root integration");
    }
    integration.args = ["./../real-plugin/bin/resolve.mjs"];
    expect(
      resolveSecretProviderIntegrationConfig({
        manifestRegistry: registry,
        providerAlias: "vault",
        providerConfig: pluginIntegrationProviderConfig("linked-root-secrets", "vault"),
      }).ok,
    ).toBe(false);
  });

  it.each([false, true])(
    "preserves platform policy for entrypoint parent links (outside root: %s)",
    (outsideRoot) => {
      const rootDir = makeTempDir();
      const targetDir = path.join(outsideRoot ? makeTempDir() : rootDir, "resolver");
      makeSecureDir(targetDir);
      writeSecureFile(path.join(targetDir, "resolve.mjs"), "process.stdin.resume();\n");
      fs.symlinkSync(
        targetDir,
        path.join(rootDir, "bin"),
        process.platform === "win32" ? "junction" : "dir",
      );
      writePluginManifest(rootDir, {
        id: "parent-link-secrets",
        secretProviderIntegrations: {
          vault: {
            source: "exec",
            command: "${node}",
            args: ["./bin/resolve.mjs"],
          },
        },
      });

      const resolved = resolveSecretProviderIntegrationConfig({
        manifestRegistry: loadTestRegistry(rootDir, "parent-link-secrets"),
        providerAlias: "vault",
        providerConfig: pluginIntegrationProviderConfig("parent-link-secrets", "vault"),
      });
      expect(resolved.ok).toBe(process.platform === "win32" && !outsideRoot);
      if (resolved.ok) {
        expect(resolved.providerConfig.args?.at(-1)).toBe(
          fs.realpathSync(path.join(targetDir, "resolve.mjs")),
        );
      }
    },
  );

  it.each<PluginOrigin>(["global", "bundled"])(
    "preserves the hardlinked entrypoint policy for %s plugins",
    (origin) => {
      const rootDir = makeTempDir();
      const sourcePath = path.join(rootDir, "source.mjs");
      writeSecureFile(sourcePath, "process.stdin.resume();\n");
      fs.linkSync(sourcePath, path.join(rootDir, "resolve.mjs"));
      writePluginManifest(rootDir, {
        id: "hardlinked-secrets",
        ...(origin === "bundled" ? { enabledByDefault: true } : {}),
        secretProviderIntegrations: {
          vault: {
            source: "exec",
            command: "${node}",
            args: ["./resolve.mjs"],
          },
        },
      });

      const resolved = resolveSecretProviderIntegrationConfig({
        manifestRegistry: loadTestRegistry(rootDir, "hardlinked-secrets", origin),
        providerAlias: "vault",
        providerConfig: pluginIntegrationProviderConfig("hardlinked-secrets", "vault"),
      });
      expect(resolved.ok).toBe(origin === "bundled");
    },
  );

  it.skipIf(process.platform === "win32").each([
    { writable: "world", dirMode: 0o777, fileMode: 0o644, presets: 0 },
    { writable: "group", dirMode: 0o775, fileMode: 0o664, presets: 1 },
  ])(
    "lists $presets preset(s) when the node entrypoint path is $writable-writable",
    ({ dirMode, fileMode, presets }) => {
      const rootDir = makeTempDir();
      const binDir = path.join(rootDir, "bin");
      fs.mkdirSync(binDir);
      fs.writeFileSync(path.join(binDir, "resolve.mjs"), "process.stdin.resume();\n");
      fs.chmodSync(path.join(binDir, "resolve.mjs"), fileMode);
      fs.chmodSync(binDir, dirMode);
      try {
        writePluginManifest(rootDir, {
          id: "writable-parent-secrets",
          secretProviderIntegrations: vaultSecretProviderIntegrations("./bin/resolve.mjs", "vault"),
        });

        const registry = loadTestRegistry(rootDir, "writable-parent-secrets");

        expect(listSecretProviderIntegrationPresets({ manifestRegistry: registry })).toHaveLength(
          presets,
        );
      } finally {
        fs.chmodSync(binDir, 0o700);
      }
    },
  );
});

it.each([true, false])(
  "admits only the exact embedded plugin resolver when its disk file is pruned: %s",
  (embedded) => {
    const rootDir = makeTempDir();
    const target = path.join(rootDir, "resolve.js");
    writePluginManifest(rootDir, {
      id: "embedded-secrets",
      secretProviderIntegrations: {
        vault: {
          providerAlias: "vault",
          source: "exec",
          command: "${node}",
          args: ["./resolve.js", "--profile", "test"],
        },
      },
    });
    vi.stubGlobal(
      "__openclawStandaloneIsEmbeddedModule",
      (filename: string) => filename === (embedded ? target : path.join(rootDir, "different.js")),
    );
    const result = resolveSecretProviderIntegrationConfig({
      manifestRegistry: loadTestRegistry(rootDir, "embedded-secrets"),
      providerAlias: "vault",
      providerConfig: pluginIntegrationProviderConfig("embedded-secrets", "vault"),
    });
    expect(fs.existsSync(target)).toBe(false);
    expect(result.ok).toBe(embedded);
    if (result.ok) {
      expect(result.providerConfig.args).toEqual(
        expect.arrayContaining([target, "--profile", "test"]),
      );
    }
  },
);
