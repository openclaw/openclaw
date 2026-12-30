import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../test/helpers/temp-dir.js";
import { resolveCurrentSshMachine } from "../agents/bash-tools.exec-host-node-policy.js";
import { resolveSshMachineCredentials } from "../agents/ssh-machine-credentials.js";
import { resolveConfigForRead } from "../config/io.read-helpers.js";
import { setConfigResolutionFacts } from "../config/resolution-facts.js";
import * as runtime from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { useSpawnBrokerTestFixture } from "../process/spawn-broker/host.test-support.js";
import { supportsSpawnBrokerCommandTransport } from "../process/spawn-broker/pipe.js";
import * as providerPath from "./exec-provider-path-validation.js";
import { createPluginSecretProviderFixture } from "./plugin-secret-provider.test-support.js";
import { prepareSecretsRuntimeSnapshot } from "./runtime.js";
import { withSecureTestNodeExecPath } from "./test-node-command.test-support.js";

const tempDirs: string[] = [];
const startBroker = useSpawnBrokerTestFixture(afterEach);

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("SSH machine secrets", () => {
  it("records environment dependencies from the materialized SSH provider", async () => {
    const { config, rootDir, manifestRegistry } = createPluginSecretProviderFixture();
    tempDirs.push(rootDir);
    const integration = manifestRegistry.plugins[0]?.secretProviderIntegrations?.vault;
    if (!integration) {
      throw new Error("Missing fixture integration");
    }
    integration.passEnv = ["VAULT_NAMESPACE"];
    const password = { source: "exec", provider: "vault", id: "lab" } as const;
    const snapshot = await withSecureTestNodeExecPath(() =>
      prepareSecretsRuntimeSnapshot({
        config: {
          ...config,
          gateway: {
            nodes: { ssh: { Lab: { host: "lab.example", port: 22, user: "dev", password } } },
          },
        },
        manifestRegistry,
        env: { HOME: rootDir, VAULT_NAMESPACE: "first" },
        includeAuthStoreRefs: false,
        loadablePluginOrigins: new Map(),
      }),
    );
    expect(snapshot.config.gateway?.nodes?.ssh?.Lab?.password).toBe("value:lab");
    expect(snapshot.execProviderEnvKeys?.get("vault")).toEqual(["VAULT_NAMESPACE"]);
  });

  it.skipIf(process.platform === "win32")(
    "stops a revoked writer before starting an SSH credential provider",
    async () => {
      const dir = makeTempDir(tempDirs, "ssh-provider-");
      const command = path.join(dir, "lookup");
      await fs.writeFile(
        command,
        `#!/bin/sh\ncat >/dev/null\necho "$PPID" > started\necho '{"protocolVersion":1,"values":{"lab":"placeholder"}}'\n`,
        { mode: 0o700 },
      );
      const password = { source: "exec", provider: "fixture", id: "lab" } as const;
      const config: OpenClawConfig = {
        secrets: { providers: { fixture: { source: "exec", command } } },
        gateway: {
          nodes: { ssh: { Lab: { host: "lab.example", user: "dev", port: 22, password } } },
        },
      };
      const source = new AbortController();
      const validate = providerPath.assertSecureExecCommandPath;
      using check = vi.spyOn(providerPath, "assertSecureExecCommandPath");
      check.mockImplementationOnce(async (params) => {
        const checked = await validate(params);
        source.abort(new Error("revoked"));
        return checked;
      });
      const prepare = (signal: AbortSignal) =>
        prepareSecretsRuntimeSnapshot({
          config,
          env: {},
          includeAuthStoreRefs: false,
          allowUnavailableSecretOwners: true,
          loadablePluginOrigins: new Map(),
          assertCurrent: () => signal.throwIfAborted(),
        });
      await prepare(source.signal);
      expect(check).toHaveBeenCalledOnce();
      expect(await fs.readdir(dir)).not.toContain("started");
      const broker = supportsSpawnBrokerCommandTransport() ? await startBroker() : undefined;
      const allowed = await runWithSpawnBroker(broker, () => prepare(new AbortController().signal));
      expect(allowed.config.gateway?.nodes?.ssh?.Lab?.password).toBe("placeholder");
      const parent = await fs.readFile(path.join(dir, "started"), "utf8");
      expect(Number(parent)).toBe(broker?.pid ?? process.pid);
    },
  );

  it.each(["missing", "resolved"])(
    "uses resolution facts for a %s password at dispatch",
    async (state) => {
      const settings = { host: "lab.example", user: "dev", port: 22 };
      const password =
        state === "missing"
          ? "${_LAB_MISSING}"
          : { source: "env", provider: "default", id: "LAB_VALUE" };
      const { resolvedConfigRaw, resolutionFacts } = resolveConfigForRead(
        {
          tools: { exec: { allowMachines: ["Lab"] } },
          gateway: { nodes: { ssh: { Lab: { ...settings, password } } } },
        },
        {},
      );
      setConfigResolutionFacts(resolvedConfigRaw, resolutionFacts);
      const snapshot = await prepareSecretsRuntimeSnapshot({
        config: resolvedConfigRaw as OpenClawConfig,
        env: { LAB_VALUE: "$VALUE" },
        includeAuthStoreRefs: false,
        allowUnavailableSecretOwners: true,
        loadablePluginOrigins: new Map(),
      });
      using read = vi.spyOn(runtime, "readRuntimeConfig");
      read.mockReturnValue(snapshot.config);
      const machine = resolveCurrentSshMachine({ machine: { name: "Lab", settings } });
      const resolve = () => resolveSshMachineCredentials(machine);
      if (state === "missing") {
        expect(resolve).toThrow("gateway.nodes.ssh.Lab.password is unavailable");
      } else {
        expect(resolve()?.password).toBe("$VALUE");
      }
    },
  );

  it.each([
    ["a number", { bad: 12345678 }, "file"],
    ["empty", { bad: "" }, "file"],
    ["missing", {}, "file"],
    ["from an unknown provider", {}, "unknown"],
  ])("isolates one machine when its secret is %s", async (_, values, provider) => {
    const file = path.join(makeTempDir(tempDirs, "ssh-secrets-"), "secrets.json");
    await fs.writeFile(file, JSON.stringify({ good: "good-placeholder", ...values }), {
      mode: 0o600,
    });
    const machine = { host: "lab.example", user: "operator", port: 22 };
    const bad = { source: "file", provider, id: "/bad" } as const;
    const good = { source: "file", provider: "file", id: "/good" } as const;
    const config: OpenClawConfig = {
      secrets: { providers: { file: { source: "file", path: file, mode: "json" } } },
      gateway: {
        nodes: {
          ssh: {
            Bad: { ...machine, password: bad },
            Good: { ...machine, password: good },
          },
        },
      },
    };
    const snapshot = await prepareSecretsRuntimeSnapshot({
      config,
      env: {},
      includeAuthStoreRefs: false,
      allowUnavailableSecretOwners: true,
      loadablePluginOrigins: new Map(),
    });
    expect(snapshot.config.gateway?.nodes?.ssh?.Bad?.password).toEqual(bad);
    expect(snapshot.config.gateway?.nodes?.ssh?.Good?.password).toBe("good-placeholder");
    expect(snapshot.degradedOwners).toMatchObject([
      { ownerId: "ssh-machine:Bad", degradationState: "cold" },
    ]);
  });
});
