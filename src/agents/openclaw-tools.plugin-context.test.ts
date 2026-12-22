import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { pluginFixtureConfig } from "../plugins/loader-fixture-builders.test-support.js";
import { loadOpenClawPluginsAsync } from "../plugins/loader.js";
import { writePlugin } from "../plugins/loader.test-fixtures.js";
import { resolveMemoryAudienceFromEntry } from "../plugins/memory-audience.js";
import { fakeSessionOwner } from "../plugins/memory-audience.test-support.js";
import { disposePluginRegistryInstances } from "../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { readLanceDbImportPage } from "./knowledge-memory-import.js";
import {
  resolveOpenClawPluginToolInputs,
  type OpenClawPluginToolOptions,
} from "./openclaw-tools.plugin-context.js";
import { createAgentToolsSandboxContext } from "./test-helpers/agent-tools-sandbox-context.js";

vi.mock("../config/sessions/session-delivery-generation.js", async () => {
  const { fakeSessionGenerationModule } =
    await import("../plugins/memory-audience.test-support.js");
  return fakeSessionGenerationModule;
});

function resolve(options: OpenClawPluginToolOptions) {
  return resolveOpenClawPluginToolInputs({
    options: { config: {}, ...options },
    resolvedConfig: options.config,
  }).context;
}

it("limits plugin writes to the agent workspace even when the checkout is writable", () => {
  const sandbox = createAgentToolsSandboxContext({ workspaceDir: "/workspace" });
  const options = {
    agentSessionKey: "agent:main:workboard",
    sandboxed: true,
    config: { agents: { defaults: { sandbox: { workspaceAccess: "rw" } } } },
  } as const;
  expect(resolve({ ...options, sandbox }).sandboxWorkspaceWritable).toBe(true);
  expect(
    resolve({ ...options, sandbox: { ...sandbox, required: true } }).sandboxWorkspaceWritable,
  ).toBe(false);
  expect(
    resolve({ ...options, config: {}, sandbox: { ...sandbox, placement: true } })
      .sandboxWorkspaceWritable,
  ).toBe(false);
  expect(
    resolve({ ...options, sandbox: { ...sandbox, workspaceAccess: "ro" } })
      .sandboxWorkspaceWritable,
  ).toBe(false);
});

it("forwards one host-minted memory audience and its currency assertion", async () => {
  const sessionId = randomUUID();
  const sessionKey = "agent:main:direct:owner";
  const entry = { sessionId, updatedAt: 1, chatType: "direct" as const };
  fakeSessionOwner.rows.set(sessionKey, entry);
  onTestFinished(() => {
    fakeSessionOwner.rows.delete(sessionKey);
  });
  const resolution = await resolveMemoryAudienceFromEntry(
    {
      agentId: "main",
      sessionKey,
      sessionId,
      senderIsOwner: true,
      storePath: "/tmp/openclaw-tools/main.sqlite",
    },
    entry,
  );
  const memoryAudience = resolution.status === "granted" ? resolution.audience : undefined;
  if (resolution.status === "granted") {
    onTestFinished(resolution.release);
  }
  expect(memoryAudience).toBeDefined();
  const bindings = (sources: string[], sandboxed = false) =>
    resolve({
      sandboxed,
      agentSessionKey: sessionKey,
      memoryAudience,
      config: {
        plugins: { entries: { "memory-lancedb": { config: { dbPath: "/private/fixture" } } } },
      },
      toolBindings: { knowledge_scribe: { kind: "memory", sources } },
    }).toolBindings;
  expect(bindings(["memory-md"])?.knowledge_memory_import_lancedb).toBeUndefined();
  expect(bindings(["memory-md", "lancedb"])).toMatchObject({
    knowledge_memory_import_expects_lancedb: true,
    knowledge_memory_import_lancedb: { read: expect.any(Function) },
  });
  expect(bindings(["daily-notes"])?.knowledge_memory_import_lancedb).toBeUndefined();
  expect(bindings(["memory-md", "lancedb"], true)?.knowledge_memory_import_lancedb).toBeUndefined();

  const result = resolve({ memoryAudience, agentSessionKey: sessionKey });

  expect(result.memoryAudience).toBe(memoryAudience);
  result.assertMemoryAudienceCurrent!();
  expect(() => resolve({ memoryAudience, agentSessionKey: "agent:main:other" })).toThrow(
    "memory audience is bound to a different session",
  );

  fakeSessionOwner.rows.set(sessionKey, { ...entry, lifecycleRevision: randomUUID() });
  expect(() => result.assertMemoryAudienceCurrent!()).toThrow(
    "memory audience is no longer current",
  );
});

