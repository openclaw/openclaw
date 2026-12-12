import { fileURLToPath } from "node:url";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { registerSandboxBackend } from "openclaw/plugin-sdk/sandbox";
import {
  CRABBOX_SANDBOX_BACKEND_ID,
  createCrabboxSandboxBackendFactory,
  createCrabboxSandboxBackendManager,
  resolveCrabboxSandboxWorkdir,
} from "./src/crabbox-sandbox-backend.js";
import { resolveCrabboxSandboxConfig } from "./src/crabbox-sandbox-config.js";
import { mintCrabboxSandboxLeaseId } from "./src/crabbox-sandbox-lease.js";
import { createCrabboxTool } from "./src/crabbox-tool.js";
import { resolveOpenClawRoot } from "./src/crabbox-worker-profile.js";
import { createCrabboxWorkerProvider } from "./src/crabbox-worker-provider.js";
import { resolveCrabboxWarmImagePolicy } from "./src/crabbox-worker-warm-image-policy.js";

const workerWallpaperPath = fileURLToPath(
  new URL("./assets/openclaw-worker-wallpaper.png", import.meta.url),
);

export default definePluginEntry({
  id: "crabbox",
  name: "Crabbox Worker Provider",
  description: "Cloud worker provider and lease-backed sandbox backend for the Crabbox CLI",
  register(api) {
    api.registerTool((context) => createCrabboxTool({ context, gateway: api.runtime.gateway }), {
      name: "crabbox",
    });
    api.registerToolMetadata({
      toolName: "crabbox",
      displayName: "Crabbox",
      description: "Run and present apps on a temporary machine attached to this conversation.",
      risk: "high",
      tags: ["cloud", "desktop"],
    });
    api.registerCli(
      async ({ program, config }) => {
        const { registerCrabboxWarmImageCommands } =
          await import("./src/crabbox-worker-warm-image-cli.js");
        registerCrabboxWarmImageCommands(program, api.runtime.state);
        const { registerCrabboxModelRunCommand } = await import("./src/crabbox-model-run-cli.js");
        registerCrabboxModelRunCommand({ program, config });
      },
      {
        descriptors: [
          {
            name: "crabbox",
            description: "Run model-backed commands and manage Crabbox warm images",
            hasSubcommands: true,
          },
        ],
      },
    );
    api.registerGatewayMethod(
      "crabbox.images.list",
      async (request) => {
        const { listCrabboxImages } = await import("./src/crabbox-gateway-methods.js");
        await listCrabboxImages(api, request);
      },
      { scope: "operator.admin" },
    );
    api.registerGatewayMethod(
      "crabbox.images.recover",
      async (request) => {
        const { recoverCrabboxImage } = await import("./src/crabbox-gateway-methods.js");
        await recoverCrabboxImage(api.runtime.state, request);
      },
      { scope: "operator.admin" },
    );
    const provider = createCrabboxWorkerProvider({
      state: api.runtime.state,
      openclawRoot: resolveOpenClawRoot(api.rootDir),
      wallpaperPath: workerWallpaperPath,
      warn: (message) => api.logger.warn(message),
      info: (message) => api.logger.info(message),
      warmImagePolicy: resolveCrabboxWarmImagePolicy(api.pluginConfig),
    });
    for (const action of ["pin", "delete", "rollback"] as const) {
      api.registerGatewayMethod(
        `crabbox.images.${action}`,
        async (request) => {
          const { mutateCrabboxImage } = await import("./src/crabbox-gateway-methods.js");
          await mutateCrabboxImage(api, provider.images, action, request);
        },
        { scope: "operator.admin" },
      );
    }
    api.registerWorkerProvider(provider);
    // Tool-call isolation: the agent loop stays on the Gateway host and only
    // exec/file tools run on a Crabbox-leased box through the ssh backend.
    const sandboxConfig = resolveCrabboxSandboxConfig(api.pluginConfig);
    if (sandboxConfig && api.registrationMode === "full") {
      const backendDependencies = {
        openclawRoot: resolveOpenClawRoot(api.rootDir),
        pluginConfig: sandboxConfig,
      };
      const unregister = registerSandboxBackend(CRABBOX_SANDBOX_BACKEND_ID, {
        factory: createCrabboxSandboxBackendFactory(backendDependencies),
        reserveRuntimeId: mintCrabboxSandboxLeaseId,
        manager: createCrabboxSandboxBackendManager(backendDependencies),
        resolveWorkdir: resolveCrabboxSandboxWorkdir,
      });
      api.lifecycle.registerRuntimeLifecycle({
        id: "crabbox-sandbox-cleanup",
        cleanup: ({ reason, sessionKey, runId }) => {
          if (sessionKey !== undefined || runId !== undefined) {
            return;
          }
          if (reason === "disable" || reason === "restart") {
            unregister();
          }
        },
      });
    }
    // Recovery can start heartbeats before plugin services start, including failed startup.
    api.lifecycle.registerRuntimeLifecycle({
      id: "crabbox-worker-cleanup",
      async cleanup({ reason, sessionKey, runId }) {
        if (
          sessionKey === undefined &&
          runId === undefined &&
          (reason === "disable" || reason === "restart")
        ) {
          await provider.dispose();
        }
      },
    });
  },
});
