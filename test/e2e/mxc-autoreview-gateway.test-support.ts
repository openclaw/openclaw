import fs from "node:fs/promises";
import path from "node:path";
import { expect, vi } from "vitest";
import { createConfig } from "../../src/agents/sandbox/context-custody.test-support.js";
import { throwCollectedErrors } from "../../src/infra/error-graph-internal.js";
import { retirePluginCache, withPluginCache } from "../../src/plugins/plugin-cache.js";
import type { PluginCache } from "../../src/plugins/plugin-cache.types.js";
import { closeOpenClawAgentDatabasesAsync } from "../../src/state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import type { buildFakeProvider } from "../helpers/fake-model-transports.js";
import { sandboxConfig, setupMxcWorkspace } from "./mxc-autoreview.test-support.js";

export async function writeMxcFixtureConfig(
  stateRoot: string,
  workspace: string,
  provider: ReturnType<typeof buildFakeProvider>,
) {
  const initialConfig = createConfig(sandboxConfig(stateRoot), {
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
        model: { primary: provider.modelRef },
        models: {
          [provider.modelRef]: { agentRuntime: { id: "openclaw" } },
          [provider.smallModelRef]: { agentRuntime: { id: "openclaw" } },
        },
      },
    },
    update: { checkOnStart: false },
    skills: { load: { watch: false } },
    models: { providers: { [provider.providerId]: provider.config } },
    plugins: {
      allow: ["autoreview", "mxc"],
      entries: {
        autoreview: { enabled: true },
        mxc: { enabled: true, config: { network: "none" } },
      },
    },
    tools: { allow: ["autoreview"], sandbox: { tools: { allow: ["autoreview"] } } },
  });
  const configFile = path.join(stateRoot, "openclaw.json");
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configFile);
  await fs.writeFile(configFile, JSON.stringify(initialConfig));
}

export async function withMxcFixtureGateway(
  stateRoot: string,
  workspace: string,
  cache: PluginCache,
  observe: {
    beforeRetirement(): Promise<void>;
    afterRetirement(summary: {
      before: number;
      remaining: number;
      failures: number;
    }): Promise<void>;
  },
  run: (resources: AsyncDisposableStack) => Promise<void>,
) {
  await using resources = new AsyncDisposableStack();
  expect(await setupMxcWorkspace(resources, stateRoot)).toBe(workspace);
  // Retire the registry and its source-capture cache while this fixture still
  // owns the Gateway state. Close only databases in this test's selected root.
  resources.defer(async () => {
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateRoot }),
    );
  });
  resources.defer(() => closeOpenClawAgentDatabasesAsync(stateRoot));

  let before: number;
  resources.defer(async () => {
    const result = await retirePluginCache(cache, undefined, { waitForSettlement: true });
    const failures = result.failures.length;
    const errors: unknown[] = failures
      ? [new Error(`Reviewer fixture plugin cache retirement failed for ${failures} resources.`)]
      : [];
    try {
      await observe.afterRetirement({ before, remaining: cache.instances.size, failures });
    } catch (error) {
      errors.push(error);
    }
    throwCollectedErrors(errors, "MXC fixture cache retirement and observation failed.");
  });
  // A failed observation must still run cache retirement under this Gateway owner.
  resources.defer(async () => {
    before = cache.instances.size;
    await observe.beforeRetirement();
  });
  await withPluginCache(cache, async () => {
    await using owned = resources.move();
    await run(owned);
  });
}
