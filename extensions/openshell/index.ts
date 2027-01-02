import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { registerSandboxBackend } from "openclaw/plugin-sdk/sandbox";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  createOpenShellSandboxBackendFactory,
  createOpenShellSandboxBackendManager,
} from "./src/backend.js";
import type { OpenShellSkillsWorkspacePublication } from "./src/backend.types.js";
import { createOpenShellPluginConfigSchema, resolveOpenShellPluginConfig } from "./src/config.js";
import type { OpenShellGuestSkill } from "./src/skill-retirement.js";

export default definePluginEntry({
  id: "openshell",
  name: "OpenShell Sandbox",
  description: "OpenShell-backed sandbox runtime for agent exec and file tools.",
  configSchema: createOpenShellPluginConfigSchema(),
  register(api) {
    api.registerCli(
      async ({ program, config }) => {
        const { registerOpenShellWorkerCli } = await import("./src/worker-cli.js");
        registerOpenShellWorkerCli(program, config);
      },
      {
        descriptors: [
          {
            name: "openshell",
            description: "Manage OpenShell brokered workers",
            hasSubcommands: true,
          },
        ],
      },
    );
    if (api.registrationMode !== "full") {
      return;
    }
    const pluginConfig = resolveOpenShellPluginConfig(api.pluginConfig);
    const getPublicationStore = () =>
      api.runtime.state.openKeyedStoreV2<OpenShellSkillsWorkspacePublication>({
        namespace: "skills-publication",
        maxEntries: 4096,
        overflowPolicy: "reject-new",
      });
    const getGuestStore = (runtime: string) =>
      api.runtime.state.openKeyedStoreV2<OpenShellGuestSkill>({
        namespace: "skills-guest-" + runtime,
        retention: "retained",
      });
    const workspace = pluginConfig.worker?.agentWorkspace;
    if (workspace) {
      api.on("before_prompt_build", (_event, context) => {
        if (context.agentId !== workspace.agentId) {
          return undefined;
        }
        const config = api.runtime.config.current();
        const workspaces = asOptionalRecord(
          config.plugins?.entries?.["file-transfer"]?.config?.workspaces,
        );
        const binding = asOptionalRecord(workspaces?.[workspace.agentId]);
        if (typeof binding?.nodeId !== "string" || binding.remoteRoot !== workspace.remoteRoot) {
          return undefined;
        }
        return {
          appendSystemContext:
            "This agent's canonical workspace documents are on paired node " +
            JSON.stringify(binding.nodeId) +
            " under " +
            JSON.stringify(binding.remoteRoot) +
            ". Use an authorized file transfer tool with that node and an absolute document path. Follow the file policy. If access is unavailable, say so. The task workspace is separate. Do not create a local shadow or fall back to Gateway files.",
        };
      });
    }
    const unregister = registerSandboxBackend("openshell", {
      factory: createOpenShellSandboxBackendFactory({
        config: api.config,
        pluginConfig,
        getPublicationStore,
        getGuestStore,
      }),
      manager: createOpenShellSandboxBackendManager({
        pluginConfig,
        getPublicationStore,
        clearGuestStore: async (runtime) => {
          try {
            await getGuestStore(runtime).clear();
          } catch {
            api.logger.warn(
              "Removed the OpenShell sandbox but could not clear its skill publication records.",
            );
          }
        },
      }),
      resolveWorkdir: () => pluginConfig.remoteWorkspaceDir,
    });
    api.lifecycle.registerRuntimeLifecycle({
      id: "openshell-sandbox-cleanup",
      cleanup: ({ reason, sessionKey, runId }) => {
        if (sessionKey !== undefined || runId !== undefined) {
          return;
        }
        if (reason === "disable" || reason === "restart") {
          unregister();
        }
      },
    });
  },
});
