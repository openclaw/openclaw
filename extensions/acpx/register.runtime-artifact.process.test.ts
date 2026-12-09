import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { requireAcpRuntimeBackend } from "openclaw/plugin-sdk/acp-runtime-backend";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it, vi } from "vitest";
import { createRegisteredAcpxService } from "./registration.test-support.js";
import type { OpenClawPluginServiceContext } from "./runtime-api.js";
import { createEmptyAcpxKeyedStore } from "./src/empty-keyed-store.test-support.js";
import { ownerAgentScript } from "./src/runtime-process.test-support.js";

const moduleLocation = vi.hoisted(() => ({ captured: "" }));

// Model a bridge loaded from a disposable artifact, but resolve both fixture
// package trees using real Node package resolution.
vi.mock("node:module", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:module")>();
  const createRequire = (source: string | URL) =>
    actual.createRequire(
      String(source).endsWith("/src/codex-auth-bridge.ts") ? moduleLocation.captured : source,
    );
  return new Proxy(actual, {
    get(target, property, receiver) {
      return property === "createRequire" ? createRequire : Reflect.get(target, property, receiver);
    },
  });
});

it("launches default Claude and Codex sessions after retiring the plugin artifact", async () => {
  await withOpenClawTestState(
    {
      label: "acpx-runtime-artifact",
      env: {
        CODEX_HOME: undefined,
        OPENAI_API_KEY: undefined,
        OPENCLAW_SKIP_ACPX_RUNTIME: undefined,
        OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1",
        npm_config_offline: "true",
      },
    },
    async (state) => {
      const installed = path.join(state.root, "installation");
      const captured = path.join(state.root, "capture");
      const peerDir = path.join(state.root, "peer");
      await fs.mkdir(peerDir);
      moduleLocation.captured = path.join(captured, "src", "codex-auth-bridge.js");
      const adapters = [
        ["claude", "claude-agent-acp"],
        ["codex", "codex-acp"],
      ] as const;
      const launchReceipt = (agent: string) => path.join(peerDir, `${agent}.launch`);
      for (const root of [installed, captured]) {
        for (const [agent, bin] of adapters) {
          const name = `@agentclientprotocol/${bin}`;
          const packageDir = path.join(root, "node_modules", name);
          await fs.mkdir(packageDir, { recursive: true });
          await fs.writeFile(
            path.join(packageDir, "package.json"),
            JSON.stringify({ name, bin: { [bin]: "index.mjs" } }),
          );
          await fs.writeFile(
            path.join(packageDir, "index.mjs"),
            `import { writeFile } from "node:fs/promises";
await writeFile(${JSON.stringify(launchReceipt(agent))}, ${JSON.stringify(root)});
process.argv.splice(2, 0, ${JSON.stringify(peerDir)});
await import(${JSON.stringify(pathToFileURL(ownerAgentScript).href)});
`,
          );
        }
      }
      const service = createRegisteredAcpxService({
        runtimeSource: path.join(installed, "index.js"),
        runtime: createPluginRuntimeMock({
          state: { openKeyedStoreV2: createEmptyAcpxKeyedStore },
        }),
        pluginConfig: {
          agentProcessEnvAllow: ["npm_config_offline"],
        },
      });
      const ctx: OpenClawPluginServiceContext = {
        workspaceDir: state.root,
        stateDir: state.stateDir,
        config: {},
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      };
      try {
        await service.start(ctx);
        const { runtime } = requireAcpRuntimeBackend("acpx");
        const open = (agent: string, key: string) =>
          runtime.ensureSession({
            sessionKey: `agent:main:acp:${agent}-${key}`,
            agent,
            mode: "persistent",
          });
        for (const [agent] of adapters) {
          const handle = await open(agent, "before-retirement");
          await runtime.close({ handle, reason: "test-disconnect" });
          await fs.unlink(launchReceipt(agent));
        }

        await fs.rm(captured, { recursive: true });
        for (const [agent] of adapters) {
          await open(agent, "after-retirement");
          expect(await fs.readFile(launchReceipt(agent), "utf8")).toBe(installed);
        }
      } finally {
        await service.stop?.(ctx);
      }
    },
  );
});