it.each(["active", "slot-disabled"] as const)(
  "reads the installed LanceDB API from its %s plugin instance",
  async (mode) => {
    await withTempDir("scribe-inactive-lancedb-", async (root) => {
      const id = "memory-lancedb";
      const registered = path.join(root, "registered");
      const plugin = writePlugin({
        dir: path.join(root, "plugin"),
        id,
        filename: "index.cjs",
        configSchema: { type: "object", additionalProperties: true },
        body: `module.exports = { id:"memory-lancedb", kind:"memory", register() {
          require("node:fs").writeFileSync(${JSON.stringify(registered)}, "");
        } };`,
      });
      await writeFile(
        path.join(plugin.dir, "api.cjs"),
        'exports.readMemoryImportPage = ({resolvePath}) => resolvePath("data/lancedb");',
      );
      const config = pluginFixtureConfig(plugin, {
        enabled: true,
        config: { dbPath: path.join(root, "db") },
      });
      config.plugins.slots.memory = mode === "active" ? id : "knowledge";
      await withEnvAsync(
        { OPENCLAW_STATE_DIR: path.join(root, "state"), OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
        async () => {
          const registry = await loadOpenClawPluginsAsync({
            config,
            onlyPluginIds: [id],
            cache: false,
            activate: false,
          });
          try {
            const record = registry.plugins.find((candidate) => candidate.id === id);
            expect(record?.status).toBe(mode === "active" ? "loaded" : "disabled");
            if (mode === "active") {
              await rm(path.join(plugin.dir, "api.cjs"));
            }
            await expect(
              withPluginRuntimeGatewayRequestScope(
                { pluginRegistry: registry, isWebchatConnect: () => false },
                () => readLanceDbImportPage(config, "main"),
              ),
            ).resolves.toBe(path.join(plugin.dir, "data", "lancedb"));
            expect(existsSync(registered)).toBe(mode === "active");
          } finally {
            await disposePluginRegistryInstances(registry);
          }
        },
      );
    });
  },
);

it.each([
  [" local ", " model ", "local", "model", "local/model"],
  ["openrouter", "openrouter/auto", "openrouter", "openrouter/auto", "openrouter/auto"],
])(
  "normalizes active model metadata for %s/%s",
  (modelProvider, inputId, provider, modelId, modelRef) => {
    expect(resolve({ modelProvider, modelId: inputId }).activeModel).toStrictEqual({
      provider,
      modelId,
      modelRef,
    });
  },
);

it("uses requester agent override for synthetic embedded session keys", () => {
  const recallWorkspace = path.join(process.cwd(), "tmp-recall-workspace");
  const config = {
    agents: {
      defaults: { workspace: path.join(process.cwd(), "tmp-default-workspace") },
      entries: { main: {}, recall: { workspace: recallWorkspace } },
    },
  } as never;
  const result = resolve({
    config,
    agentSessionKey: "explicit:user-session:active-memory:abc123",
    requesterAgentIdOverride: "recall",
  });

  expect(result).toMatchObject({ agentId: "recall", workspaceDir: recallWorkspace });
});

it("keeps the routable conversation target ahead of the native channel id", () => {
  const result = resolve({
    agentChannel: "slack",
    currentMessagingTarget: "user:U123",
    currentChannelId: "D123",
  });

  expect(result.deliveryContext?.to).toBe("user:U123");
});

it.each([
  { approvalReviewerDeviceIds: ["device-reviewer"] },
  { approvalReviewerDeviceId: "device-reviewer" },
])("carries host-selected approval reviewers into plugin tools: %j", (options) => {
  expect(resolve(options).approvalReviewerDeviceIds).toEqual(["device-reviewer"]);
});

it("forwards the run id and host-stamped input provenance to plugin tools", () => {
  const inputProvenance = {
    kind: "internal_system" as const,
    sourceTool: "exec",
    runId: "owner-run",
  };
  expect(resolve({ runId: "wake-run", inputProvenance })).toMatchObject({
    runId: "wake-run",
    inputProvenance,
  });
});
