import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import type { OpenClawPluginServiceContext } from "../runtime-api.js";
import { createEmptyAcpxKeyedStore } from "./empty-keyed-store.test-support.js";
import { fixtureSession, ownerAgentScript } from "./runtime-process.test-support.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";
import { createAcpxRuntimeService } from "./service.js";

it("probes without a default workspace and launches sessions in their requested cwd", async () => {
  await withOpenClawTestState(
    {
      label: "acpx-service-cwd",
      env: {
        CODEX_HOME: undefined,
        OPENCLAW_SKIP_ACPX_RUNTIME: undefined,
        OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: undefined,
        OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE: "1",
      },
    },
    async (state) => {
      const workspace = path.join(state.root, "explicit-workspace");
      const defaultWorkspace = path.join(state.stateDir, "workspace");
      const peer = path.join(state.root, "peer");
      const launches = path.join(state.root, "launches.jsonl");
      const adapter = path.join(state.root, "adapter.mjs");
      await fs.mkdir(workspace);
      await fs.mkdir(peer);
      await fs.writeFile(
        adapter,
        `import fs from "node:fs/promises";
await fs.appendFile(${JSON.stringify(launches)}, JSON.stringify(process.cwd()) + "\\n");
await import(${JSON.stringify(pathToFileURL(ownerAgentScript).href)});
`,
      );
      const ctx: OpenClawPluginServiceContext = {
        stateDir: state.stateDir,
        workspaceDir: defaultWorkspace,
        config: { agents: { entries: { main: { workspace } } } },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      };
      const publish =
        vi.fn<(backend: { runtime: CompleteAcpRuntime; healthy?: () => boolean }) => void>();
      const service = createAcpxRuntimeService({
        backendLifecycle: { publish, retract: vi.fn() },
        openKeyedStore: createEmptyAcpxKeyedStore,
        pluginConfig: {
          probeAgent: "fixture",
          agents: { fixture: { command: process.execPath, args: [adapter, peer] } },
        },
      });
      await expect(fs.stat(defaultWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
      try {
        await service.start(ctx);
        const backend = publish.mock.calls[0]?.[0];
        expect(backend).toBeDefined();
        expect(ctx.logger.warn).not.toHaveBeenCalled();
        expect(backend?.healthy?.()).toBe(true);
        if (!backend) {
          throw new Error("ACPX backend was not published");
        }
        const handle = await backend.runtime.ensureSession({
          ...fixtureSession("agent:main:acp:cwd"),
          cwd: workspace,
        });
        try {
          const workingDirectories = (await fs.readFile(launches, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          expect(workingDirectories).toEqual([path.join(state.stateDir, "acpx"), workspace]);
          await expect(fs.stat(defaultWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
        } finally {
          await backend.runtime.close({ handle, reason: "test-complete" });
        }
      } finally {
        await service.stop?.(ctx);
      }
    },
  );
});

it("resolves npx launches without reading the workspace npm config", async () => {
  await withOpenClawTestState(
    {
      label: "acpx-service-npm-prefix",
      env: {
        CODEX_HOME: undefined,
        OPENCLAW_SKIP_ACPX_RUNTIME: undefined,
        OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1",
        OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE: undefined,
        npm_config_userconfig: undefined,
      },
    },
    async (state) => {
      const workspace = path.join(state.root, "workspace");
      const pkg = path.join(state.root, "fixture-package");
      const launches = path.join(state.root, "launches.jsonl");
      const userConfig = path.join(state.root, "user.npmrc");
      const peer = path.join(state.root, "peer");
      await fs.mkdir(workspace);
      await fs.mkdir(pkg);
      await fs.mkdir(peer);
      await fs.writeFile(path.join(workspace, "package.json"), "{}\n");
      await fs.writeFile(
        path.join(workspace, ".npmrc"),
        `cache=${path.join(workspace, "workspace-npm-cache")}\n`,
      );
      await fs.writeFile(userConfig, `cache=${path.join(state.root, "user-npm-cache")}\n`);
      await fs.writeFile(
        path.join(pkg, "package.json"),
        JSON.stringify({
          name: "fixture-acp",
          version: "1.0.0",
          bin: { "fixture-acp": "agent.mjs" },
        }),
      );
      await fs.writeFile(
        path.join(pkg, "agent.mjs"),
        `#!/usr/bin/env node
import fs from "node:fs/promises";
await fs.appendFile(${JSON.stringify(launches)}, JSON.stringify(process.cwd()) + "\\n");
await import(${JSON.stringify(pathToFileURL(ownerAgentScript).href)});
`,
        { mode: 0o755 },
      );
      // A user-level npmrc still applies; only the workspace config is skipped.
      process.env.npm_config_userconfig = userConfig;
      const ctx: OpenClawPluginServiceContext = {
        stateDir: state.stateDir,
        workspaceDir: workspace,
        config: {},
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      };
      const publish =
        vi.fn<(backend: { runtime: CompleteAcpRuntime; healthy?: () => boolean }) => void>();
      const service = createAcpxRuntimeService({
        backendLifecycle: { publish, retract: vi.fn() },
        openKeyedStore: createEmptyAcpxKeyedStore,
        pluginConfig: {
          agents: {
            fixture: {
              command: "npx",
              args: ["--yes", `--package=file:${pkg}`, "--", "fixture-acp", peer],
            },
          },
        },
      });
      try {
        await service.start(ctx);
        const backend = publish.mock.calls[0]?.[0];
        if (!backend) {
          throw new Error("ACPX backend was not published");
        }
        const handle = await backend.runtime.ensureSession({
          ...fixtureSession("agent:main:acp:npm-prefix"),
          cwd: workspace,
        });
        await backend.runtime.close({ handle, reason: "test-complete" });
        expect(JSON.parse((await fs.readFile(launches, "utf8")).trim())).toBe(workspace);
        await expect(fs.stat(path.join(workspace, "workspace-npm-cache"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(fs.stat(path.join(state.root, "user-npm-cache"))).resolves.toBeDefined();
      } finally {
        await service.stop?.(ctx);
      }
    },
  );
});
