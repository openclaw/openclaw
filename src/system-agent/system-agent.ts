import { stdin as defaultStdin, stdout as defaultStdout } from "node:process";
import { withProgress } from "../cli/progress.js";
import { defaultRuntime, writeRuntimeJson, type RuntimeEnv } from "../runtime.js";
import { resolveSystemAgentOperation } from "./dialogue.js";
import { SystemAgentInferenceUnavailableError } from "../setup-inference/inference-error.js";
import {
  requireSystemAgentInferenceRoute,
  requireSystemAgentPersistentApplyInference,
} from "./inference-guard.js";
import {
  executeSystemAgentOperation,
  isPersistentSystemAgentOperation,
  parseSystemAgentOperation,
  type SystemAgentOperation,
} from "./operations.js";
import { formatSystemAgentOverview, loadSystemAgentOverview } from "./overview.js";
import {
  hasCurrentSystemAgentOwnerPluginArtifacts,
  type SystemAgentVerifiedInferenceBinding,
} from "../setup-inference/verified-inference.js";

export type RunSystemAgentOptions = {
  message?: string;
  yes?: boolean;
  json?: boolean;
  interactive?: boolean;
  welcomeVariant?: "onboarding";
  setupWorkspace?: string;
  setupAgentName?: string;
  onReady?: () => void;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  readonly verifiedInference: SystemAgentVerifiedInferenceBinding;
};

export type SystemAgentCommandOptions = Omit<RunSystemAgentOptions, "verifiedInference">;

async function runOneShot(
  operation: SystemAgentOperation,
  runtime: RuntimeEnv,
  opts: RunSystemAgentOptions,
): Promise<void> {
  if (operation.kind === "none" && operation.message === "") {
    return;
  }
  await requireSystemAgentInferenceRoute(opts.verifiedInference, "conversation");
  const approved = opts.yes === true || !isPersistentSystemAgentOperation(operation);
  if (approved && isPersistentSystemAgentOperation(operation)) {
    await requireSystemAgentPersistentApplyInference(
      { binding: opts.verifiedInference, runtime },
      (failures) => {
        if (failures[0] instanceof SystemAgentInferenceUnavailableError) {
          throw failures[0];
        }
        throw new SystemAgentInferenceUnavailableError("conversation", failures, "route-changed");
      },
    );
  }
  await executeSystemAgentOperation(operation, runtime, {
    approved,
  });
}

export async function runSystemAgent(
  opts: RunSystemAgentOptions,
  runtime: RuntimeEnv = defaultRuntime,
): Promise<void> {
  const binding = opts?.verifiedInference;
  if (!binding) {
    throw new SystemAgentInferenceUnavailableError("conversation");
  }
  const boundOpts: RunSystemAgentOptions = { ...opts, verifiedInference: binding };
  const run = () => runBoundSystemAgent(boundOpts, runtime);
  const route = binding.execution;
  if (route.runner !== "embedded" || route.agentHarnessRuntimeOverride === "openclaw") {
    return await run();
  }
  const { resolveAgentWorkspaceDir } = await import("../agents/agent-scope.js");
  const { loadAgentRuntimePluginRegistryHandle } = await import("../agents/runtime-plugins.js");
  const { withPluginLifecycleLeaseAsync } = await import("../plugins/plugin-lifecycle-lease.js");
  const { createPluginCache, withPluginCache } = await import("../plugins/plugin-cache.js");
  const { withPluginRuntimeRegistryScope } =
    await import("../plugins/runtime/gateway-request-scope.js");
  await using cache = createPluginCache();
  const { readConfigFileSnapshot } = await import("../config/config.js");
  const registry = await withPluginLifecycleLeaseAsync({}, async (lease) => {
    const snapshot = await readConfigFileSnapshot();
    const currentArtifacts = await hasCurrentSystemAgentOwnerPluginArtifacts(binding, snapshot);
    if (!currentArtifacts) {
      throw new SystemAgentInferenceUnavailableError("conversation", [], "route-changed");
    }
    const config = snapshot.runtimeConfig ?? snapshot.config;
    const workspaceDir = resolveAgentWorkspaceDir(config, route.agentId);
    await lease.assertOwned();
    return withPluginCache(cache, () =>
      loadAgentRuntimePluginRegistryHandle({
        basePluginIds: [],
        config,
        workspaceDir,
        selections: [
          {
            provider: route.provider,
            modelId: route.model,
            runtime: route.agentHarnessRuntimeOverride,
            agentId: route.agentId,
          },
        ],
      }),
    );
  });
  await withPluginRuntimeRegistryScope(registry, run);
}

async function runBoundSystemAgent(
  boundOpts: RunSystemAgentOptions,
  runtime: RuntimeEnv,
): Promise<void> {
  await requireSystemAgentInferenceRoute(boundOpts.verifiedInference, "conversation");
  if (boundOpts.json) {
    const overview = await loadSystemAgentOverview();
    writeRuntimeJson(runtime, overview);
    return;
  }

  if (boundOpts.message?.trim()) {
    const parsed = parseSystemAgentOperation(boundOpts.message);
    if (parsed.kind === "overview") {
      await runOneShot(parsed, runtime, boundOpts);
      return;
    }
    const overview = await withProgress(
      {
        label: "Loading OpenClaw overview…",
        indeterminate: true,
        delayMs: 0,
        fallback: "none",
      },
      async () => await loadSystemAgentOverview(),
    );
    runtime.log(formatSystemAgentOverview(overview));
    runtime.log("");
    const operation = await resolveSystemAgentOperation(boundOpts.message, runtime, {
      ...boundOpts,
      loadOverview: async () => overview,
    });
    await runOneShot(operation, runtime, boundOpts);
    return;
  }

  if (boundOpts.interactive === false) {
    const overview = await loadSystemAgentOverview();
    runtime.log(formatSystemAgentOverview(overview));
    return;
  }

  const input = boundOpts.input ?? defaultStdin;
  const output = boundOpts.output ?? defaultStdout;
  const inputIsTty = (input as { isTTY?: boolean }).isTTY === true;
  const outputIsTty = (output as { isTTY?: boolean }).isTTY === true;
  if (!inputIsTty || !outputIsTty) {
    runtime.error("OpenClaw needs an interactive TTY. Use --message for one command.");
    runtime.exit(1);
    return;
  }

  const { runSystemAgentTui } = await import("./tui-backend.js");
  boundOpts.onReady?.();
  await runSystemAgentTui(boundOpts, runtime);
}
